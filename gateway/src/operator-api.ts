import { z } from "zod";

import { ManagerError, type AccountManager, type Operator } from "./account-manager.js";

const account = z.string().min(1).max(128);
const revision = z.string().min(1).max(64);
const mailServer = z.object({ host: z.string().max(253), port: z.number().int(), implicit_tls: z.boolean() }).strict();
const oauthStart = z.union([
  z.object({ label: z.string().max(60), address: z.string().max(254) }).strict(),
  z.object({ account, revision }).strict(),
]);

const actions = {
  "accounts/list": z.object({}).strict(),
  "accounts/test": z.object({ account }).strict(),
  "accounts/test-all": z.object({}).strict(),
  "accounts/sync": z.object({ account }).strict(),
  "accounts/add": z.object({
    label: z.string().max(60), address: z.string().max(254), username: z.string().max(254).optional(), imap: mailServer, smtp: mailServer, password: z.string().max(1_024),
  }).strict(),
  "accounts/update": z.object({
    account,
    revision,
    label: z.string().max(60),
    display_name: z.string().max(120),
    send_as: z.string().max(254),
    labels: z.array(z.string().max(40)).max(20),
  }).strict(),
  "accounts/remove": z.object({ account, revision }).strict(),
  "accounts/dismiss-pending": z.object({ id: account }).strict(),
  "accounts/agents": z.object({ account, allowed: z.boolean() }).strict(),
  "reconnect/password": z.object({
    account,
    revision: revision.optional(),
    username: z.string().max(254).optional(),
    imap: mailServer,
    smtp: mailServer,
    password: z.string().max(1_024),
  }).strict(),
  "oauth/google/start": oauthStart,
  "oauth/google/status": z.object({ state: z.string().min(1).max(128) }).strict(),
  "oauth/microsoft/start": oauthStart,
  "oauth/microsoft/poll": z.object({ flow_id: z.string().min(1).max(128) }).strict(),
};
export type ActionName = keyof typeof actions;

export function isAction(name: string): name is ActionName {
  return Object.hasOwn(actions, name);
}

/** These change something, so the page asks for the passkey again. */
export const guardedActions: ReadonlySet<string> = new Set([
  "accounts/add",
  "accounts/agents",
  "accounts/update",
  "accounts/remove",
  "accounts/dismiss-pending",
  "reconnect/password",
  "oauth/google/start",
  "oauth/microsoft/start",
]);

export interface ActionContext {
  googleRedirectUri?: string;
}

export interface ApiAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** The same actions for the page and for the command line. No answer or error ever holds a password or a token. */
export async function runAction(
  manager: AccountManager,
  name: ActionName,
  input: unknown,
  operator: Operator,
  context: ActionContext = {},
): Promise<ApiAnswer> {
  try {
    return { status: 200, body: await run(manager, name, input, operator, context) };
  } catch (error) {
    if (error instanceof ManagerError) return { status: 409, body: { problem: error.problem, text: error.message } };
    if (error instanceof z.ZodError) return { status: 400, body: { problem: "invalid", text: "Something in the form is missing or too long." } };
    return { status: 500, body: { problem: "internal", text: "Something went wrong here. Test the account to see how it is." } };
  }
}

async function run(
  manager: AccountManager,
  name: ActionName,
  raw: unknown,
  operator: Operator,
  context: ActionContext,
): Promise<Record<string, unknown>> {
  switch (name) {
    case "accounts/list":
      actions[name].parse(raw);
      return manager.list();
    case "accounts/test":
      await manager.test(actions[name].parse(raw).account, operator);
      return manager.list();
    case "accounts/test-all":
      actions[name].parse(raw);
      await manager.testAll(operator);
      return manager.list();
    case "accounts/sync": {
      const result = await manager.sync(actions[name].parse(raw).account, operator);
      return { ...result, ...manager.list() };
    }
    case "accounts/add": {
      const result = await manager.add(actions[name].parse(raw), operator);
      return { ...result, ...manager.list() };
    }
    case "accounts/update": {
      const { account: id, ...changes } = actions[name].parse(raw);
      manager.update(id, changes, operator);
      return manager.list();
    }
    case "accounts/remove": {
      const input = actions[name].parse(raw);
      const result = await manager.remove(input.account, input.revision, operator);
      return { ...result, ...manager.list() };
    }
    case "accounts/dismiss-pending": {
      manager.dismissPendingRevocation(actions[name].parse(raw).id, operator);
      return manager.list();
    }
    case "accounts/agents": {
      const input = actions[name].parse(raw);
      manager.setAgents(input.account, input.allowed, operator);
      return manager.list();
    }
    case "reconnect/password": {
      const { account: id, ...login } = actions[name].parse(raw);
      const result = await manager.reconnectPassword(id, login, operator);
      return { ...result, ...manager.list() };
    }
    case "oauth/google/start": {
      if (!context.googleRedirectUri) throw new ManagerError("oauth_not_configured");
      return { ...manager.startGoogleOAuth(actions[name].parse(raw), context.googleRedirectUri, operator) };
    }
    case "oauth/google/status": {
      const result = manager.googleOAuthStatus(actions[name].parse(raw).state, operator);
      return result.status === "pending" ? { ...result } : { ...result, ...manager.list() };
    }
    case "oauth/microsoft/start":
      return { ...(await manager.startMicrosoftOAuth(actions[name].parse(raw), operator)) };
    case "oauth/microsoft/poll": {
      const result = await manager.pollMicrosoftOAuth(actions[name].parse(raw).flow_id, operator);
      return result.status === "pending" ? { ...result } : { ...result, ...manager.list() };
    }
  }
}
