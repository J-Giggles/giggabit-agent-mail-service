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
import { GatewayHttpServer } from "./http-server.js";
import { AgentIdentityAuthority } from "./identity.js";
import { AgentIdentityRegistrationHandler, EmailManagerIdentityRegistrationHandler } from "./identity-registration.js";
import { IdentityUnixServer } from "./identity-unix-server.js";
import { ImapSmtpProvider } from "./imap-smtp-provider.js";
import { GatewayMcpHandler } from "./mcp-handler.js";
import { VaultMailboxConnectionSource } from "./oauth-connection-source.js";
import { readOutboundLimits } from "./outbound-limits.js";
import { pageFiles } from "./operator-cli.js";
import { countUnknownExportGrants, readOperatorConfig, readTrustedSecretFile } from "./operator-config.js";
import { OperatorDesk, OperatorPageServer, OperatorSocketServer } from "./operator-server.js";
import { AttachmentQuarantine } from "./quarantine.js";
import { AgentRunEndHandler } from "./run-end-handler.js";
import { createServiceGateway } from "./service-gateway.js";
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
  const closedConnections = new VaultMailboxConnectionSource({ vault: closedVault, other: vault });
  const operatorConfig = await readOperatorConfig(commandOption(process.argv, "--operator-config"));
  const providerOf = (grant: MailboxGrantSummary, sourceVault: CredentialVault = vault, sourceConnections: VaultMailboxConnectionSource = connections) => {
    const outboundLimits = readOutboundLimits(sourceVault, grant.grantId);
    return new ImapSmtpProvider({
      grant: {
        grantId: grant.grantId,
        label: grant.label,
        provider: grant.provider,
        ...(outboundLimits ? { outboundLimits } : {}),
      },
      connections: sourceConnections,
    });
  };
  const findConnectedProvider = (grantId: string) => {
    const openGrant = vault.list().find((item) => item.grantId === grantId);
    if (openGrant) return providerOf(openGrant, vault, connections);
    const closedGrant = closedVault.list().find((item) => item.grantId === grantId);
    if (closedGrant) return providerOf(closedGrant, closedVault, closedConnections);
    return undefined;
  };
  const providers = vault.list().map((grant) => providerOf(grant, vault, connections));
  const connectedProviders = [
    ...providers,
    ...closedVault.list().map((grant) => providerOf(grant, closedVault, closedConnections)),
  ];
  const gateway = createServiceGateway({
    providers,
    connectedProviders,
    audit,
    circuitBreaker,
    quarantine,
    scanner,
    attachmentInspector: new BwrapAttachmentInspector(),
    operatorConfig,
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
  let emailManagerIdentityServer: IdentityUnixServer | undefined;
  const emailManagerSocket = commandOption(process.argv, "--email-manager-socket");
  const emailManagerSecretFile = commandOption(process.argv, "--email-manager-enrollment-secret-file");
  const emailManagerEnabled = Boolean(operatorConfig.emailManagerPolicy?.enabled);
  if (emailManagerEnabled && (!emailManagerSocket || !emailManagerSecretFile)) {
    await identityServer.stop();
    throw new Error("email-manager.json enables Email Manager, which requires both --email-manager-socket and --email-manager-enrollment-secret-file");
  }
  if (!emailManagerEnabled && (emailManagerSocket || emailManagerSecretFile)) {
    await identityServer.stop();
    throw new Error("--email-manager-socket and --email-manager-enrollment-secret-file require email-manager.json with enabled: true");
  }
  if (emailManagerEnabled && operatorConfig.emailManagerPolicy && emailManagerSocket && emailManagerSecretFile) {
    let enrollmentSecret: string;
    try {
      enrollmentSecret = await readTrustedSecretFile(emailManagerSecretFile, { minLength: 32 });
    } catch (error) {
      await identityServer.stop();
      throw error;
    }
    emailManagerIdentityServer = new IdentityUnixServer({
      socketPath: emailManagerSocket,
      handler: new EmailManagerIdentityRegistrationHandler({
        authority,
        nodeIdentity: tailnet,
        policy: operatorConfig.emailManagerPolicy,
        enrollmentSecret,
        audit: (event) => audit.record(event),
      }),
      // Never inherit generic --enrollment-by-directory (0o666); keep the Email Manager socket isolated at 0o600.
      protectedByDirectory: false,
    });
    await emailManagerIdentityServer.start();
  }
  const server = new GatewayHttpServer({
    host,
    port,
    handler: new GatewayMcpHandler({ authority, gateway, tailnet }),
    runEndHandler: new AgentRunEndHandler({ authority, tailnet, quarantine }),
  });
  try {
    await server.start();
  } catch (error) {
    await emailManagerIdentityServer?.stop();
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
      closed: { vault: closedVault, connections: closedConnections },
      emailManagerEnabled: Boolean(operatorConfig.emailManagerPolicy?.enabled),
      ...(operatorConfig.oauthProviders ? { oauthProviders: operatorConfig.oauthProviders } : {}),
      audit: (event) => audit.record(event),
      onAgents: (grantId, allowed) => {
        const grant = allowed ? vault.list().find((item) => item.grantId === grantId) : undefined;
        if (grant) gateway.open(providerOf(grant, vault, connections));
        else gateway.close(grantId);
      },
      onConnected: (grantId) => {
        const provider = findConnectedProvider(grantId);
        if (provider) gateway.connect(provider);
      },
      onAccountChanged: (grantId) => {
        const provider = findConnectedProvider(grantId);
        if (provider) gateway.connect(provider);
      },
      onRemove: (grantId) => {
        gateway.disconnect(grantId);
      },
    });
    gateway.setConnectedAccountsSource(() =>
      manager.list().accounts.map((account) => ({
        grant_id: account.id,
        label: account.label,
        address: account.address,
        provider: account.provider,
        display_name: account.display_name,
        send_as: account.send_as,
        labels: account.labels,
        state: account.state,
        last_sync_at: account.last_sync_at,
      })),
    );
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
  await emailManagerIdentityServer?.stop();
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
