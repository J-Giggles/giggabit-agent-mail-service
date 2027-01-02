import { AttachmentExportRefusal, type AttachmentExportRefusalReason } from "./attachment-export.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import type { HostMailGateway } from "./gateway.js";
import type { AgentIdentityAuthority, AgentPrincipal } from "./identity.js";
import { UnreadableMessageError, type UnreadableReason } from "./message-parser.js";
import { ReadableRefusal } from "./provider.js";
import { BUSY_FOR_AGENTS, FULL_FOR_AGENTS, QuarantineRefusal, RUN_FULL_FOR_AGENTS, SHARED_FULL_FOR_AGENTS } from "./quarantine.js";
import { packageVersion } from "./package-version.js";

export interface TailnetIdentityVerifier {
  identify(peerIp: string): Promise<{ nodeId: string }>;
}

export interface GatewayMcpHandlerOptions {
  authority: AgentIdentityAuthority;
  gateway: HostMailGateway;
  tailnet: TailnetIdentityVerifier;
}

const commonInputSchema = {
  action: z.string(),
  grant_id: z.string().min(1),
  folder: z.string().optional(),
  message_ref: z.string().optional(),
  attachment_ref: z.string().optional(),
  claim_id: z.string().optional(),
  destination: z.string().optional(),
  query: z.string().optional(),
  limit: z.number().int().positive().max(100).optional(),
  idempotency_key: z.string().optional(),
  to: z.array(z.string()).optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string().optional(),
  body: z.string().optional(),
  add_flags: z.array(z.string()).optional(),
  remove_flags: z.array(z.string()).optional(),
  attempt_id: z.string().optional(),
  request_time: z.string().optional(),
  recipient_alias: z.string().optional(),
  expected_sender: z.string().optional(),
  expected_hostname: z.string().optional(),
  public_key: z.string().optional(),
};

/** These follow from the file alone, so trying again cannot help. `too_large` depends on the operator's limit instead. */
const NEVER_EXPORTED: ReadonlySet<AttachmentExportRefusalReason> = new Set(["invalid_content", "type_mismatch", "type_not_allowed"]);

const UNREADABLE: Record<UnreadableReason, string> = {
  busy: "The gateway is reading too many messages now. Try again in a minute.",
  time_limit: "This message took too long to read.",
  too_large: "This message is larger than the gateway reads.",
  unavailable: "The mail server did not return this message.",
  unparseable: "This message is malformed and cannot be read.",
};

/** Most failures say the same, because their reason belongs to the operator. A few say what the agent can do. */
export function messageForAgents(error: unknown): string {
  if (error instanceof ReadableRefusal) return error.message;
  if (error instanceof UnreadableMessageError) return `${UNREADABLE[error.reason]} (${error.reason})`;
  if (error instanceof QuarantineRefusal) {
    if (error.reason === "busy") return BUSY_FOR_AGENTS;
    if (error.scope === "run") return RUN_FULL_FOR_AGENTS;
    if (error.scope === "shared_empty") return SHARED_FULL_FOR_AGENTS;
    return FULL_FOR_AGENTS;
  }
  if (error instanceof AttachmentExportRefusal) {
    if (error.reason === "busy") return BUSY_FOR_AGENTS;
    if (NEVER_EXPORTED.has(error.reason)) return "This file cannot be exported, and trying again does not help. A person can open it in a mail client.";
  }
  return "Mail gateway operation failed.";
}

function unauthorized(): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null },
    { status: 401, headers: { "www-authenticate": "Agent" } },
  );
}

