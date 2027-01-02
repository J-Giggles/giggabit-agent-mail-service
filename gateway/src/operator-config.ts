import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";

import { z } from "zod";

import { MAX_ATTACHMENT_EXPORT_BYTES, type AttachmentExportPolicy, type EmailManagerPolicy, type MagicLinkPolicy } from "./gateway.js";
import { microsoftTenant } from "./microsoft-tenant.js";

const MAX_POLICY_BYTES = 1024 * 1024;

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
    // Existing rules may stay and are not checked, so that switching magic links off changes one word and always works.
    z.object({ enabled: z.literal(false), rules: z.unknown().optional() }).strict(),
    z.object({ enabled: z.literal(true), rules: z.array(rule).min(1) }).strict(),
  ]).optional(),
}).strict();

/**
 * The export policy has a file of its own. Versions without export refuse settings that they do not know, so with the
 * policy in the shared file they could not start after an upgrade was undone or rolled back. They never look at this one.
 */
const EXPORT_POLICY_FILE = "attachment-export.json";
const EMAIL_MANAGER_POLICY_FILE = "email-manager.json";
const OAUTH_PROVIDERS_FILE = "oauth-providers.json";
const exportSchema = z.union([
  // The other settings may stay and are not checked, so that switching export off changes one word and always works.
  z.object({ enabled: z.literal(false), grant_ids: z.unknown().optional(), max_bytes: z.unknown().optional() }).strict(),
  z.object({
    enabled: z.literal(true),
    grant_ids: z.array(z.string().trim().min(1).max(128)).min(1),
    max_bytes: z.number().int().min(1).max(MAX_ATTACHMENT_EXPORT_BYTES).optional(),
  }).strict(),
]);

const emailManagerSchema = z.union([
  z.object({
    enabled: z.literal(false),
    principal_id: z.unknown().optional(),
  }).strict(),
  z.object({
    enabled: z.literal(true),
    principal_id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/),
  }).strict(),
]);

const oauthProvidersSchema = z.object({
  google: z.object({
    client_id: z.string().trim().min(1).max(256),
    client_secret: z.string().trim().min(1).max(512),
  }).strict().optional(),
  microsoft: z.object({
    client_id: z.string().trim().min(1).max(256),
    tenant: z.string().trim().min(1).max(128).optional(),
  }).strict().optional(),
}).strict();

export interface OAuthProviderConfig {
  google?: { clientId: string; clientSecret: string };
  microsoft?: { clientId: string; tenant: string };
}

/** The names match the options of the gateway, so that no policy can be read and then forgotten. */
export interface OperatorConfig {
  attachmentExportPolicy?: AttachmentExportPolicy;
  emailManagerPolicy?: EmailManagerPolicy;
  magicLinkPolicy?: MagicLinkPolicy;
  oauthProviders?: OAuthProviderConfig;
}

export interface ReadOperatorConfigOptions {
  /** Required UID for policy files and their directory. Production always uses root (0). */
  ownerUid?: number;
}

class OperatorPolicyTrustError extends Error {}

function isTrustFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM" || code === "ELOOP";
}

async function assertPathHierarchy(targetDir: string, ownerUid: number, allowSymlinkAncestors: boolean): Promise<void> {
  const { root } = parse(targetDir);
  const rest = targetDir.slice(root.length).split("/").filter(Boolean);
  const prefixes = [root];
  for (const segment of rest) {
    prefixes.push(join(prefixes.at(-1)!, segment));
  }
  for (let index = 0; index < prefixes.length; index += 1) {
    const prefix = prefixes[index]!;
    const isParent = index === prefixes.length - 1;
    let info;
    try {
      info = await lstat(prefix);
    } catch (error) {
      if (isTrustFsError(error)) throw new OperatorPolicyTrustError("operator configuration path is not accessible");
      throw error;
    }
    if (isParent) {
      if (!info.isDirectory() || info.uid !== ownerUid || (info.mode & 0o022) !== 0) {
        throw new OperatorPolicyTrustError("operator configuration directory is not trusted");
      }
      continue;
    }
    if (info.uid !== 0 && info.uid !== ownerUid) {
      throw new OperatorPolicyTrustError("operator configuration ancestor is not trusted");
    }
    if (info.isSymbolicLink()) {
      if (!allowSymlinkAncestors) throw new OperatorPolicyTrustError("operator configuration ancestor is a symlink");
      continue;
    }
    if (!info.isDirectory()) throw new OperatorPolicyTrustError("operator configuration ancestor is not a directory");
    // Ancestors above the policy directory must not be writable by non-root unless sticky (for example /tmp).
    if ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0) {
      throw new OperatorPolicyTrustError("operator configuration ancestor is writable");
    }
  }
}

async function assertTrustedDirectory(directory: string, ownerUid: number): Promise<string> {
  const fullDir = resolve(directory);
  await assertPathHierarchy(fullDir, ownerUid, true);
  const resolvedDir = await realpath(fullDir);
  if (resolvedDir !== fullDir) {
    await assertPathHierarchy(resolvedDir, ownerUid, false);
  }
  return resolvedDir;
}

