#!/usr/bin/env node
// Commands of the operator that work while the service runs. The admin launcher starts them as root.

import { execFile, execFileSync } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { AccountView, MailServer } from "./account-manager.js";
import type { LoginCount } from "./key-worker.js";
import { checkPageSettings, readPageSettings, type PageSettings, type Passkey } from "./operator-access.js";
import { newKey, NewKeyError, removeOldKey, type KeyTools } from "./new-key.js";
import { PromptCancelled, TerminalPrompt } from "./terminal-prompt.js";

const NAME = "giggabit-agent-mail-service";
export const PAGE_PORT = 45874;
const SETTINGS = "operator-page.json";
const CERTIFICATE = "page-certificate.pem";
const KEY = "page-key.pem";
const RENEWAL = `${NAME}-certificate`;
const DEVICE_WAIT_MS = 10 * 60_000;

export const pageFiles = (directory: string) => ({
  settingsPath: join(directory, SETTINGS), certificatePath: join(directory, CERTIFICATE), keyPath: join(directory, KEY),
});

/** An error whose message helps the operator and holds nothing private. */
class CliError extends Error {}

type Call = (name: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Labels, addresses, and names come from outside, so nothing in them may control the terminal. */
function plain(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}
function plainAll(value: unknown): unknown {
  if (typeof value === "string") return plain(value);
  if (Array.isArray(value)) return value.map(plainAll);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plainAll(item)]));
}

export function socketCall(socketPath: string): Call {
  return (name, body = {}) => new Promise((resolveCall, reject) => {
    const text = JSON.stringify(body);
    const request = httpRequest({
      socketPath, path: `/${name}`, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("error", () => reject(new CliError("The mail service did not answer.")));
      response.once("end", () => {
        try {
          const value = plainAll(JSON.parse(Buffer.concat(chunks).toString("utf8"))) as Record<string, unknown>;
          if (response.statusCode === 200) resolveCall(value);
          else reject(new CliError(typeof value.text === "string" ? value.text : "The mail service refused this."));
        } catch {
          reject(new CliError("The mail service did not answer."));
        }
      });
    });
    request.once("error", () => reject(new CliError("The mail service is not running, or it is an older version.")));
    request.end(text);
  });
}

const STATES = { works: "works", needs_you: "NEEDS YOU", unknown: "unknown" };

export function describeAccounts(answer: { accounts: AccountView[]; notices: string[] }): string {
  const lines = answer.notices.map((notice) => `! ${plain(notice)}`);
  for (const account of answer.accounts) {
    lines.push("", `${plain(account.label)}  [${account.id}]`, `  ${plain(account.address)}  ${account.provider}`,
      `  ${STATES[account.state]}: ${account.text}`, `  agents: ${account.agents ? "may use it" : "may not use it"}`, `  last test: ${account.tested_at?.replace("T", " ").replace(/\..*$/, " UTC") ?? "never"}`);
  }
  return `${lines.join("\n").trim() || "No accounts are connected."}\n`;
}

interface Tools {
  call: Call;
  prompt: Pick<TerminalPrompt, "ask" | "askSecret" | "close">;
  print: (text: string) => void;
  wait?: (milliseconds: number) => Promise<void>;
}

async function accountOf(tools: Tools, id: string | undefined): Promise<AccountView> {
  const { accounts } = await tools.call("accounts/list") as unknown as { accounts: AccountView[] };
  const wanted = id ?? await tools.prompt.ask("Account ID");
  // Otherwise the first Ctrl+C does nothing during a long test.
  tools.prompt.close();
  const account = accounts.find((item) => item.id === wanted);
  if (!account) throw new CliError("This account does not exist. The command accounts lists all of them.");
  return account;
}

async function askServer(tools: Tools, title: string, value: MailServer): Promise<MailServer> {
  const host = await tools.prompt.ask(`${title} server`, value.host);
  const port = Number(await tools.prompt.ask(`${title} port`, String(value.port)));
  const answer = await tools.prompt.ask(`${title} encrypted from the start, yes or no`, value.implicit_tls ? "yes" : "no");
  if (!/^(yes|no)$/i.test(answer)) throw new CliError("Answer yes or no. The connection is encrypted before the sign-in either way.");
  return { host, port, implicit_tls: /^yes$/i.test(answer) };
}