function registerGatewayTools(server: McpServer, gateway: HostMailGateway, principal: AgentPrincipal, hasEnded: () => boolean): void {
  const emailManager = gateway.isEmailManagerPrincipal(principal);
  const register = (
    name: "accounts" | "attachments" | "folders" | "magic_link" | "messages" | "send",
    description: string,
  ) => {
    const inputSchema = name === "accounts"
      ? { action: z.enum(["list"]) }
      : name === "folders"
        ? emailManager
          ? { action: z.enum(["list", "create", "update"]), grant_id: commonInputSchema.grant_id, folder: commonInputSchema.folder, destination: commonInputSchema.destination }
          : { action: z.enum(["list", "create"]), grant_id: commonInputSchema.grant_id, folder: commonInputSchema.folder }
        : commonInputSchema;
    server.registerTool(
      name,
      {
        description,
        inputSchema,
        annotations: {
          readOnlyHint: name === "accounts",
          destructiveHint: name === "magic_link" || name === "messages" || name === "send",
          idempotentHint: name !== "magic_link" && name !== "send",
          openWorldHint: name === "send",
        },
      },
      async (input: Record<string, unknown>) => {
        try {
          const { content_base64: blob, ...result } = await gateway.callTool(principal, name, input, hasEnded);
          const text = { type: "text" as const, text: JSON.stringify(result) };
          if (typeof blob !== "string") return { content: [text], structuredContent: result };
          // Exported bytes appear once, as a binary resource, so the response does not repeat them.
          const { attachment_ref: ref, content_type: mimeType } = result.attachment as Record<string, string>;
          return {
            content: [
              text,
              { type: "resource" as const, resource: { uri: `attachment-export:${ref}`, mimeType: mimeType!, blob } },
            ],
            structuredContent: result,
          };
        } catch (error) {
          return {
            content: [{
              type: "text" as const,
              text: messageForAgents(error),
            }],
            isError: true,
          };
        }
      },
    );
  };

  if (emailManager) {
    register("accounts", "List connected mailbox grants and safe routing metadata available to the Email Manager.");
  }
  register(
    "folders",
    emailManager
      ? "List, create, or rename ordinary folders for a connected mailbox grant. Use / for nested paths."
      : "List or create folders for an explicitly connected mailbox grant. Use / for nested paths. Creating folders works only for Google and Microsoft OAuth mailboxes, not mailboxes connected with a password.",
  );
  register(
    "messages",
    emailManager
      ? "Search, read, update flags, move, recoverably trash, or permanently delete a single exact message by folder and message_ref."
      : "Search, read, move, and recoverably trash mailbox messages.",
  );
  if (!emailManager && gateway.magicLinkEnabled) {
    register(
      "magic_link",
      "Claim, release, and consume an expected magic-link message, for a sender and site that the operator allows, without exposing its bearer URL as plaintext.",
    );
  }
  if (!emailManager) {
    register(
      "attachments",
      `Quarantine and scan an attachment, then inspect eligible text only inside the networkless read-only sandbox. Discard it when you no longer need it, because a run has limited room.${
        gateway.attachmentExportEnabled
          ? " After download, export returns a rescanned PNG, JPEG, or CSV for grants the operator allows."
          : ""
      }`,
    );
  }
  register(
    "send",
    emailManager
      ? "Create or update drafts, send new messages, and reply with circuit-breaker protection. An uncertain outcome means the message may have been sent: do not send it again without checking. Each recipient entry must be exactly one address, and a reply must name its recipient in `to`: read the message for its sender and any warning about it."
      : "Create drafts, send new messages, and reply with circuit-breaker protection. An uncertain outcome means the message may have been sent: do not send it again without checking. Each recipient entry must be exactly one address, and a reply must name its recipient in `to`: read the message for its sender and any warning about it.",
  );
}

export class GatewayMcpHandler {
  readonly #authority: AgentIdentityAuthority;
  readonly #gateway: HostMailGateway;
  readonly #tailnet: TailnetIdentityVerifier;

  constructor(options: GatewayMcpHandlerOptions) {
    this.#authority = options.authority;
    this.#gateway = options.gateway;
    this.#tailnet = options.tailnet;
  }

  async handle(request: Request, peerIp: string): Promise<Response> {
    const authorization = request.headers.get("authorization");
    const proof = request.headers.get("x-agent-proof");
    const timestamp = request.headers.get("x-agent-timestamp");
    const nonce = request.headers.get("x-agent-nonce");
    if (!authorization?.startsWith("Agent ") || !proof || !timestamp || !nonce) {
      return unauthorized();
    }

    const body = request.method === "POST" ? Buffer.from(await request.clone().arrayBuffer()) : Buffer.alloc(0);
    let principal: AgentPrincipal;
    try {
      const tailnet = await this.#tailnet.identify(peerIp);
      principal = this.#authority.authorize({
        token: authorization.slice("Agent ".length),
        proof,
        tailnetNodeId: tailnet.nodeId,
        request: {
          method: request.method,
          path: new URL(request.url).pathname,
          body,
          timestamp,
          nonce,
        },
      });
    } catch {
      return unauthorized();
    }

    const server = new McpServer({ name: "giggabit-agent-mail-service", version: packageVersion });
    registerGatewayTools(server, this.#gateway, principal, () => this.#authority.hasEnded(principal));
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      await transport.close();
      await server.close();
    }
  }
}
