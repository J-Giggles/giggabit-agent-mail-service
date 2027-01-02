import { createHash, createPublicKey, timingSafeEqual } from "node:crypto";

import type { GatewayAuditEvent } from "./gateway.js";
import { EMAIL_MANAGER_SCOPES, type AgentIdentityAuthority, type EmailManagerScope } from "./identity.js";
const DEFAULT_LIFETIME_MS = 8 * 60 * 60 * 1_000;
const MIN_ENROLLMENT_SECRET_LENGTH = 32;
const REFUSAL_WINDOW_MS = 60_000;
const MAX_REFUSALS_PER_MINUTE = 10;
const MAX_AUDIT_REFUSALS_PER_MINUTE = 5;

export interface LocalNodeIdentityProvider {
  identifyLocal(): Promise<{ nodeId: string }>;
}

export interface AgentIdentityRegistrationHandlerOptions {
  authority: AgentIdentityAuthority;
  nodeIdentity: LocalNodeIdentityProvider;
}

export interface EmailManagerEnrollmentPolicy {
  enabled: true;
  principalId: string;
  allowedPeerUids?: number[];
  scopes?: readonly EmailManagerScope[];
}

export interface EmailManagerIdentityRegistrationOptions {
  authority: AgentIdentityAuthority;
  nodeIdentity: LocalNodeIdentityProvider;
  policy: EmailManagerEnrollmentPolicy;
  /** Dedicated root-provisioned enrollment secret readable only by the Email Manager peer. */
  enrollmentSecret?: string;
  /** Optional peer verifier (for example kernel SO_PEERCRED UID verification). */
  verifyPeer?: (request: Request) => boolean | Promise<boolean>;
  audit?: (event: GatewayAuditEvent) => void;
  now?: () => Date;
}

function sameSecret(left: string, right: string): boolean {
  const hash = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(hash(left), hash(right));
}

function registrationError(): Response {
  return Response.json({ error: "identity_registration_failed" }, { status: 401 });
}

export class AgentIdentityRegistrationHandler {
  readonly #authority: AgentIdentityAuthority;
  readonly #nodeIdentity: LocalNodeIdentityProvider;

  constructor(options: AgentIdentityRegistrationHandlerOptions) {
    this.#authority = options.authority;
    this.#nodeIdentity = options.nodeIdentity;
  }

  async handle(request: Request): Promise<Response> {
    try {
      const node = await this.#nodeIdentity.identifyLocal();
      const value = (await request.json()) as Record<string, unknown>;
      if (
        typeof value.run_id !== "string" ||
        typeof value.public_key !== "string" ||
        (value.lifetime_ms !== undefined && typeof value.lifetime_ms !== "number") ||
        value.role !== undefined ||
        value.scopes !== undefined ||
        value.principal_name !== undefined
      ) {
        return registrationError();
      }
      const publicKey = createPublicKey({
        key: Buffer.from(value.public_key, "base64url"),
        format: "der",
        type: "spki",
      });
      const token = this.#authority.issue({
        runId: value.run_id,
        nodeId: node.nodeId,
        publicKey,
        lifetimeMs: value.lifetime_ms ?? DEFAULT_LIFETIME_MS,
      });
      return Response.json(
        { token, node_id: node.nodeId },
        { headers: { "cache-control": "no-store" } },
      );
    } catch {
      return registrationError();
    }
  }
}

/**
 * Separately verified enrollment handler for the Email Manager bot.
 * Served only on its dedicated local enrollment socket; a self-declared name, run ID,
 * shared user, or shared node alone cannot obtain this identity.
 */
export class EmailManagerIdentityRegistrationHandler {
  readonly #authority: AgentIdentityAuthority;
  readonly #nodeIdentity: LocalNodeIdentityProvider;
  readonly #policy: EmailManagerEnrollmentPolicy;
  readonly #enrollmentSecret: string | undefined;
  readonly #verifyPeer: ((request: Request) => boolean | Promise<boolean>) | undefined;
  readonly #audit: ((event: GatewayAuditEvent) => void) | undefined;
  readonly #now: () => Date;
  readonly #refusals: number[] = [];
  readonly #auditedRefusals: number[] = [];