async function readTrustedPolicyFile(
  path: string,
  ownerUid: number,
  optional = false,
  forbidWorldRead = false,
): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (optional && code === "ENOENT") return undefined;
    if (isTrustFsError(error)) throw new OperatorPolicyTrustError("operator configuration file is not trusted");
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== ownerUid || (info.mode & 0o022) !== 0 || (forbidWorldRead && (info.mode & 0o007) !== 0)) {
      throw new OperatorPolicyTrustError("operator configuration file is not trusted");
    }
    if (info.size > MAX_POLICY_BYTES) {
      throw new Error("operator configuration file is too large");
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function readExportPolicy(path: string, ownerUid: number): Promise<AttachmentExportPolicy | undefined> {
  const text = await readTrustedPolicyFile(path, ownerUid, true);
  if (text === undefined) return undefined;
  const policy = exportSchema.parse(JSON.parse(text));
  if (!policy.enabled) return undefined;
  return { grantIds: policy.grant_ids, ...(policy.max_bytes === undefined ? {} : { maxBytes: policy.max_bytes }) };
}

async function readEmailManagerPolicy(path: string, ownerUid: number): Promise<EmailManagerPolicy | undefined> {
  const text = await readTrustedPolicyFile(path, ownerUid, true);
  if (text === undefined) return undefined;
  const policy = emailManagerSchema.parse(JSON.parse(text));
  if (!policy.enabled) return undefined;
  return {
    enabled: true,
    principalId: policy.principal_id,
  };
}

/** Reads a root-owned, non-world-readable secret file (O_NOFOLLOW, trusted parent hierarchy, minimum length). */
export async function readTrustedSecretFile(
  filePath: string,
  options: { ownerUid?: number; minLength?: number } = {},
): Promise<string> {
  const ownerUid = options.ownerUid ?? 0;
  const minLength = options.minLength ?? 32;
  const resolvedDir = await assertTrustedDirectory(dirname(filePath), ownerUid);
  const raw = await readTrustedPolicyFile(join(resolvedDir, basename(filePath)), ownerUid, false, true);
  const secret = (raw ?? "").trim();
  if (secret.length < minLength) {
    throw new Error(`secret file must contain at least ${minLength} characters`);
  }
  return secret;
}

async function readOAuthProviders(path: string, ownerUid: number): Promise<OAuthProviderConfig | undefined> {
  const text = await readTrustedPolicyFile(path, ownerUid, true, true);
  if (text === undefined) return undefined;
  const parsed = oauthProvidersSchema.parse(JSON.parse(text));
  const result: OAuthProviderConfig = {};
  if (parsed.google) {
    result.google = { clientId: parsed.google.client_id, clientSecret: parsed.google.client_secret };
  }
  if (parsed.microsoft) {
    result.microsoft = { clientId: parsed.microsoft.client_id, tenant: microsoftTenant(parsed.microsoft.tenant) };
  }
  return result.google || result.microsoft ? result : undefined;
}

/** How many mailboxes the policy names that nobody has, for example after a typing mistake. */
export function countUnknownExportGrants(policy: AttachmentExportPolicy | undefined, known: string[]): number {
  return [...new Set(policy?.grantIds)].filter((grantId) => !known.includes(grantId)).length;
}

/** Reads the operator policy, and sibling policy files in the same directory, only when root controls them. */
export async function readOperatorConfig(
  path: string | undefined,
  options: ReadOperatorConfigOptions = {},
): Promise<OperatorConfig> {
  if (!path) return {};
  const ownerUid = options.ownerUid ?? 0;
  try {
    const fullPath = resolve(path);
    const trustedDir = await assertTrustedDirectory(dirname(fullPath), ownerUid);
    const text = await readTrustedPolicyFile(join(trustedDir, basename(fullPath)), ownerUid);
    const value: unknown = JSON.parse(text!);
    const config = configSchema.parse(value);
    const attachmentExportPolicy = await readExportPolicy(join(trustedDir, EXPORT_POLICY_FILE), ownerUid);
    const emailManagerPolicy = await readEmailManagerPolicy(join(trustedDir, EMAIL_MANAGER_POLICY_FILE), ownerUid);
    const oauthProviders = await readOAuthProviders(join(trustedDir, OAUTH_PROVIDERS_FILE), ownerUid);
    return {
      ...(attachmentExportPolicy ? { attachmentExportPolicy } : {}),
      ...(emailManagerPolicy ? { emailManagerPolicy } : {}),
      ...(oauthProviders ? { oauthProviders } : {}),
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
  } catch (error) {
    if (error instanceof OperatorPolicyTrustError) {
      throw new Error("operator configuration is not trusted: check owner (root:<service-group>), mode, and symlinks");
    }
    throw new Error("operator configuration is invalid");
  }
}
