#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { AccountManager, settleAccounts } from "./account-manager.js";
import { openAccountStore } from "./account-store.js";
import { SqliteGatewayAudit } from "./audit.js";
import { deriveAuditKey } from "./audit-key.js";
import { BwrapAttachmentInspector } from "./attachment-inspector.js";
import { MailCircuitBreaker, SqliteMailCircuitStateStore } from "./circuit-breaker.js";
import { commandOption } from "./cli-options.js";
import { ClamAvScanner } from "./clamav-scanner.js";
import { readSystemdCredential } from "./credential-file.js";
import { HostMailGateway } from "./gateway.js";
import { GatewayHttpServer } from "./http-server.js";
import { AgentIdentityAuthority } from "./identity.js";
import { AgentIdentityRegistrationHandler } from "./identity-registration.js";
import { IdentityUnixServer } from "./identity-unix-server.js";
import { ImapSmtpProvider } from "./imap-smtp-provider.js";
import { GatewayMcpHandler } from "./mcp-handler.js";
import { VaultMailboxConnectionSource } from "./oauth-connection-source.js";
import { readOutboundLimits } from "./outbound-limits.js";
import { pageFiles } from "./operator-cli.js";
import { countUnknownExportGrants, readOperatorConfig } from "./operator-config.js";
import { OperatorDesk, OperatorPageServer, OperatorSocketServer } from "./operator-server.js";
import { AttachmentQuarantine } from "./quarantine.js";
import { AgentRunEndHandler } from "./run-end-handler.js";
import { lockState, StateInUseError } from "./state-lock.js";
import { TailscaleCliVerifier } from "./tailnet.js";
import { CredentialVault, type MailboxGrantSummary } from "./vault.js";

