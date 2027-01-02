/** The page of the operator. It loads nothing from elsewhere, and it writes every value as text, never as HTML. */

export const pageHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Mail accounts</title>
<link rel="stylesheet" href="/page.css">
</head>
<body>
<main id="main"><p class="quiet">Loading…</p></main>
<div id="status" role="status" aria-live="polite"></div>
<noscript><p>This page needs JavaScript.</p></noscript>
<script src="/page.js"></script>
</body>
</html>
`;

export const oauthCallbackHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Mail sign-in</title>
<link rel="stylesheet" href="/page.css">
</head>
<body>
<main id="main"><section class="card"><h1>Sign-in received</h1><p class="quiet">Returning to Mail accounts… You may close this window if it stays open.</p></section></main>
<script src="/oauth-callback.js"></script>
</body>
</html>
`;

export const oauthCallbackScript = String.raw`"use strict";
if (window.opener) {
  try { window.opener.postMessage({ type: "giggabit-mail-oauth-done" }, location.origin); } catch {}
  try { window.close(); } catch {}
}
setTimeout(function () { location.replace("/#launchpad"); }, 400);
`;

export const pageStyle = `
:root {
  --ground: #f4f6f8; --sheet: #ffffff; --ink: #17212b; --soft: #566473; --line: #d5dce3;
  --act: #14508c; --act-ink: #ffffff; --good: #1c6b43; --bad: #a3281b; --open: #6b5310;
  --bad-ground: #fdf1ef;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ground: #11171d; --sheet: #1a222a; --ink: #e8edf2; --soft: #a0adba; --line: #323d48;
    --act: #8dc0f2; --act-ink: #0e1a26; --good: #7fcfa3; --bad: #f59c90; --open: #e2c26c;
    --bad-ground: #33201e;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--ground); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 1.5rem 1rem 6rem; }
h1 { font-size: 1.5rem; line-height: 1.2; margin: 0; text-wrap: balance; }
h2 { font-size: 1.0625rem; margin: 0; overflow-wrap: anywhere; }
p { margin: 0; }
.quiet { color: var(--soft); }
.top { display: flex; flex-wrap: wrap; gap: .75rem 1rem; align-items: center; justify-content: space-between; margin-bottom: 1rem; }
.row { display: flex; flex-wrap: wrap; gap: .5rem; }
button, input { font: inherit; }
button { min-height: 2.75rem; padding: .5rem 1rem; border: 1px solid var(--line); border-radius: .5rem; background: var(--sheet); color: var(--ink); cursor: pointer; }
button.main { background: var(--act); border-color: var(--act); color: var(--act-ink); font-weight: 600; }
button.plain { border-color: transparent; background: none; color: var(--act); padding-inline: .25rem; text-align: left; }
button.small { font-size: .875rem; text-decoration: underline; }
button:disabled { opacity: .55; cursor: default; }
:focus-visible { outline: 3px solid var(--act); outline-offset: 2px; }
.notice { background: var(--bad-ground); border: 1px solid var(--bad); border-radius: .5rem; padding: .75rem 1rem; margin-bottom: 1rem; }
ul { list-style: none; margin: 0; padding: 0; background: var(--sheet); border: 1px solid var(--line); border-radius: .75rem; }
li { padding: 1rem; display: grid; gap: .75rem 1rem; grid-template-columns: minmax(0, 1fr); }
li + li { border-top: 1px solid var(--line); }
.address { color: var(--soft); overflow-wrap: anywhere; }
.state { font-weight: 600; }
.works { color: var(--good); } .needs_you { color: var(--bad); } .unknown { color: var(--open); }
.when { color: var(--soft); font-size: .875rem; }
@media (min-width: 40rem) { li { grid-template-columns: minmax(0, 1fr) auto; align-items: center; } }
.problem:empty { display: none; }
.card { background: var(--sheet); border: 1px solid var(--line); border-radius: .75rem; padding: 1.25rem; display: grid; gap: 1rem; max-width: 30rem; margin: 10vh auto 0; }
.card button { width: 100%; } .card button.plain { width: auto; }
.word { font-size: 1.5rem; font-weight: 700; overflow-wrap: anywhere; }
dialog { width: min(34rem, calc(100vw - 1.5rem)); max-height: calc(100dvh - 1.5rem); overflow: auto; border: 1px solid var(--line); border-radius: .75rem; background: var(--sheet); color: var(--ink); padding: 1.25rem; }
dialog::backdrop { background: rgb(0 0 0 / .5); }
.stack { display: grid; gap: 1rem; }
label { display: grid; gap: .25rem; font-weight: 600; }
label.check { grid-template-columns: auto 1fr; align-items: center; gap: .625rem; font-weight: 400; min-height: 2.75rem; }
label small, .hint { font-weight: 400; color: var(--soft); font-size: .875rem; }
input { width: 100%; font-weight: 400; min-height: 2.75rem; padding: .5rem .75rem; border: 1px solid var(--soft); border-radius: .5rem; background: var(--sheet); color: var(--ink); }
input[type=checkbox] { width: 1.25rem; min-height: 1.25rem; height: 1.25rem; accent-color: var(--act); }
fieldset { border: 0; margin: 0; padding: 0; display: grid; gap: .75rem; }
legend { font-weight: 600; padding: 0; margin-bottom: .25rem; }
.server { display: grid; gap: .75rem; grid-template-columns: minmax(0, 1fr) 6rem; }
.server .check { grid-column: 1 / -1; }
.problem { color: var(--bad); font-weight: 600; }
.code { font: 700 1.75rem/1.2 ui-monospace, monospace; letter-spacing: .08em; overflow-wrap: anywhere; }
a.button { display: block; text-align: center; min-height: 2.75rem; padding: .625rem 1rem; border-radius: .5rem; background: var(--act); color: var(--act-ink); font-weight: 600; text-decoration: none; }
#status { position: fixed; inset: auto 0 0; pointer-events: none; }
#status p { margin: 0 auto 1rem; width: fit-content; max-width: calc(100vw - 2rem); padding: .75rem 1rem; border-radius: .5rem; background: var(--ink); color: var(--ground); }
`;

