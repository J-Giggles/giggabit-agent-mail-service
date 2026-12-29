import { join } from "node:path";

import { SqliteGatewayAudit } from "./audit.js";
import { MailCircuitBreaker, SqliteMailCircuitStateStore } from "./circuit-breaker.js";
import { readOperatorConfig } from "./operator-config.js";
import { readOutboundLimits } from "./outbound-limits.js";
import type { CredentialVault, StateFormat } from "./vault.js";

export type StateProblem = "adopt_july" | "audit" | "closed_accounts" | "logins" | "operator_policy" | "send_limits" | "send_state";

export interface StateReport {
  ok: boolean;
  state_format: StateFormat | null;
  logins: Record<StateFormat | "unreadable", number>;
  /** Only where there are any. Earlier builds do not open them, so their format does not matter. */
  closed_accounts?: { readable: number; unreadable: number };
  problems: StateProblem[];
}

/** Checks everything stored that can stop the service from starting. The report holds counts, never names. */
export async function checkState(
  vault: CredentialVault,
  stateDirectory: string,
  options: { adoptJuly?: boolean; closed?: CredentialVault; operatorConfig?: string | undefined; policyOwnerUid?: number } = {},
): Promise<StateReport> {
  const problems: StateProblem[] = [];
  const check = async (problem: StateProblem, work: () => unknown) => {
    try {
      await work();
    } catch {
      problems.push(problem);
    }
  };
  await check("send_state", () => {
    const store = new SqliteMailCircuitStateStore(join(stateDirectory, "outbound-state.sqlite"));
    try {
      // Restores the whole state as the service does. Nothing is saved.
      new MailCircuitBreaker({ stateStore: store });
    } finally {
      store.close();
    }
  });
  await check("audit", () => {
    // The key is never used, because nothing is recorded.
    new SqliteGatewayAudit({ path: join(stateDirectory, "audit.sqlite"), hashKey: Buffer.alloc(32) }).close();
  });
  await check("operator_policy", () =>
    readOperatorConfig(
      options.operatorConfig,
      options.policyOwnerUid === undefined ? {} : { ownerUid: options.policyOwnerUid },
    ),
  );
  await check("send_limits", () => {
    const { labels } = vault.checkLogins();
    for (const [grantId, label] of Object.entries(labels)) if (label !== "unreadable") readOutboundLimits(vault, grantId);
  });
  // Adopting changes the vault, so it waits until nothing else is wrong.
  if (options.adoptJuly && problems.length === 0) await check("adopt_july", () => vault.adoptJuly());

  const logins = { july: 0, public: 0, unreadable: 0 };
  let format: StateFormat | undefined;
  await check("logins", () => {
    const { ok, labels } = vault.checkLogins();
    for (const label of Object.values(labels)) logins[label] += 1;
    format = vault.recordedFormat();
    if (!ok) throw new Error("not every login can be read");
  });
  let closedAccounts: StateReport["closed_accounts"];
  await check("closed_accounts", () => {
    const labels = Object.values(options.closed?.checkLogins().labels ?? {});
    if (labels.length === 0) return;
    const unreadable = labels.filter((label) => label === "unreadable").length;
    closedAccounts = { readable: labels.length - unreadable, unreadable };
    if (unreadable > 0) throw new Error("not every closed account can be read");
  });
  return { ok: problems.length === 0, state_format: format ?? null, logins, ...(closedAccounts ? { closed_accounts: closedAccounts } : {}), problems };
}
