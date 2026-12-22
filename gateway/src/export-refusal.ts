export type AttachmentExportRefusalReason =
  | "active_content"
  | "busy"
  | "infected"
  | "invalid_content"
  | "not_enabled"
  | "scan_failed"
  | "too_large"
  | "type_mismatch"
  | "type_not_allowed"
  | "unavailable";

/** The reason goes to the operator's audit log only. Callers receive the same message for every refusal. */
export class AttachmentExportRefusal extends Error {
  readonly reason: AttachmentExportRefusalReason;

  constructor(reason: AttachmentExportRefusalReason) {
    super("attachment export was refused");
    this.reason = reason;
  }
}