export const pageScript = String.raw`"use strict";
const main = document.getElementById("main");
const statusLine = document.getElementById("status");
const providers = { google: "Google", microsoft: "Microsoft", password: "IMAP" };
const states = { works: "✓ Works", needs_you: "! Needs you", unknown: "? Unknown" };

function el(tag, options, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(options || {})) {
    if (key === "on") node.addEventListener(tag === "form" ? "submit" : "click", value);
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
}
function show(...nodes) { main.replaceChildren(...nodes); }
let statusTimer;
function say(text) {
  clearTimeout(statusTimer);
  statusLine.replaceChildren(el("p", { textContent: text }));
  statusTimer = setTimeout(() => statusLine.replaceChildren(), 6000);
}

class Problem extends Error {
  constructor(message, code) {
    super(message);
    this.problem = code || "error";
    this.text = message;
  }
}
/* Only this open page knows it. After a reload, you sign in again. */
let pageToken = "";
let launchpadCleanup = null;
let launchpadLoaded = null;
let activeOAuthCancel = null;
const GUARDED_ACTIONS = new Set(["accounts/add", "accounts/agents", "accounts/update", "accounts/remove", "accounts/dismiss-pending", "reconnect/password", "oauth/google/start", "oauth/microsoft/start"]);

function isLaunchpadHash() { return location.hash === "#launchpad"; }
function teardownLaunchpad() {
  if (typeof activeOAuthCancel === "function") {
    const cancelOAuth = activeOAuthCancel;
    activeOAuthCancel = null;
    try { cancelOAuth(); } catch {}
  }
  if (typeof launchpadCleanup === "function") {
    const fn = launchpadCleanup;
    launchpadCleanup = null;
    try { fn(); } catch {}
  } else {
    launchpadCleanup = null;
  }
}
async function api(path, body) {
  let response;
  try {
    response = await fetch("/api/" + path, {
      method: "POST", headers: { "content-type": "application/json", "x-page-token": pageToken }, body: JSON.stringify(body || {}), credentials: "same-origin", cache: "no-store",
    });
  } catch {
    throw new Problem("The mail service can't be reached. Check that this device is connected to Tailscale.", "unreachable");
  }
  const answer = await response.json().catch(() => ({}));
  if (response.status === 401) { pageToken = ""; teardownLaunchpad(); welcome("You were signed out after 15 minutes."); throw new Problem("Sign in again.", "unauthorized"); }
  if (!response.ok) throw new Problem(answer.text || "Something went wrong.", answer.problem || "error");
  return answer;
}

const toBytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (letter) => letter.charCodeAt(0));
const toText = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function usePasskey(request) {
  let credential;
  try {
    credential = await navigator.credentials.get({ publicKey: {
      challenge: toBytes(request.challenge), rpId: request.rp_id, userVerification: "required", timeout: 110000,
      allowCredentials: request.passkeys.map((id) => ({ type: "public-key", id: toBytes(id) })),
    } });
  } catch {
    throw new Problem("The passkey was not used. Try again.", "cancelled");
  }
  const { authenticatorData, clientDataJSON, signature } = credential.response;
  return { id: toText(credential.rawId), challenge: request.challenge, client_data: toText(clientDataJSON), authenticator_data: toText(authenticatorData), signature: toText(signature) };
}

/* Runs one action of a button or form, and shows its problem next to it. */
async function run(button, place, label, work) {
  const before = button.textContent;
  button.disabled = true;
  button.textContent = label;
  place.textContent = "";
  try {
    await work();
  } catch (error) {
    place.textContent = error instanceof Problem ? error.message : "Something went wrong.";
  } finally {
    button.disabled = false;
    button.textContent = before;
  }
}

async function welcome(message) {
  teardownLaunchpad();
  closeDialog();
  const info = await api("welcome");
  if (info.signed_in && !message) return enterSignedIn();
  const problem = el("p", { className: "problem", role: "alert" });
  const signIn = el("button", { type: "button", className: "main", textContent: "Sign in with your passkey", on: () => run(signIn, problem, "Waiting for your device…", async () => {
    pageToken = (await api("sign-in", await usePasskey(await api("sign-in/request")))).page_token;
    await enterSignedIn();
  }) });
  show(el("section", { className: "card" },
    el("h1", { textContent: "Mail accounts" }),
    message ? el("p", { textContent: message }) : null,
    info.word ? el("div", {},
      el("p", { className: "quiet", textContent: "Your word" }),
      el("p", { className: "word", textContent: info.word }),
      el("p", { className: "hint", textContent: "Is this not the word you chose? Then close this page and enter nothing." })) : null,
    info.passkeys ? signIn : el("p", { textContent: "No device is registered yet. Run the command add-device on the server first." }),
    problem,
    el("div", { className: "row" },
      el("button", { type: "button", className: "plain", textContent: "Use a code from the server", on: codeForm }),
      el("button", { type: "button", className: "plain", textContent: "Register this device", on: registerForm }))));
}

function codeField() {
  return el("input", { name: "code", autocomplete: "off", autocapitalize: "characters", spellcheck: false, required: true, maxLength: 20 });
}
function codeForm() {
  const problem = el("p", { className: "problem", role: "alert" });
  const code = codeField();
  const button = el("button", { type: "submit", className: "main", textContent: "Sign in" });
  show(el("form", { className: "card", on: (event) => { event.preventDefault(); run(button, problem, "Signing in…", async () => { pageToken = (await api("sign-in/code", { code: code.value })).page_token; await enterSignedIn(); }); } },
    el("h1", { textContent: "Sign in with a code" }),
    el("p", { textContent: "Run this on the server. It shows a code that works once, for 10 minutes." }),
    el("p", { className: "hint", textContent: "giggabit-agent-mail-service-admin page-code" }),
    el("label", {}, "Code", code), button, problem,
    el("button", { type: "button", className: "plain", textContent: "Back", on: () => welcome() })));
  code.focus();
}
function registerForm() {
  const problem = el("p", { className: "problem", role: "alert" });
  const code = codeField();
  const name = el("input", { name: "name", autocomplete: "off", required: true, maxLength: 40, placeholder: "Phone" });
  const button = el("button", { type: "submit", className: "main", textContent: "Register this device" });
  show(el("form", { className: "card", on: (event) => { event.preventDefault(); run(button, problem, "Waiting for your device…", async () => {
    const request = await api("register/request", { code: code.value });
    let created;
    try {
      created = await navigator.credentials.create({ publicKey: {
        challenge: toBytes(request.challenge), rp: { id: request.rp_id, name: "Mail accounts" }, attestation: "none", timeout: 110000,
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "operator", displayName: "Operator" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        excludeCredentials: request.passkeys.map((id) => ({ type: "public-key", id: toBytes(id) })),
      } });
    } catch {
      throw new Problem("This device did not create a passkey. Get a new code and try again.");
    }
    const { response } = created;
    await api("register", { id: toText(created.rawId), name: name.value, challenge: request.challenge,
      client_data: toText(response.clientDataJSON), authenticator_data: toText(response.getAuthenticatorData()), public_key: toText(response.getPublicKey()) });
    show(el("section", { className: "card" }, el("h1", { textContent: "Almost done" }),
      el("p", { textContent: "Go back to the terminal and confirm this device there. Then continue here." }),
      el("button", { type: "button", className: "main", textContent: "Continue", on: () => welcome() })));
  }); } },
    el("h1", { textContent: "Register this device" }),
    el("p", { textContent: "Run this on the server. It shows a code that works once, for 10 minutes." }),
    el("p", { className: "hint", textContent: "giggabit-agent-mail-service-admin add-device" }),
    el("label", {}, "Code", code), el("label", {}, "Name of this device", name), button, problem,
    el("button", { type: "button", className: "plain", textContent: "Back", on: () => welcome() })));
  code.focus();
}

function when(value) {
  if (!value) return "Not tested yet";
  const date = new Date(value);
  return "Last test: " + new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(date);
}
async function accounts() { draw(await api("do/accounts/list")); }
function draw(data) {
  const order = { needs_you: 0, unknown: 1, works: 2 };
  const problem = el("p", { className: "problem", role: "alert" });
  const all = el("button", { type: "button", textContent: "Test all", on: () => run(all, problem, "Testing all accounts…", async () => {
    draw(await api("do/accounts/test-all"));
    say("All accounts were tested. An account tested within the last 10 seconds keeps its result.");
  }) });
  const count = data.accounts.filter((item) => item.state === "needs_you").length;
  const untested = data.accounts.filter((item) => item.state === "unknown").length;
  const summary = count ? count + (count === 1 ? " account needs you." : " accounts need you.") : untested ? "Nothing is known to be broken, but " + untested + (untested === 1 ? " account is" : " accounts are") + " unclear." : "All accounts work.";
  show(
    el("div", { className: "top" },
      el("div", {}, el("h1", { textContent: "Mail accounts" }), el("p", { className: "quiet", textContent: data.accounts.length ? summary : "" })),
      el("div", { className: "row" }, el("button", { type: "button", textContent: "Add an account", on: addDialog }), data.accounts.length ? all : null,
        el("button", { type: "button", textContent: "Sign out", on: async () => {
          try {
            await api("sign-out");
          } catch (err) {
            pageToken = "";
            if (!err || err.problem !== "unauthorized") {
              show(el("section", { className: "card" }, el("h1", { textContent: "Sign-out could not be confirmed" }),
                el("p", { className: "problem", role: "alert", textContent: "Close this tab and check your session." })));
            }
            return;
          }
          pageToken = "";
          await welcome();
        } }))),
    problem,
    ...data.notices.map((text) => el("p", { className: "notice", textContent: text })),
    data.accounts.length
      ? el("ul", {}, ...data.accounts.sort((a, b) => order[a.state] - order[b.state] || a.label.localeCompare(b.label)).map(row))
      : el("p", { textContent: "No accounts are connected yet." }));
}
function row(account) {
  const problem = el("p", { className: "problem", role: "alert" });
  const test = el("button", { type: "button", textContent: "Test again", "aria-label": "Test " + account.label + " again", on: () => run(test, problem, "Testing…", async () => {
    draw(await api("do/accounts/test", { input: { account: account.id } }));
  }) });
  const reconnect = el("button", { type: "button", className: account.state === "needs_you" ? "main" : "", textContent: "Reconnect", "aria-label": "Reconnect " + account.label, on: () => reconnectDialog(account) });
  return el("li", {},
    el("div", {},
      el("h2", { textContent: account.label }),
      el("p", { className: "address", textContent: [account.address, providers[account.provider]].filter(Boolean).join(" · ") }),
      el("p", { className: "state " + account.state, textContent: states[account.state] }), el("p", { textContent: account.text }),
      el("p", { className: "when", textContent: when(account.tested_at) }),
      el("p", { className: "when" }, (account.email_manager ? "Email Manager may use it. " : "") + (account.agents ? "General agents may use this account. " : "General agents may not use this account. "),
        el("button", { type: "button", className: "plain small", textContent: account.agents ? "Don't let general agents use it" : "Let general agents use it", "aria-label": (account.agents ? "Don't let general agents use " : "Let general agents use ") + account.label, on: () => agentsDialog(account) })), problem),
    el("div", { className: "row" }, test, reconnect));
}

let dialog;
function closeDialog() { if (dialog) { dialog.remove(); dialog = undefined; } }
function openDialog(title, ...content) {
  closeDialog();
  dialog = el("dialog", { "aria-labelledby": "dialog-title" }, el("div", { className: "stack" }, el("h1", { id: "dialog-title", textContent: title }), ...content));
  dialog.addEventListener("close", closeDialog);
  document.body.append(dialog);
  dialog.showModal();
}
const cancel = (options) => el("button", { type: "button", textContent: "Cancel", on: closeDialog, ...options });
/* Asks for the passkey again before anything can change. It confirms exactly this, so the password goes only once. */
async function confirmed(action, input) {
  const request = await api("confirm/request", { action, input: { ...input, password: undefined } });
  return api("do/" + action, { input, confirm: request.by_code ? null : await usePasskey(request) });
}
async function finished(result) {
  if (!result.connected) throw new Problem(result.text);
  closeDialog();
  await accounts();
  say(result.text);
}
function reconnectDialog(account) {
  if (account.provider === "password") {
    /* Nobody knows the address of a damaged login, so it cannot be tested here. */
    if (!account.servers) return openDialog("Reconnect " + account.label, el("p", { textContent: account.text }), el("p", { textContent: "Run add-password on the server and use this ID: " + account.id }), cancel());
    if (account.reason !== "unreachable") return serversDialog(account, account);
    return openDialog("Reconnect " + account.label,
      el("p", { textContent: "The server isn't answering at the moment. A new password alone probably won't help." }), el("p", { textContent: moved }),
      el("div", { className: "row" }, el("button", { type: "button", textContent: "Go on anyway", on: () => serversDialog(account, account) }), cancel({ autofocus: true })));
  }
  openDialog("Reconnect " + account.label, el("p", { textContent: "Google and Microsoft accounts are still reconnected on the server. Use the admin command add-google or add-microsoft with this account's ID: " + account.id }), cancel());
}

const moved = "If this mailbox has moved to another provider, enter the new provider's servers first.";
function serverFields(title, value) {
  const host = el("input", { value: value.host, required: true, autocomplete: "off", autocapitalize: "none", spellcheck: false, inputMode: "url" });
  const port = el("input", { value: String(value.port), required: true, inputMode: "numeric", pattern: "[0-9]{1,5}", autocomplete: "off" });
  const tls = el("input", { type: "checkbox", checked: value.implicit_tls });
  return {
    node: el("fieldset", {}, el("legend", { textContent: title }), el("div", { className: "server" },
      el("label", {}, "Server", host), el("label", {}, "Port", port),
      el("label", { className: "check" }, tls, el("span", { textContent: "Encrypted from the start (usual for ports 993 and 465)" })))),
    read: () => ({ host: host.value, port: Number(port.value), implicit_tls: tls.checked }),
  };
}
/* The servers come first. The password goes only to those that were confirmed here. */
function serversDialog(account, now) {
  const imap = serverFields("Reading (IMAP)", now.servers.imap);
  const smtp = serverFields("Sending (SMTP)", now.servers.smtp);
  const username = el("input", { value: now.username, required: true, maxLength: 254, autocomplete: "off", autocapitalize: "none", spellcheck: false });
  openDialog("Reconnect " + account.label,
    el("p", { className: "address", textContent: account.address }),
    el("p", { textContent: "Is this still the right mail server? " + moved }),
    account.local_server ? el("p", { textContent: "The stored server is on the machine of the mail service or has no full name. This page needs one with a full name, such as mail.example.com. To keep the stored one, run add-password on the server and use this ID: " + account.id }) : null,
    el("form", { className: "stack", on: (event) => { event.preventDefault(); passwordDialog(account, { servers: { imap: imap.read(), smtp: smtp.read() }, username: username.value }); } },
      imap.node, smtp.node, el("label", {}, "Login name", username),
      el("p", { className: "hint", textContent: "Without the box, the connection still switches to encryption before the password is sent." }),
      el("div", { className: "row" }, el("button", { type: "submit", className: "main", textContent: "Use these servers" }), cancel())));
}
function passwordDialog(account, chosen) {
  const problem = el("p", { className: "problem", role: "alert" });
  const password = el("input", { type: "password", required: true, autocomplete: "off", maxLength: 1024, "data-1p-ignore": "", "data-lpignore": "true" });
  const { imap, smtp } = chosen.servers;
  const button = el("button", { type: "submit", className: "main", textContent: "Test and save" });
  openDialog("Reconnect " + account.label,
    el("p", { className: "address", textContent: account.address }),
    el("p", { textContent: "The password goes to " + [...new Set([imap.host, smtp.host])].join(" and ") + "." }),
    el("form", { className: "stack", on: (event) => { event.preventDefault(); run(button, problem, "Testing with the server…", async () => {
      const input = { account: account.id, username: chosen.username, imap, smtp, password: password.value };
      password.value = "";
      await finished(await confirmed("reconnect/password", input));
    }); } },
      el("label", {}, "Password or app password", password),
      el("p", { className: "hint", textContent: "Nothing is saved until reading and sending both work. The connection is always encrypted before the password is sent." }),
      problem, el("div", { className: "row" }, button, el("button", { type: "button", textContent: "Change the servers", on: () => serversDialog(account, chosen) }), cancel())));
  password.focus();
}
function agentsDialog(account) {
  const allow = !account.agents;
  const problem = el("p", { className: "problem", role: "alert" });
  const button = el("button", { type: "button", className: "main", textContent: allow ? "Let general agents use it" : "Don't let general agents use it", on: () => run(button, problem, "Waiting for your passkey…", async () => {
    const data = await confirmed("accounts/agents", { account: account.id, allowed: allow });
    closeDialog();
    draw(data);
    say(allow ? "General agents may use " + account.label + " now." : "General agents may no longer use " + account.label + ". Disconnect the account to end Email Manager access.");
  }) });
  openDialog(allow ? "Let general agents use " + account.label + "?" : "Don't let general agents use " + account.label + " any more?",
    el("p", { className: "address", textContent: account.address }),
    el("p", { textContent: allow
      ? "Every general agent that is allowed to use this mail service can then read, send, move and trash mail in this account. It is all general agents or none. Email Manager keeps its separate access."
      : "The account stays connected, and you can still test it here. Work of general agents in this account fails from now on. Email Manager keeps access while this account stays connected; disconnect the account to end Email Manager access." }),
    allow ? el("p", { className: "hint", textContent: "General agents name this account " + account.id + "." }) : null,
    problem, el("div", { className: "row" }, button, cancel({ autofocus: true })));
}
const presets = {
  icloud: { imap: { host: "imap.mail.me.com", port: 993, implicit_tls: true }, smtp: { host: "smtp.mail.me.com", port: 587, implicit_tls: false } },
  other: { imap: { host: "", port: 993, implicit_tls: true }, smtp: { host: "", port: 465, implicit_tls: true } },
};
function addDialog() {
  const choose = (kind) => () => addForm(kind);
  openDialog("Add an account",
    el("button", { type: "button", textContent: "iCloud", on: choose("icloud") }),
    el("button", { type: "button", textContent: "Another provider (IMAP and SMTP)", on: choose("other") }),
    el("p", { className: "hint", textContent: "Google and Microsoft accounts are still added on the server, with the admin command." }), cancel());
}
function addForm(kind) {
  const icloud = kind === "icloud";
  const problem = el("p", { className: "problem", role: "alert" });
  const label = el("input", { required: true, maxLength: 60, autocomplete: "off", value: icloud ? "iCloud" : "" });
  const address = el("input", { type: "email", required: true, maxLength: 254, autocomplete: "off", autocapitalize: "none", spellcheck: false });
  const username = el("input", { maxLength: 254, autocomplete: "off", autocapitalize: "none", spellcheck: false });
  const password = el("input", { type: "password", required: true, autocomplete: "off", maxLength: 1024, "data-1p-ignore": "", "data-lpignore": "true" });
  const imap = serverFields("Reading (IMAP)", presets[kind].imap);
  const smtp = serverFields("Sending (SMTP)", presets[kind].smtp);
  const button = el("button", { type: "submit", className: "main", textContent: "Test and add" });
  openDialog(icloud ? "Add an iCloud account" : "Add an account",
    el("form", { className: "stack", on: (event) => { event.preventDefault(); run(button, problem, "Testing with the server…", async () => {
      const input = { label: label.value, address: address.value, username: username.value || undefined, imap: imap.read(), smtp: smtp.read(), password: password.value };
      password.value = "";
      await finished(await confirmed("accounts/add", input));
    }); } },
      el("label", {}, "Name in this list", label),
      el("label", {}, "Mail address", address),
      icloud
        ? el("div", {}, el("p", {}, "iCloud needs an app-specific password. Make one at ", el("a", { href: "https://account.apple.com", target: "_blank", rel: "noopener noreferrer", textContent: "account.apple.com" }), ", under Sign-In and Security, App-Specific Passwords."),
            el("p", {}, el("strong", { textContent: "Never enter your normal Apple password here." })))
        : el("label", {}, "Login name", el("small", { textContent: "Leave this empty if it is the mail address." }), username),
      el("label", {}, icloud ? "App-specific password" : "Password or app password", password),
      ...(icloud ? [] : [imap.node, smtp.node]),
      el("p", { className: "hint", textContent: "Nothing is saved until reading and sending both work. General agents may not use the account until you allow them." }),
      problem, el("div", { className: "row" }, button, cancel())));
  label.focus();
}

function loadLaunchpadAssets() {
  if (launchpadLoaded) return launchpadLoaded;
  launchpadLoaded = new Promise((resolve, reject) => {
    if (!document.querySelector('link[href="/launchpad-mail.css"]')) {
      document.head.append(el("link", { rel: "stylesheet", href: "/launchpad-mail.css" }));
    }
    if (window.LaunchpadMail && typeof window.LaunchpadMail.mount === "function") return resolve();
    const script = el("script", { src: "/launchpad-mail.js" });
    script.addEventListener("load", () => resolve(), { once: true });
    script.addEventListener("error", () => {
      launchpadLoaded = null;
      script.remove();
      reject(new Problem("Could not load Launchpad Mail interface.", "internal"));
    }, { once: true });
    document.head.append(script);
  });
  return launchpadLoaded;
}

function promptGatewayPassword(action, input) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (!settled) { settled = true; closeDialog(); fn(value); } };
    const hosts = [...new Set([input && input.imap && input.imap.host, input && input.smtp && input.smtp.host].filter(Boolean))];
    const password = el("input", { type: "password", required: true, autocomplete: "off", maxLength: 1024, "data-1p-ignore": "", "data-lpignore": "true" });
    const title = action === "accounts/add" ? "Enter mailbox password" : "Enter password to reconnect";
    openDialog(title,
      input && input.address ? el("p", { className: "address", textContent: input.address }) : null,
      hosts.length ? el("p", { textContent: "The password goes only to " + hosts.join(" and ") + "." }) : null,
      el("form", { className: "stack", on: (event) => {
        event.preventDefault();
        const value = password.value;
        password.value = "";
        finish(resolve, value);
      } },
        el("label", {}, "Password or app password", password),
        el("p", { className: "hint", textContent: "Nothing is saved until reading and sending both work. The password is never shared with the page." }),
        el("div", { className: "row" },
          el("button", { type: "submit", className: "main", textContent: "Continue" }),
          el("button", { type: "button", textContent: "Cancel", on: () => finish(reject, { problem: "cancelled", text: "Password entry was cancelled." }) }))));
    if (dialog) dialog.addEventListener("close", () => finish(reject, { problem: "cancelled", text: "Password entry was cancelled." }), { once: true });
    password.focus();
  });
}

async function runGoogleOAuthFlow(input) {
  const started = await confirmed("oauth/google/start", input);
  const popup = window.open(started.auth_url, "giggabit-mail-oauth", "width=520,height=680");
  if (!popup) {
    location.assign(started.auth_url);
    return { status: "pending", redirecting: true };
  }
  return new Promise((resolve, reject) => {
    let done = false;
    let checking = false;
    const stop = (fn, value) => {
      if (done) return;
      done = true;
      if (activeOAuthCancel === cancelFlow) activeOAuthCancel = null;
      clearInterval(timer);
      window.removeEventListener("message", onMessage);
      closeDialog();
      fn(value);
    };
    const cancelFlow = () => stop(reject, { problem: "cancelled", text: "Google sign-in was cancelled." });
    activeOAuthCancel = cancelFlow;
    openDialog("Sign in with Google",
      el("p", { textContent: "Complete Google sign-in in the other window. This page will update automatically once Google finishes." }),
      el("div", { className: "row" }, el("button", { type: "button", textContent: "Cancel", on: cancelFlow })));
    if (dialog) dialog.addEventListener("close", cancelFlow, { once: true });
    // Under COOP: same-origin, cross-origin popups report popup.closed === true while still open, so never auto-cancel on popup.closed.
    const check = async () => {
      if (done || checking) return;
      checking = true;
      try {
        const res = await api("do/oauth/google/status", { input: { state: started.state } });
        if (res.status !== "pending") stop(resolve, res);
      } catch (err) {
        stop(reject, { problem: err.problem || "oauth_expired", text: err.text || err.message || "Google sign-in failed." });
      } finally {
        checking = false;
      }
    };
    const onMessage = (event) => {
      if (event.origin === location.origin && event.data && event.data.type === "giggabit-mail-oauth-done") void check();
    };
    window.addEventListener("message", onMessage);
    const timer = setInterval(() => { void check(); }, 1500);
  });
}

async function runMicrosoftOAuthFlow(input) {
  const started = await confirmed("oauth/microsoft/start", input);
  return new Promise((resolve, reject) => {
    let done = false;
    let timer;
    const stop = (fn, value) => {
      if (done) return;
      done = true;
      if (activeOAuthCancel === cancelFlow) activeOAuthCancel = null;
      clearTimeout(timer);
      closeDialog();
      fn(value);
    };
    const cancelFlow = () => stop(reject, { problem: "cancelled", text: "Microsoft sign-in was cancelled." });
    activeOAuthCancel = cancelFlow;
    openDialog("Sign in with Microsoft",
      el("p", { textContent: "Open the link below and enter this one-time code to connect your Microsoft account." }),
      el("p", { className: "code", textContent: started.user_code }),
      el("a", { className: "button", href: started.verification_uri, target: "_blank", rel: "noopener noreferrer", textContent: "Open Microsoft sign-in" }),
      el("p", { className: "hint", textContent: "Waiting for Microsoft to confirm sign-in…" }),
      el("div", { className: "row" }, el("button", { type: "button", textContent: "Cancel", on: () => stop(reject, { problem: "cancelled", text: "Microsoft sign-in was cancelled." }) })));
    if (dialog) dialog.addEventListener("close", () => stop(reject, { problem: "cancelled", text: "Microsoft sign-in was cancelled." }), { once: true });
    const poll = async (delayMs) => {
      timer = setTimeout(async () => {
        if (done) return;
        try {
          const res = await api("do/oauth/microsoft/poll", { input: { flow_id: started.flow_id } });
          if (res.status === "pending") void poll((res.interval || started.interval || 5) * 1000);
          else stop(resolve, res);
        } catch (err) {
          stop(reject, { problem: err.problem || "oauth_expired", text: err.text || err.message || "Microsoft sign-in failed." });
        }
      }, delayMs);
    };
    void poll((started.interval || 5) * 1000);
  });
}

async function launchpadCall(action, input) {
  try {
    if (action === "accounts/add" || action === "reconnect/password") {
      const password = await promptGatewayPassword(action, input || {});
      return await confirmed(action, { ...(input || {}), password });
    }
    if (action === "oauth/google/start") return await runGoogleOAuthFlow(input || {});
    if (action === "oauth/microsoft/start") return await runMicrosoftOAuthFlow(input || {});
    if (GUARDED_ACTIONS.has(action)) return await confirmed(action, input || {});
    return await api("do/" + action, { input: input || {} });
  } catch (err) {
    if (err && typeof err === "object" && "problem" in err) throw { problem: err.problem, text: err.text || err.message || "Something went wrong." };
    throw { problem: "error", text: (err && err.message) || "Something went wrong." };
  }
}

async function launchpadSignOut() {
  teardownLaunchpad();
  try {
    await api("sign-out");
  } catch (err) {
    pageToken = "";
    if (!err || err.problem !== "unauthorized") throw err;
    return;
  }
  pageToken = "";
  await welcome();
}

async function mountLaunchpad() {
  teardownLaunchpad();
  closeDialog();
  await loadLaunchpadAssets();
  if (!isLaunchpadHash()) return accounts();
  if (!window.LaunchpadMail || typeof window.LaunchpadMail.mount !== "function") {
    throw new Problem("Launchpad Mail interface is unavailable.", "internal");
  }
  const root = el("div", { id: "launchpad-mail-root" });
  show(root);
  const cleanup = window.LaunchpadMail.mount({ root, call: launchpadCall, signOut: launchpadSignOut });
  launchpadCleanup = typeof cleanup === "function" ? cleanup : null;
}

async function enterSignedIn() {
  if (isLaunchpadHash()) return mountLaunchpad();
  teardownLaunchpad();
  return accounts();
}

if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("hashchange", () => {
    if (!pageToken) return;
    if (isLaunchpadHash()) void mountLaunchpad().catch((err) => welcome(err.message));
    else { teardownLaunchpad(); void accounts().catch((err) => welcome(err.message)); }
  });
}

welcome().catch((error) => show(el("section", { className: "card" }, el("h1", { textContent: "Mail accounts" }), el("p", { className: "problem", textContent: error.message }),
  el("button", { type: "button", textContent: "Try again", on: () => location.reload() }))));
`;
