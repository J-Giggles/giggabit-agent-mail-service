import { writeFileSync } from "node:fs";

import type { AttachmentToCheck } from "./attachment-export.js";

// Runs in its own process, started by attachment-checker.ts. It checks one file and is then ended.

// If the host runs out of memory, this process should end before the gateway does.
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not available outside Linux.
}

// Tests load this file as TypeScript, where the other one has its own name too.
const source = new URL(import.meta.url.endsWith(".ts") ? "./attachment-export.ts" : "./attachment-export.js", import.meta.url).href;
const { AttachmentExportRefusal, checkExportableAttachment } = await import(source) as typeof import("./attachment-export.js");

process.on("message", ({ filename, contentType, content }: Omit<AttachmentToCheck, "content"> & { content: Uint8Array }) => {
  try {
    const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    process.send!({ checked: checkExportableAttachment({ filename, contentType, content: bytes }) });
  } catch (error) {
    process.send!({ refused: error instanceof AttachmentExportRefusal ? error.reason : "check_failed" });
  }
});
process.send!({ ready: true });
