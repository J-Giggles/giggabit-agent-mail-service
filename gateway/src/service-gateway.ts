import type { AttachmentInspector } from "./attachment-inspector.js";
import type { MailCircuitBreaker } from "./circuit-breaker.js";
import { HostMailGateway, type GatewayAuditEvent } from "./gateway.js";
import type { OperatorConfig } from "./operator-config.js";
import type { MailboxProvider } from "./provider.js";
import type { AttachmentContentScanner, AttachmentQuarantine } from "./quarantine.js";

export interface ServiceGatewayAudit {
  record(event: GatewayAuditEvent): void;
  recordAll(events: GatewayAuditEvent[]): void;
}

export interface CreateServiceGatewayOptions {
  providers: MailboxProvider[];
  connectedProviders?: MailboxProvider[];
  audit: ServiceGatewayAudit;
  circuitBreaker: MailCircuitBreaker;
  quarantine: AttachmentQuarantine;
  scanner: AttachmentContentScanner;
  attachmentInspector: AttachmentInspector;
  operatorConfig: OperatorConfig;
}

/** Wires the service's gateway with its scanner and operator policies in one testable place. */
export function createServiceGateway(options: CreateServiceGatewayOptions): HostMailGateway {
  const { attachmentExportPolicy, emailManagerPolicy, magicLinkPolicy } = options.operatorConfig;
  return new HostMailGateway({
    providers: options.providers,
    ...(options.connectedProviders ? { connectedProviders: options.connectedProviders } : {}),
    audit: (event) => options.audit.record(event),
    auditAll: (events) => options.audit.recordAll(events),
    circuitBreaker: options.circuitBreaker,
    quarantine: options.quarantine,
    attachmentInspector: options.attachmentInspector,
    exportScanner: options.scanner,
    ...(attachmentExportPolicy ? { attachmentExportPolicy } : {}),
    ...(emailManagerPolicy ? { emailManagerPolicy } : {}),
    ...(magicLinkPolicy ? { magicLinkPolicy } : {}),
  });
}
