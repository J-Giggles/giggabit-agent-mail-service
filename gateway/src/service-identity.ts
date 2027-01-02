import { resolve } from "node:path";

import type { EmailManagerPolicy, GatewayAuditEvent } from "./gateway.js";
import type { AgentIdentityAuthority } from "./identity.js";
import {
  AgentIdentityRegistrationHandler,
  EmailManagerIdentityRegistrationHandler,
  type LocalNodeIdentityProvider,
} from "./identity-registration.js";
import { IdentityUnixServer } from "./identity-unix-server.js";
import { readTrustedSecretFile } from "./operator-config.js";

export interface StartIdentityServersOptions {
  authority: AgentIdentityAuthority;
  nodeIdentity: LocalNodeIdentityProvider;
  identitySocketPath: string;
  enrollmentByDirectory: boolean;
  emailManagerPolicy?: EmailManagerPolicy;
  emailManagerSocketPath?: string;
  emailManagerSecretFile?: string;
  /** Separate opt-in for placing the Email Manager socket inside its own dedicated ACL-restricted directory. */
  emailManagerEnrollmentByDirectory?: boolean;
  /** Required UID for the Email Manager enrollment secret file (0 in production). */
  secretOwnerUid?: number;
  audit?: (event: GatewayAuditEvent) => void;
}

export interface StartedIdentityServers {
  identityServer: IdentityUnixServer;
  emailManagerIdentityServer: IdentityUnixServer | undefined;
  stop(): Promise<void>;
}

/**
 * Starts the generic agent identity Unix socket and, when enabled by policy, the separate Email Manager
 * enrollment Unix socket. Fails closed and tears down any already-started socket on any configuration or
 * bind error so startup never leaves a dangling socket or hung event loop.
 */
export async function startIdentityServers(options: StartIdentityServersOptions): Promise<StartedIdentityServers> {
  const emailManagerEnabled = Boolean(options.emailManagerPolicy?.enabled);
  const hasEmSocket = Boolean(options.emailManagerSocketPath);
  const hasEmSecret = Boolean(options.emailManagerSecretFile);
  const hasEmByDir = Boolean(options.emailManagerEnrollmentByDirectory);

  if (emailManagerEnabled && (!hasEmSocket || !hasEmSecret)) {
    throw new Error("email-manager.json enables Email Manager, which requires both --email-manager-socket and --email-manager-enrollment-secret-file");
  }
  if (!emailManagerEnabled && (hasEmSocket || hasEmSecret || hasEmByDir)) {
    throw new Error("--email-manager-socket, --email-manager-enrollment-secret-file, and --email-manager-enrollment-by-directory require email-manager.json with enabled: true");
  }
  if (emailManagerEnabled && options.emailManagerSocketPath && resolve(options.emailManagerSocketPath) === resolve(options.identitySocketPath)) {
    throw new Error("--email-manager-socket must be separate from identity.sock");
  }

  const identityServer = new IdentityUnixServer({
    socketPath: options.identitySocketPath,
    handler: new AgentIdentityRegistrationHandler({ authority: options.authority, nodeIdentity: options.nodeIdentity }),
    protectedByDirectory: options.enrollmentByDirectory,
  });
  await identityServer.start();

  let emailManagerIdentityServer: IdentityUnixServer | undefined;
  if (emailManagerEnabled && options.emailManagerPolicy && options.emailManagerSocketPath && options.emailManagerSecretFile) {
    try {
      const enrollmentSecret = await readTrustedSecretFile(options.emailManagerSecretFile, {
        ...(options.secretOwnerUid === undefined ? {} : { ownerUid: options.secretOwnerUid }),
        minLength: 32,
      });
      emailManagerIdentityServer = new IdentityUnixServer({
        socketPath: options.emailManagerSocketPath,
        handler: new EmailManagerIdentityRegistrationHandler({
          authority: options.authority,
          nodeIdentity: options.nodeIdentity,
          policy: options.emailManagerPolicy,
          enrollmentSecret,
          ...(options.audit ? { audit: options.audit } : {}),
        }),
        // Never inherit generic --enrollment-by-directory; require explicit --email-manager-enrollment-by-directory.
        protectedByDirectory: hasEmByDir,
      });
      await emailManagerIdentityServer.start();
    } catch (error) {
      await emailManagerIdentityServer?.stop().catch(() => undefined);
      await identityServer.stop().catch(() => undefined);
      throw error;
    }
  }

  return {
    identityServer,
    emailManagerIdentityServer,
    async stop() {
      try {
        await emailManagerIdentityServer?.stop();
      } finally {
        await identityServer.stop();
      }
    },
  };
}
