import { runInNewContext } from "node:vm";

import { beforeEach, describe, expect, it } from "vitest";

import type { AccountView } from "./account-manager.js";
import { pageScript } from "./operator-page.js";

/** As much of a page as the script needs, so that its real code runs. */
class Node {
  tag: string; children: Node[] = []; parent: Node | undefined; attributes: Record<string, string> = {};
  className = ""; id = ""; type = ""; value = ""; disabled = false; required = false; checked = false; hidden = false; autofocus = false; maxLength = 0;
  #text = ""; #listeners: Record<string, Array<(event: { preventDefault(): void }) => unknown>> = {};
  constructor(tag: string, text = "") { this.tag = tag; this.#text = text; }
  get textContent(): string { return this.#text + this.children.map((child) => child.textContent).join(" "); }
  set textContent(text: string) { this.children = []; this.#text = text; }
  setAttribute(name: string, value: string) { this.attributes[name] = String(value); }
  addEventListener(name: string, work: (event: { preventDefault(): void }) => unknown) { (this.#listeners[name] ??= []).push(work); }
  append(...nodes: Array<Node | string>) { for (const node of nodes) { const child = typeof node === "string" ? new Node("#text", node) : node; child.parent = this; this.children.push(child); } }
  replaceChildren(...nodes: Array<Node | string>) { this.children = []; this.append(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  focus() {}
  showModal() {}
  fire(name: string) { for (const work of this.#listeners[name] ?? []) work({ preventDefault: () => undefined }); }
  all(tag: string): Node[] { return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.all(tag)]); }
}

const servers = { imap: { host: "mail.old.example", port: 993, implicit_tls: true }, smtp: { host: "smtp.old.example", port: 587, implicit_tls: false } };
const account: AccountView = {
  id: "main", label: "Main", address: "owner@example.com", provider: "password", state: "needs_you", reason: "signin_refused", text: "The password is no longer accepted.",
  tested_at: null, last_sync_at: null, display_name: "", send_as: "owner@example.com", send_as_options: ["owner@example.com"], labels: [], revision: "rev-main-1",
  agents: true, email_manager: false, servers, username: "owner@example.com",
};

describe("the page of the operator", () => {
  let body: Node;
  let calls: Array<[string, Record<string, any>]>;
  let welcome: Record<string, unknown>;
  let accounts: AccountView[];

  beforeEach(() => { [calls, welcome, accounts] = [[], { signed_in: true, passkeys: true, word: "blue heron" }, [account]]; });

  async function open() {
    body = new Node("body");
    const ids: Record<string, Node> = { main: new Node("main"), status: new Node("div") };
    body.append(ids.main!, ids.status!);
    const answers: Record<string, () => unknown> = {
      welcome: () => welcome, "do/accounts/list": () => ({ accounts, notices: [] }), "confirm/request": () => ({ by_code: true }),
      "do/reconnect/password": () => ({ connected: false, text: "The password is not accepted. Nothing was changed." }),
      "sign-in/code": () => ({ page_token: "token" }),
    };
    runInNewContext(pageScript, {
      document: { getElementById: (id: string) => ids[id], createElement: (tag: string) => new Node(tag), body },
      fetch: async (path: string, init: { body: string }) => {
        const name = path.replace("/api/", "");
        calls.push([name, JSON.parse(init.body)]);
        return { status: 200, ok: true, json: async () => JSON.parse(JSON.stringify(answers[name]!())) };
      },
      setTimeout: () => 0, clearTimeout: () => undefined, Intl, Date, location: { reload: () => undefined }, navigator: {},
    });
    await settled();
  }
  const settled = () => new Promise((done) => setTimeout(done, 5));
  const dialog = () => body.all("dialog")[0];
  const button = (text: string) => (dialog() ?? body).all("button").find((node) => node.textContent === text);
  const field = (label: string, index = 0) => dialog()!.all("label").filter((node) => node.textContent.trim().startsWith(label))[index]!.all("input")[0]!;
  async function press(text: string) {
    const found = button(text);
    expect(found, text).toBeDefined();
    if (found!.type === "submit") (dialog() ?? body).all("form")[0]!.fire("submit");
    else found!.fire("click");
    await settled();
  }
  const sent = () => calls.filter(([, input]) => JSON.stringify(input).includes("PLANTED"));

  it("shows the stored servers first, and asks for the password only for the confirmed ones", async () => {
    await open();
    await press("Reconnect");
    expect([field("Server").value, field("Server", 1).value, field("Login name").value]).toEqual(["mail.old.example", "smtp.old.example", "owner@example.com"]);
    expect(dialog()!.textContent).toContain("If this mailbox has moved to another provider, enter the new provider's servers first.");
    expect(dialog()!.all("input").some((input) => input.type === "password")).toBe(false);
    field("Server").value = "mail.new.example";
    field("Server", 1).value = "smtp.new.example";
    await press("Use these servers");
    expect(dialog()!.textContent).toContain("The password goes to mail.new.example and smtp.new.example.");
    expect(calls.map(([name]) => name)).toEqual(["welcome", "do/accounts/list"]);

    field("Password").value = "PLANTED";
    await press("Test and save");
    expect(sent().map(([name]) => name)).toEqual(["do/reconnect/password"]);
    expect(sent()[0]![1].input).toEqual({
      account: "main", username: "owner@example.com", password: "PLANTED",
      imap: { host: "mail.new.example", port: 993, implicit_tls: true }, smtp: { host: "smtp.new.example", port: 587, implicit_tls: false },
    });
    // After a refusal, the way back keeps what was entered, but not the password.
    expect([field("Password").value, dialog()!.textContent.includes("Nothing was changed.")]).toEqual(["", true]);
    await press("Change the servers");
    expect(field("Server").value).toBe("mail.new.example");
  });

  it("asks for a server that is not stored", async () => {
    accounts = [{ ...account, reason: "no_server", servers: { ...servers, smtp: { host: "", port: 465, implicit_tls: true } } }];
    await open();
    await press("Reconnect");
    expect([field("Server").value, field("Server", 1).value, field("Server", 1).required]).toEqual(["mail.old.example", "", true]);
  });

  it("says at once that a server on the machine of the service cannot be kept here", async () => {
    accounts = [{ ...account, local_server: true, servers: { imap: { ...servers.imap, host: "localhost" }, smtp: { ...servers.smtp, host: "localhost" } } }];
    await open();
    await press("Reconnect");
    expect(dialog()!.textContent).toContain("To keep the stored one, run add-password on the server and use this ID: main");
    expect(dialog()!.all("input").some((input) => input.type === "password")).toBe(false);
  });

  it("says what to do when the server does not answer, before it asks for anything", async () => {
    accounts = [{ ...account, state: "unknown", reason: "unreachable" }];
    await open();
    await press("Reconnect");
    expect(dialog()!.textContent).toContain("A new password alone probably won't help. If this mailbox has moved to another provider");
    expect(dialog()!.all("input")).toEqual([]);
    await press("Go on anyway");
    expect(field("Server").value).toBe("mail.old.example");
  });

  it("says what to do with a damaged login", async () => {
    const { servers: _servers, username: _username, ...damaged } = account;
    accounts = [{ ...damaged, address: "", reason: "unreadable", text: "The stored login is damaged." }];
    await open();
    await press("Reconnect");
    expect(dialog()!.textContent).toContain("The stored login is damaged. Run add-password on the server and use this ID: main");
    await press("Cancel");
    expect(dialog()).toBeUndefined();
  });

  it.each([true, false])("lets the operator sign in with a code of the server (a device is registered: %s)", async (passkeys) => {
    // The service hides the word until a first device is registered.
    welcome = { signed_in: false, passkeys, word: passkeys ? "blue heron" : null };
    await open();
    expect(body.textContent.includes("No device is registered yet.")).toBe(!passkeys);
    await press("Use a code from the server");
    body.all("input")[0]!.value = "AAAA-BBBB-CCCC";
    await press("Sign in");
    expect(calls.find(([name]) => name === "sign-in/code")?.[1]).toEqual({ code: "AAAA-BBBB-CCCC" });
    expect(body.textContent).toContain("Mail accounts");
  });
});
