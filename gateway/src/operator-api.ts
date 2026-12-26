import { z } from "zod";

import { ManagerError, type AccountManager, type Operator } from "./account-manager.js";

const account = z.string().min(1).max(128);
const mailServer = z.object({ host: z.string().max(253), port: z.number().int(), implicit_tls: z.boolean() }).strict();

const actions = {
  "accounts/list": z.object({}).strict(),
  "accounts/test": z.object({ account }).strict(),
  "accounts/test-all": z.object({}).strict(),
  "accounts/add": z.object({
    label: z.string().max(60), address: z.string().max(254), username: z.string().max(254).optional(), imap: mailServer, smtp: mailServer, password: z.string().max(1_024),
  }).strict(),
  "accounts/agents": z.object({ account, allowed: z.boolean() }).strict(),
  "reconnect/password": z.object({ account, username: z.string().max(254).optional(), imap: mailServer, smtp: mailServer, password: z.string().max(1_024) }).strict(),
};
export type ActionName = keyof typeof actions;

export function isAction(name: string): name is ActionName {
  return Object.hasOwn(actions, name);
}

/** These change something, so the page asks for the passkey again. */
export const guardedActions: ReadonlySet<string> = new Set(["accounts/add", "accounts/agents", "reconnect/password"]);

export interface ApiAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** The same actions for the page and for the command line. No answer or error ever holds a password or a token. */
export async function runAction(manager: AccountManager, name: ActionName, input: unknown, operator: Operator): Promise<ApiAnswer> {
  try {
    return { status: 200, body: await run(manager, name, input, operator) };
  } catch (error) {
    if (error instanceof ManagerError) return { status: 409, body: { problem: error.problem, text: error.message } };
    if (error instanceof z.ZodError) return { status: 400, body: { problem: "invalid", text: "Something in the form is missing or too long." } };
    return { status: 500, body: { problem: "internal", text: "Something went wrong here. Test the account to see how it is." } };
  }
}

async function run(manager: AccountManager, name: ActionName, raw: unknown, operator: Operator): Promise<Record<string, unknown>> {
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
    case "accounts/add":
      return { ...(await manager.add(actions[name].parse(raw), operator)) };
    case "accounts/agents": {
      const input = actions[name].parse(raw);
      manager.setAgents(input.account, input.allowed, operator);
      return manager.list();
    }
    case "reconnect/password": {
      const { account: id, ...login } = actions[name].parse(raw);
      return { ...(await manager.reconnectPassword(id, login, operator)) };
    }
  }
}