export async function reconnect(tools: Tools, id: string | undefined): Promise<boolean> {
  const account = await accountOf(tools, id);
  tools.print(`${plain(account.label)}, ${plain(account.address)}\n`);
  if (account.provider !== "password") throw new CliError(`Use add-google or add-microsoft with the ID ${account.id} for this account.`);
  if (!account.servers) throw new CliError(`${account.text} Its ID is ${account.id}.`);
  if (account.local_server) tools.print(`The stored server is on this machine or has no full name. This command needs one with a full name, such as mail.example.com. To keep the stored one, use add-password with the ID ${account.id}.\n`);
  if (account.reason === "unreachable") {
    tools.print("The server isn't answering at the moment. A new password alone probably won't help.\n");
    if (!/^yes$/i.test(await tools.prompt.ask("Go on anyway, yes or no", "no"))) throw new CliError("Nothing was changed.");
  }
  tools.print("If this mailbox has moved to another provider, enter the new provider's servers now. The password goes only to the servers that you confirm here.\n");
  const imap = await askServer(tools, "IMAP", account.servers.imap);
  const smtp = await askServer(tools, "SMTP", account.servers.smtp);
  const username = await tools.prompt.ask("Login name", account.username ?? account.address);
  const password = await tools.prompt.askSecret("Password or app password");
  tools.prompt.close();
  tools.print("Testing with the server. Nothing is saved until reading and sending both work.\n");
  const result = await tools.call("reconnect/password", { account: account.id, username, imap, smtp, password });
  tools.print(`${String(result.text)}\n`);
  return result.connected === true;
}

export async function addAccount(tools: Tools): Promise<boolean> {
  const icloud = /^icloud$/i.test(await tools.prompt.ask("Provider, icloud or other", "other"));
  const label = await tools.prompt.ask("Name in the list", icloud ? "iCloud" : undefined);
  const address = await tools.prompt.ask("Mail address");
  const username = icloud ? address : await tools.prompt.ask("Login name", address);
  const imap = icloud ? { host: "imap.mail.me.com", port: 993, implicit_tls: true } : await askServer(tools, "IMAP", { host: "", port: 993, implicit_tls: true });
  const smtp = icloud ? { host: "smtp.mail.me.com", port: 587, implicit_tls: false } : await askServer(tools, "SMTP", { host: "", port: 465, implicit_tls: true });
  if (icloud) tools.print("Make an app-specific password at account.apple.com, under Sign-In and Security. Never enter your normal Apple password here.\n");
  const password = await tools.prompt.askSecret(icloud ? "App-specific password" : "Password or app password");
  tools.prompt.close();
  const result = await tools.call("accounts/add", { label, address, username, imap, smtp, password });
  tools.print(`${String(result.text)}\n${result.connected === true ? `Its ID is ${String(result.account)}. To let agents use it: allow-agents ${String(result.account)}\n` : ""}`);
  return result.connected === true;
}

/** Writes a file of the configuration directory in one step. Its group is the service, which may only read it. */
export function writeConfig(directory: string, name: string, content: string | Buffer): void {
  const draft = join(directory, `.${name}.new`);
  rmSync(draft, { force: true });
  writeFileSync(draft, content, { mode: 0o600, flag: "wx" });
  chownSync(draft, process.getuid?.() ?? 0, statSync(directory).gid);
  chmodSync(draft, 0o640);
  renameSync(draft, join(directory, name));
}

function saveSettings(directory: string, settings: PageSettings): void {
  try {
    checkPageSettings(settings);
  } catch {
    throw new CliError("The service sent something that is not a device. Nothing was changed.");
  }
  writeConfig(directory, SETTINGS, `${JSON.stringify(settings, null, 2)}\n`);
}

function settingsOf(directory: string): PageSettings {
  if (!existsSync(join(directory, SETTINGS))) throw new CliError("The account page is off. Turn it on with the command page-setup.");
  return readPageSettings(join(directory, SETTINGS));
}

/** The change is made already, so a service that does not answer now is no failure. It reads the settings by itself. */
async function told(tools: Tools, name: string): Promise<boolean> {
  return tools.call(name).then(() => true, () => {
    tools.print("The mail service did not answer, so this change is not in its audit log.\n");
    return false;
  });
}