function requiredOption(name: string): string {
  const value = commandOption(process.argv, name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const stateDirectory = requiredOption("--state-dir");
  const runtimeDirectory = requiredOption("--runtime-dir");
  const host = requiredOption("--host");
  const port = Number.parseInt(commandOption(process.argv, "--port") ?? "45873", 10);
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) throw new Error("--port is invalid");

  const releaseState = lockState(stateDirectory);
  const masterKey = readSystemdCredential("mail-vault-master");
  const vault = new CredentialVault({ databasePath: join(stateDirectory, "vault.sqlite"), masterKey });
  const auditKey = deriveAuditKey(masterKey, vault.stateFormat());
  // Accounts that agents may not use.
  const closedVault = new CredentialVault({ databasePath: join(stateDirectory, "closed-accounts.sqlite"), masterKey });
  // Before agents can ask for anything.
  settleAccounts(vault, closedVault);
  masterKey.fill(0);
  const audit = new SqliteGatewayAudit({ path: join(stateDirectory, "audit.sqlite"), hashKey: auditKey });
  auditKey.fill(0);
  const circuitStore = new SqliteMailCircuitStateStore(join(stateDirectory, "outbound-state.sqlite"));
  const circuitBreaker = new MailCircuitBreaker({ stateStore: circuitStore });
  const scanner = new ClamAvScanner();
  const quarantine = new AttachmentQuarantine({
    root: join(runtimeDirectory, "attachments"),
    scanner,
  });
  await quarantine.cleanupExpired();

  const connections = new VaultMailboxConnectionSource({ vault, other: closedVault });
  const operatorConfig = await readOperatorConfig(commandOption(process.argv, "--operator-config"));
  const providerOf = (grant: MailboxGrantSummary) => {
    const outboundLimits = readOutboundLimits(vault, grant.grantId);
    return new ImapSmtpProvider({
        grant: {
          grantId: grant.grantId,
          label: grant.label,
          provider: grant.provider,
          ...(outboundLimits ? { outboundLimits } : {}),
        },
        connections,
      });
  };
  const providers = vault.list().map(providerOf);
  const gateway = new HostMailGateway({
    providers,
    audit: (event) => audit.record(event),
    auditAll: (events) => audit.recordAll(events),
    circuitBreaker,
    quarantine,
    attachmentInspector: new BwrapAttachmentInspector(),
    exportScanner: scanner,
    ...operatorConfig,
  });
  // An account that is closed to agents exists too. Its export works as soon as it is opened.
  const unknownExportGrants = countUnknownExportGrants(operatorConfig.attachmentExportPolicy, [...vault.list(), ...closedVault.list()].map((grant) => grant.grantId));
  if (unknownExportGrants > 0) {
    process.stderr.write(`Attachment export names ${unknownExportGrants} mailbox grant(s) that do not exist.\n`);
  }
  const tailnet = new TailscaleCliVerifier();
  const authority = new AgentIdentityAuthority({ signingKey: randomBytes(32) });
  const identityServer = new IdentityUnixServer({
    socketPath: join(runtimeDirectory, "identity.sock"),
    handler: new AgentIdentityRegistrationHandler({ authority, nodeIdentity: tailnet }),
    protectedByDirectory: process.argv.includes("--enrollment-by-directory"),
  });
  await identityServer.start();
  const server = new GatewayHttpServer({
    host,
    port,
    handler: new GatewayMcpHandler({ authority, gateway, tailnet }),
    runEndHandler: new AgentRunEndHandler({ authority, tailnet, quarantine }),
  });
  try {
    await server.start();
  } catch (error) {
    await identityServer.stop();
    throw error;
  }
  const operator = await startOperator().catch(() => {
    process.stderr.write("The account commands and the account page could not start. Mail works without them.\n");
    return undefined;
  });

  /** What the operator uses. Mail keeps working when it cannot start. */
  async function startOperator(): Promise<{ stop(): Promise<void> }> {
    const store = openAccountStore(join(stateDirectory, "accounts.sqlite"));
    const manager = new AccountManager({
      vault, connections, store,
      closed: { vault: closedVault, connections: new VaultMailboxConnectionSource({ vault: closedVault, other: vault }) },
      audit: (event) => audit.record(event),
      onAgents: (grantId, allowed) => {
        const grant = allowed ? vault.list().find((item) => item.grantId === grantId) : undefined;
        if (grant) gateway.open(providerOf(grant));
        else gateway.close(grantId);
      },
    });
    const desk = new OperatorDesk();
    const socket = new OperatorSocketServer({ manager, desk, socketPath: join(runtimeDirectory, "operator.sock"), audit: (event) => audit.record(event) });
    await socket.start();

    const operatorConfigPath = commandOption(process.argv, "--operator-config");
    const files = operatorConfigPath ? pageFiles(dirname(operatorConfigPath)) : undefined;
    let page: OperatorPageServer | undefined;
    let again: NodeJS.Timeout | undefined;
    let stopped = false;
    const startPage = async (first: boolean): Promise<void> => {
      if (!files || !existsSync(files.settingsPath)) return;
      const next = new OperatorPageServer({ manager, desk, host, tailnet, audit: (event) => audit.record(event), ...files });
      try {
        await next.start();
        if (stopped) await next.stop();
        else page = next;
      } catch {
        await next.stop();
        if (first) process.stderr.write("The account page could not start. It tries again every 30 seconds. If it stays away, run page-setup again.\n");
        // Another program may hold its port for a while.
        if (!stopped) again = setTimeout(() => void startPage(false), 30_000).unref();
      }
    };
    await startPage(true);
    return {
      stop: async () => {
        stopped = true;
        clearTimeout(again);
        await page?.stop();
        await socket.stop();
        store.close();
      },
    };
  }

  process.stdout.write(`giggabit-agent-mail-service ready; grants=${providers.length}\n`);

  const cleanupTimer = setInterval(() => void quarantine.cleanupExpired().catch(() => undefined), 60 * 60 * 1_000);
  cleanupTimer.unref();
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  clearInterval(cleanupTimer);
  await operator?.stop();
  await server.stop();
  await identityServer.stop();
  circuitStore.close();
  audit.close();
  closedVault.close();
  vault.close();
  releaseState();
}

void main().catch((error: unknown) => {
  if (error instanceof StateInUseError) process.stderr.write(`${error.message}\n`);
  process.stderr.write("giggabit-agent-mail-service failed to start safely.\n");
  process.exitCode = 1;
});
