import { hkdfSync } from "node:crypto";

import type { StateFormat } from "./vault.js";

/** The label is part of the key, so another one would give the same target another hash. */
const AUDIT_KEY_LABELS: Record<StateFormat, string> = {
  july: "host-mail-audit-v1",
  public: "giggabit-agent-mail-service-audit-v1",
};

export function deriveAuditKey(masterKey: Buffer, format: StateFormat): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), AUDIT_KEY_LABELS[format], 32));
}