export async function addDevice(tools: Tools, directory: string): Promise<void> {
  const wait = tools.wait ?? ((milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds)));
  const { origin } = settingsOf(directory);
  const { code } = await tools.call("code/register");
  tools.print(`On the new device, open ${origin} and choose "Register this device".\nCode: ${String(code)}\nIt works once, for 10 minutes. Waiting…\n`);
  let pending: { passkey?: Passkey; owner?: string; device?: string; person?: string } = {};
  for (let waited = 0; !pending.passkey; waited += 2_000) {
    if (waited > DEVICE_WAIT_MS) throw new CliError("No device registered in time. Nothing was changed.");
    await wait(2_000);
    pending = await tools.call("pending") as typeof pending;
  }
  const answer = await tools.prompt.ask(`"${plain(String(pending.passkey.name))}" wants to open the account page. Tailscale calls it ${plain(String(pending.device))}, of ${plain(String(pending.person))}. Allow it? yes or no`, "no");
  tools.prompt.close();
  if (!/^yes$/i.test(answer)) throw new CliError("The device was not added.");
  // Read again, because time has passed.
  const settings = settingsOf(directory);
  if (settings.owner && settings.owner !== pending.owner) throw new CliError("This device belongs to another Tailscale user. It was not added.");
  if (settings.passkeys.some((item) => item.id === pending.passkey!.id)) throw new CliError("This device is registered already.");
  saveSettings(directory, { ...settings, owner: pending.owner ?? null, passkeys: [...settings.passkeys, pending.passkey] });
  await told(tools, "devices/added");
  tools.print("The device was added. Continue there.\n");
}

export async function removeDevice(tools: Tools, directory: string): Promise<void> {
  const settings = settingsOf(directory);
  if (settings.passkeys.length === 0) throw new CliError("No device is registered.");
  settings.passkeys.forEach((item, index) => tools.print(`${index + 1}  ${plain(item.name)}, added ${item.added_at.slice(0, 10)}\n`));
  const number = Number(await tools.prompt.ask("Number of the device to remove"));
  if (!Number.isInteger(number) || !settings.passkeys[number - 1]) throw new CliError("There is no device with this number.");
  saveSettings(directory, { ...settings, passkeys: settings.passkeys.filter((_, index) => index !== number - 1) });
  const signedOut = await told(tools, "devices/removed");
  tools.print(signedOut
    ? "The device was removed, and everyone was signed out of the page.\n"
    : "The device was removed. A session that a code opened can go on for up to 15 minutes.\n");
}

const run = promisify(execFile);

async function fetchCertificate(directory: string, name: string): Promise<void> {
  const draft = mkdtempSync(join(directory, ".certificate-"));
  try {
    await run("tailscale", ["cert", "--min-validity", "720h", "--cert-file", join(draft, "cert"), "--key-file", join(draft, "key"), name], { timeout: 180_000 });
    writeConfig(directory, KEY, readFileSync(join(draft, "key")));
    writeConfig(directory, CERTIFICATE, readFileSync(join(draft, "cert")));
  } catch {
    throw new CliError("Tailscale gave no certificate. HTTPS certificates must be turned on in the Tailscale admin console.");
  } finally {
    rmSync(draft, { recursive: true, force: true });
  }
}

