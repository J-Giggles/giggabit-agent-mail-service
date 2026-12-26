import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SECRET = "Planted-Planted-1";
const MAILBOX = [
  "--mailbox-address", "a@mail.example", "--grant-id", "box", "--label", "Synthetic", "--username", "a",
  "--imap-host", "mail.example", "--imap-port", "993", "--imap-secure", "yes",
  "--smtp-host", "mail.example", "--smtp-port", "465", "--smtp-secure", "yes",
];
interface Options {
  before?: string;
  after?: string;
  /** The stored data of an earlier command. */
  state?: string;
  interrupt?: Promise<void>;
}
const PASSWORD_PROMPT = "Mailbox password or app password: ";

describe("Secrets typed into the admin command", () => {
  let root: string;
  let build: string;
  let credentials: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "admin-prompt-"));
    build = join(root, "build");
    const gateway = resolve(import.meta.dirname, "..");
    const { status, stdout } = spawnSync(process.execPath, [join(gateway, "node_modules/typescript/bin/tsc"), "-p", join(gateway, "tsconfig.build.json"), "--outDir", build], { encoding: "utf8" });
    expect(stdout).toBe("");
    expect(status).toBe(0);
    credentials = await mkdtemp(join(root, "credentials-"));
    await writeFile(join(credentials, "mail-vault-master"), randomBytes(32), { mode: 0o600 });
    await symlink(join(gateway, "node_modules"), join(root, "node_modules"));
    await writeFile(join(root, "package.json"), '{"type":"module"}');
  }, 60_000);
  afterAll(() => rm(root, { recursive: true, force: true }));

  /** Runs the real command in a real terminal, and types each answer when its prompt appears. */
  async function type(command: string[], answers: [prompt: string, typed: string][], { before = "", after = "", state = "", interrupt }: Options = {}) {
    const directory = await mkdtemp(join(root, "run-"));
    state ||= await mkdtemp(join(root, "state-"));
    const quoted = [process.execPath, "--disable-warning=ExperimentalWarning", join(build, "admin-main.js"), ...command, "--state-dir", state]
      .map((part) => `'${part}'`).join(" ");
    await writeFile(join(directory, "run.sh"), `trap : INT\nstty -a > before\n${before} ${quoted} ${after}\necho $? > status\nstty -a < /dev/tty > after\n`);
    const child = spawn("script", ["-qec", "bash -o pipefail run.sh", "/dev/null"], {
      cwd: directory, env: { ...process.env, CREDENTIALS_DIRECTORY: credentials, SHELL: "/bin/sh", TERM: "xterm" },
    });
    let screen = "";
    let from = 0;
    const waiting = [...answers];
    child.stdout.on("data", (data: Buffer) => {
      screen += data.toString("latin1");
      const next = waiting[0];
      const at = next ? screen.indexOf(next[0], from) : -1;
      if (!next || at < 0) return;
      from = at + next[0].length;
      waiting.shift();
      // The prompt comes first, and the terminal must be ready for the answer by then.
      child.stdin.write(next[1]);
    });
    void interrupt?.then(() => child.stdin.write("\x03"));
    await new Promise((done) => child.once("close", done));
    const read = async (name: string) => (await readFile(join(directory, name), "utf8")).trim();
    const list = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(build, "admin-main.js"), "list", "--state-dir", state], {
      encoding: "utf8", env: { ...process.env, CREDENTIALS_DIRECTORY: credentials },
    }).stdout;
    expect(waiting).toEqual([]);
    expect(await read("after")).toBe(await read("before"));
    return { screen, state, status: Number(await read("status")), stored: list.includes("box") };
  }

  it("shows nothing of a password, and leaves the terminal as it was", async () => {
    const { screen, status, stored } = await type(["add-password", ...MAILBOX], [[PASSWORD_PROMPT, `${SECRET}\r`]]);
    expect({ status, stored }).toEqual({ status: 0, stored: true });
    for (const part of [SECRET, "Planted", "*"]) expect(screen).not.toContain(part);
    expect(screen).toContain(`${PASSWORD_PROMPT}\r\nMailbox grant stored`);
  });

  it("shows ordinary answers, but no edits, history, or characters of a password", async () => {
    // Backspace, start of line, delete everything, bring it back, cursor keys, a tab, and an unknown key.
    const edits = `x${SECRET}\x7f1\x01\x15\x05\x15\x19\x1b[A\x1b[B\x1b[D\x1b[C\t\x1b[15~\r`;
    const without = MAILBOX.slice(0, 4).concat(MAILBOX.slice(6));
    const { screen, stored } = await type(["add-password", ...without], [["Private display label [Mailbox]: ", "Shown\r"], [PASSWORD_PROMPT, edits]]);
    expect(stored).toBe(true);
    expect(screen).toContain("Shown");
    expect(screen).not.toMatch(/Planted|Secret|739/);
  });

  it.each([["Ctrl+C", "\x03"], ["Ctrl+D on an empty line", "\x15\x04"], ["Enter on an empty line", "\x15\r"]])("stores nothing after %s, and shows nothing", async (_name, key) => {
    const { screen, status, stored } = await type(["add-password", ...MAILBOX], [[PASSWORD_PROMPT, `${SECRET}${key}`]]);
    expect(stored).toBe(false);
    expect(status).not.toBe(0);
    expect(screen).not.toContain("Planted");
    if (key === "\x03") expect({ status, said: screen.includes("Cancelled. Nothing was changed.") }).toEqual({ status: 130, said: true });
  });

  it("shows nothing after Ctrl+Z, where nothing can stop the command", async () => {
    const { screen, stored } = await type(["add-google", ...MAILBOX], [
      ["Your Google desktop OAuth client ID: ", "synthetic\x1a-client\r"],
      ["Your Google desktop OAuth client secret: ", `Planted\x1a-Secret\x1a-7391\r`],
      ["Open this URL in a browser on this host:", "\x03"],
    ]);
    expect(stored).toBe(false);
    expect(screen).toContain("synthetic-client");
    expect(screen).not.toMatch(/Planted|Secret|7391/);
  });

  it("lets Ctrl+C end a check that waits for a silent mail server", async () => {
    let connected = () => {};
    const connection = new Promise<void>((done) => { connected = done; });
    const silent = createServer(() => connected()).listen(0, "127.0.0.1");
    await new Promise((done) => silent.once("listening", done));
    const port = String((silent.address() as AddressInfo).port);
    const mailbox = MAILBOX.map((value) => (value === "mail.example" ? "127.0.0.1" : value === "993" ? port : value));
    try {
      const { state } = await type(["add-password", ...mailbox], [[PASSWORD_PROMPT, `${SECRET}\r`]]);
      const { status } = await type(["verify"], [["Grant ID to verify: ", "box\r"]], { state, interrupt: connection });
      expect(status).toBe(130);
    } finally {
      silent.close();
    }
  });

  it("refuses the ID of another mailbox before it asks for a password", async () => {
    const { state } = await type(["add-password", ...MAILBOX], [[PASSWORD_PROMPT, `${SECRET}\r`]]);
    const { screen, status } = await type(["add-password", ...MAILBOX.map((value) => (value === "a@mail.example" ? "b@mail.example" : value))], [], { state });
    expect(status).toBe(1);
    expect(screen).toContain("This ID belongs to another mail address already.");
    expect(screen).not.toContain(PASSWORD_PROMPT);
  });

  it("shows nothing when the output goes through another program", async () => {
    const { screen, stored } = await type(["add-password", ...MAILBOX], [[PASSWORD_PROMPT, `${SECRET}\r`]], { after: "| cat" });
    expect(stored).toBe(true);
    expect(screen).not.toContain("Planted");
  });

  it("restores the terminal when the command is ended from outside", async () => {
    const { screen, status, stored } = await type(["add-password", ...MAILBOX], [[PASSWORD_PROMPT, SECRET]], { before: "timeout --foreground 5" });
    expect({ status, stored }).toEqual({ status: 124, stored: false });
    expect(screen).not.toContain("Planted");
  });

  it("shows nothing of a Google client secret, and lets Ctrl+C end the wait for the browser", async () => {
    const { screen, status, stored } = await type(["add-google", ...MAILBOX], [
      ["Your Google desktop OAuth client ID: ", "synthetic-client\r"],
      ["Your Google desktop OAuth client secret: ", `${SECRET}\r`],
      ["Open this URL in a browser on this host:", "\x03"],
    ]);
    expect({ status, stored }).toEqual({ status: 130, stored: false });
    expect(screen).toContain("synthetic-client");
    expect(screen).not.toContain("Planted");
  });
}, 30_000);