  constructor(options: EmailManagerIdentityRegistrationOptions) {
    if (!options.enrollmentSecret && !options.verifyPeer) {
      throw new Error("email manager enrollment requires a separate peer verifier or enrollment secret");
    }
    if (options.policy.allowedPeerUids?.length && !options.verifyPeer) {
      throw new Error("email manager allowedPeerUids requires a peer verifier");
    }
    if (options.enrollmentSecret !== undefined && options.enrollmentSecret.length < MIN_ENROLLMENT_SECRET_LENGTH) {
      throw new Error(`email manager enrollment secret must be at least ${MIN_ENROLLMENT_SECRET_LENGTH} characters`);
    }
    this.#authority = options.authority;
    this.#nodeIdentity = options.nodeIdentity;
    this.#policy = options.policy;
    this.#enrollmentSecret = options.enrollmentSecret;
    this.#verifyPeer = options.verifyPeer;
    this.#audit = options.audit;
    this.#now = options.now ?? (() => new Date());
  }

  #prune(list: number[], nowMs: number): void {
    const cutoff = nowMs - REFUSAL_WINDOW_MS;
    while (list.length > 0 && list[0]! <= cutoff) list.shift();
  }

  #recordRefusal(action: string, runId = "unknown", nodeId = "local"): void {
    const nowMs = this.#now().getTime();
    this.#prune(this.#refusals, nowMs);
    this.#refusals.push(nowMs);
    this.#prune(this.#auditedRefusals, nowMs);
    if (this.#auditedRefusals.length < MAX_AUDIT_REFUSALS_PER_MINUTE) {
      this.#auditedRefusals.push(nowMs);
      this.#audit?.({
        occurredAt: new Date(nowMs).toISOString(),
        runId,
        nodeId,
        grantId: "email-manager",
        action,
      });
    }
  }

  async handle(request: Request): Promise<Response> {
    const nowMs = this.#now().getTime();
    this.#prune(this.#refusals, nowMs);
    if (this.#refusals.length >= MAX_REFUSALS_PER_MINUTE) {
      return Response.json({ error: "too_many_attempts" }, { status: 429 });
    }
    const record = (action: string, runId = "unknown", nodeId = "local") => {
      this.#audit?.({
        occurredAt: this.#now().toISOString(),
        runId,
        nodeId,
        grantId: "email-manager",
        action,
      });
    };
    try {
      if (!this.#policy.enabled) {
        this.#recordRefusal("email_manager.identity.refused.disabled");
        return registrationError();
      }
      if (this.#enrollmentSecret !== undefined) {
        const auth = request.headers.get("authorization") ?? "";
        if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice("Bearer ".length), this.#enrollmentSecret)) {
          this.#recordRefusal("email_manager.identity.refused.credential");
          return registrationError();
        }
      }
      if (this.#verifyPeer && !(await this.#verifyPeer(request))) {
        this.#recordRefusal("email_manager.identity.refused.peer");
        return registrationError();
      }
      const node = await this.#nodeIdentity.identifyLocal();
      const value = (await request.json()) as Record<string, unknown>;
      if (
        typeof value.run_id !== "string" ||
        typeof value.public_key !== "string" ||
        (value.lifetime_ms !== undefined && typeof value.lifetime_ms !== "number")
      ) {
        this.#recordRefusal("email_manager.identity.refused.invalid", "unknown", node.nodeId);
        return registrationError();
      }
      const publicKey = createPublicKey({
        key: Buffer.from(value.public_key, "base64url"),
        format: "der",
        type: "spki",
      });
      const scopes = this.#policy.scopes ?? EMAIL_MANAGER_SCOPES;
      const token = this.#authority.issue({
        runId: value.run_id,
        nodeId: node.nodeId,
        publicKey,
        lifetimeMs: value.lifetime_ms ?? DEFAULT_LIFETIME_MS,
        role: "email_manager",
        principalName: this.#policy.principalId,
        scopes,
      });
      record("email_manager.identity.issued", value.run_id, node.nodeId);
      return Response.json(
        { token, node_id: node.nodeId, role: "email_manager", principal: this.#policy.principalId, scopes: [...scopes] },
        { headers: { "cache-control": "no-store" } },
      );
    } catch {
      this.#recordRefusal("email_manager.identity.refused.error");
      return registrationError();
    }
  }
}