async function pageSetup(tools: Tools, directory: string): Promise<void> {
  const { stdout } = await run("tailscale", ["status", "--json"], { maxBuffer: 32 * 1024 * 1024, timeout: 10_000 });
  const name = String((JSON.parse(stdout) as { Self?: { DNSName?: unknown } }).Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) throw new CliError("This machine has no name in Tailscale. Turn on MagicDNS first.");
  let old: PageSettings | undefined;
  try {
    old = existsSync(join(directory, SETTINGS)) ? settingsOf(directory) : undefined;
  } catch {
    const answer = await tools.prompt.ask("The settings of the page are damaged. Start again without any registered device? yes or no", "no");
    if (!/^yes$/i.test(answer)) throw new CliError("Nothing was changed.");
  }
  tools.print("Choose a word that only you know. The page shows it before you enter anything. Do not use a password.\n");
  const word = (await tools.prompt.ask("Your word", old?.word)).trim();
  tools.prompt.close();
  if (word.length < 3 || word.length > 60) throw new CliError("The word needs 3 to 60 characters.");
  await fetchCertificate(directory, name);
  const origin = `https://${name}:${PAGE_PORT}`;
  // A passkey belongs to the name of the machine, so it is worth nothing under another name.
  const kept = old && new URL(old.origin).hostname === name ? old : undefined;
  saveSettings(directory, { origin, word, owner: kept?.owner ?? null, passkeys: kept?.passkeys ?? [] });
  writeFileSync(`/etc/systemd/system/${RENEWAL}.service`, `[Unit]
Description=Renew the certificate of the mail account page
ConditionPathExists=${fileURLToPath(import.meta.url)}
ConditionPathExists=${join(directory, SETTINGS)}

[Service]
Type=oneshot
ExecStart=${process.execPath} ${fileURLToPath(import.meta.url)} page-certificate
`, { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${RENEWAL}.timer`, `[Unit]
Description=Renew the certificate of the mail account page every week

[Timer]
OnCalendar=weekly
RandomizedDelaySec=12h
Persistent=true

[Install]
WantedBy=timers.target
`, { mode: 0o644 });
  execFileSync("systemctl", ["daemon-reload"]);
  execFileSync("systemctl", ["enable", "--now", `${RENEWAL}.timer`], { stdio: "ignore" });
  tools.print("Restarting the mail service. Agents that are running now need a new run afterwards.\n");
  execFileSync("systemctl", ["restart", `${NAME}.service`]);
  tools.print(`The account page is on: ${origin}\nRegister your phone or laptop next, with the command add-device.\n`);
}

function pageOff(tools: Tools, directory: string): void {
  try {
    execFileSync("systemctl", ["disable", "--now", `${RENEWAL}.timer`], { stdio: "ignore" });
  } catch {
    // It was off already.
  }
  for (const suffix of ["service", "timer"]) rmSync(`/etc/systemd/system/${RENEWAL}.${suffix}`, { force: true });
  for (const file of [SETTINGS, CERTIFICATE, KEY]) rmSync(join(directory, file), { force: true });
  execFileSync("systemctl", ["daemon-reload"]);
  execFileSync("systemctl", ["restart", `${NAME}.service`]);
  tools.print("The account page is off, and all registered devices were removed.\n");
}

function keyTools(tools: Tools): KeyTools {
  const unit = `${NAME}.service`;
  const state = `/var/lib/${NAME}`;
  const credential = `/etc/credstore.encrypted/${NAME}-vault-master`;
  const account = "giggabit-mail";
  // Root never opens the files of the service account. The same limits as for the check of an upgrade.
  const worker = (mode: string, next?: string): LoginCount => JSON.parse(execFileSync("systemd-run", [
    "--quiet", "--wait", "--collect", "--pipe", "-p", `User=${account}`, "-p", `Group=${account}`,
    "-p", `LoadCredentialEncrypted=mail-vault-master:${credential}`, ...(next ? ["-p", `LoadCredentialEncrypted=mail-vault-master-next:${next}`] : []),
    "-p", "PrivateNetwork=yes", "-p", "NoNewPrivileges=yes", "-p", "PrivateTmp=yes", "-p", "ProtectSystem=strict", "-p", "ProtectHome=yes",
    "-p", `ReadWritePaths=${state}`, "-p", "UMask=0077", "-p", "LimitCORE=0", "-p", "RuntimeMaxSec=120",
    process.execPath, join(dirname(fileURLToPath(import.meta.url)), "key-worker.js"), mode, "--state-dir", state,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as LoginCount;
  return {
    state, credential, notes: `/var/lib/.${NAME}-key-change`, savedCopies: [`/opt/.${NAME}-upgrade/state.tar`, `/opt/.${NAME}-upgrade/state.new`],
    encrypt: (key, path, name) => { execFileSync("systemd-creds", ["encrypt", "--with-key=auto", `--name=${name}`, "-", path], { input: key, stdio: ["pipe", "ignore", "ignore"] }); },
    decrypt: (path) => execFileSync("systemd-creds", ["decrypt", "--name=mail-vault-master", path, "-"], { stdio: ["ignore", "pipe", "ignore"] }),
    hostOnly: () => execFileSync("systemd-creds", ["encrypt", "--with-key=host", "--name=probe", "-", "-"], { input: "probe", stdio: ["pipe", "pipe", "ignore"] }),
    countLogins: (options) => worker(options?.alone ? "check-alone" : "check"),
    writeWithNextKey: (next) => worker("write", next),
    isRunning: () => /^(active|activating|reloading|deactivating)$/.test(execFileSync("systemctl", ["show", unit, "-p", "ActiveState", "--value"], { encoding: "utf8" }).trim()),
    stop: () => { execFileSync("systemctl", ["stop", unit]); },
    start: () => { execFileSync("systemctl", ["start", unit]); },
    check: async () => {
      for (let tries = 0; tries < 20; tries += 1) {
        const answered = await tools.call("accounts/list").then(() => true, () => false);
        if (answered) return true;
        await new Promise((done) => setTimeout(done, 1_000));
      }
      return false;
    },
    print: tools.print,
  };
}

async function main(): Promise<void> {
  const [command, id, ...rest] = process.argv.slice(2);
  const directory = `/etc/${NAME}`;
  // A closed terminal must not stop a command half way.
  process.stdout.on("error", () => undefined);
  const prompt = new TerminalPrompt();
  const tools: Tools = { call: socketCall(`/run/${NAME}/operator.sock`), prompt, print: (text) => void process.stdout.write(text) };
  if (rest.length > 0) throw new CliError("There are too many words in this command. A password is never part of it.");
  try {
    switch (command) {
      case "accounts": return tools.print(describeAccounts(await tools.call("accounts/list") as never));
      case "test-account": return tools.print(describeAccounts(await tools.call("accounts/test", { account: (await accountOf(tools, id)).id }) as never));
      case "test-accounts": return tools.print(describeAccounts(await tools.call("accounts/test-all") as never));
      case "reconnect":
        if (!(await reconnect(tools, id))) process.exitCode = 1;
        return;
      case "add-account":
        if (!(await addAccount(tools))) process.exitCode = 1;
        return;
      case "allow-agents":
      case "stop-agents":
        return tools.print(describeAccounts(await tools.call("accounts/agents", { account: (await accountOf(tools, id)).id, allowed: command === "allow-agents" }) as never));
      case "new-key":
        if (existsSync(`/opt/.${NAME}-upgrade/record`)) throw new CliError("An upgrade was cut off. Run the upgrade again first.");
        return await newKey(keyTools(tools));
      case "remove-old-key": {
        if (existsSync(`/opt/.${NAME}-upgrade/record`)) throw new CliError("An upgrade was cut off. Run the upgrade again first.");
        tools.print("This deletes the old key and everything that only it can read: the logins stored with it, and the copy of the stored data that the last upgrade saved. There is no way to get them back.\n");
        tools.print("The current logins stay. Going back to the earlier version of this program still works too, with: ./scripts/upgrade.sh --rollback\n");
        const answer = await prompt.ask("Type remove to go on", "stop");
        prompt.close();
        if (answer !== "remove") throw new CliError("The old key is still kept.");
        return await removeOldKey(keyTools(tools));
      }
      case "page-setup": return await pageSetup(tools, directory);
      case "page-off": return pageOff(tools, directory);
      case "page-certificate": return await fetchCertificate(directory, new URL(settingsOf(directory).origin).hostname);
      case "add-device": return await addDevice(tools, directory);
      case "remove-device": return await removeDevice(tools, directory);
      case "page-code": {
        const { origin } = settingsOf(directory);
        const { code } = await tools.call("code/sign-in");
        return tools.print(`Open ${origin} and choose "Use a code from the server".\nCode: ${String(code)}\nIt works once, for 10 minutes.\n`);
      }
      default: throw new CliError("This command is unknown.");
    }
  } finally {
    prompt.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof CliError || error instanceof NewKeyError ? error.message : error instanceof PromptCancelled ? "Cancelled. Nothing was changed." : "The command could not be completed."}\n`);
    process.exitCode = 1;
  });
}
