import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { MAX_ATTACHMENT_EXPORT_BYTES, type AttachmentExportPolicy, type MagicLinkPolicy } from "./gateway.js";

const sender = z.string().trim().min(3).max(320).refine(
  (value) => /^[^\s@]+@[^\s@]+$/.test(value),
  "expected sender must be an email address",
).transform((value) => value.toLowerCase());

const hostname = z.string().trim().min(1).max(253).refine(
  (value) => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value) && !value.includes(".."),
  "expected hostname must be an exact DNS hostname",
).transform((value) => value.toLowerCase());

const rule = z.object({
  grant_id: z.string().trim().min(1).max(128),
  expected_senders: z.array(sender).min(1),
  expected_hostnames: z.array(hostname).min(1),
}).strict();

const configSchema = z.object({
  magic_link: z.union([
    z.object({ enabled: z.literal(false) }).strict(),
    z.object({ enabled: z.literal(true), rules: z.array(rule).min(1) }).strict(),
  ]).optional(),
}).strict();

/**
 * The export policy has a file of its own. Versions without export refuse settings that they do not know, so with the
 * policy in the shared file they could not start after an upgrade was undone or rolled back. They never look at this one.
 */
const EXPORT_POLICY_FILE = "attachment-export.json";
const exportSchema = z.union([
  // The other settings may stay and are not checked, so that switching export off changes one word and always works.
  z.object({ enabled: z.literal(false), grant_ids: z.unknown().optional(), max_bytes: z.unknown().optional() }).strict(),
  z.object({
    enabled: z.literal(true),
    grant_ids: z.array(z.string().trim().min(1).max(128)).min(1),
    max_bytes: z.number().int().min(1).max(MAX_ATTACHMENT_EXPORT_BYTES).optional(),
  }).strict(),
]);

/** The names match the options of the gateway, so that no policy can be read and then forgotten. */
export interface OperatorConfig {
  attachmentExportPolicy?: AttachmentExportPolicy;
  magicLinkPolicy?: MagicLinkPolicy;
}

async function readExportPolicy(path: string): Promise<AttachmentExportPolicy | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const policy = exportSchema.parse(JSON.parse(text));
  if (!policy.enabled) return undefined;
  return { grantIds: policy.grant_ids, ...(policy.max_bytes === undefined ? {} : { maxBytes: policy.max_bytes }) };
}

/** How many mailboxes the policy names that nobody has, for example after a typing mistake. */
export function countUnknownExportGrants(policy: AttachmentExportPolicy | undefined, known: string[]): number {
  return [...new Set(policy?.grantIds)].filter((grantId) => !known.includes(grantId)).length;
}

/** Reads the operator policy, and the export policy in the same directory. */
export async function readOperatorConfig(path: string | undefined): Promise<OperatorConfig> {
  if (!path) return {};
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    const config = configSchema.parse(value);
    const attachmentExportPolicy = await readExportPolicy(join(dirname(path), EXPORT_POLICY_FILE));
    return {
      ...(attachmentExportPolicy ? { attachmentExportPolicy } : {}),
      ...(config.magic_link?.enabled
        ? {
            magicLinkPolicy: {
              rules: config.magic_link.rules.map((value) => ({
                grantId: value.grant_id,
                expectedSenders: value.expected_senders,
                expectedHostnames: value.expected_hostnames,
              })),
            },
          }
        : {}),
    };
  } catch {
    throw new Error("operator configuration is invalid");
  }
}
