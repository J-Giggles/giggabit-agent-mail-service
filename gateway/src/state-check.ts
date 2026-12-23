import { join } from "node:path";

import { SqliteGatewayAudit } from "./audit.js";
import { MailCircuitBreaker, SqliteMailCircuitStateStore } from "./circuit-breaker.js";
import { readOperatorConfig } from "./operator-config.js";
import { readOutboundLimits } from "./outbound-limits.js";
import type { CredentialVault, StateFormat } from "./vault.js";

export type StateProblem = "adopt_july" | "audit" | "logins" | "operator_policy" | "send_limits" | "send_state";

export interface StateReport {
  ok: boolean;
  state_format: StateFormat | null;
  logins: Record<StateFormat | "unreadable", number>;
  problems: StateProblem[];
}

/** Checks everything stored that can stop the service from starting. The report holds counts, never names. */
export async function checkState(
  vault: CredentialVault,
  stateDirectory: string,
  options: { adoptJuly?: boolean; operatorConfig?: string | undefined } = {},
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
  await check("operator_policy", () => readOperatorConfig(options.operatorConfig));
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
  return { ok: problems.length === 0, state_format: format ?? null, logins, problems };
}
