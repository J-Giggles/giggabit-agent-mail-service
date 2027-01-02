import { chmod, lstat, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";

const MAX_REGISTRATION_BYTES = 64 * 1024;

export interface LocalIdentityHandler {
  handle(request: Request): Promise<Response>;
}

export interface IdentityUnixServerOptions {
  handler: LocalIdentityHandler;
  socketPath: string;
  /** The directory decides who can reach the socket, so the socket itself is open. */
  protectedByDirectory?: boolean;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += value.length;
    if (total > MAX_REGISTRATION_BYTES) throw new Error("registration request is too large");
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function writeResponse(response: Response, target: ServerResponse): Promise<void> {
  target.statusCode = response.status;
  response.headers.forEach((value, name) => target.setHeader(name, value));
  target.end(Buffer.from(await response.arrayBuffer()));
}

export class IdentityUnixServer {
  readonly #handler: LocalIdentityHandler;
  readonly #mode: number;
  readonly #socketPath: string;
  #server: Server | undefined;
  #bound = false;

  constructor(options: IdentityUnixServerOptions) {
    if (!isAbsolute(options.socketPath)) throw new Error("identity socket path must be absolute");
    this.#handler = options.handler;
    this.#socketPath = options.socketPath;
    this.#mode = options.protectedByDirectory ? 0o666 : 0o600;
  }

  async start(): Promise<void> {
    if (this.#server) throw new Error("identity registration server is already running");
    try {
      const existing = await lstat(this.#socketPath);
      if (!existing.isSocket()) throw new Error("identity socket path is occupied by a non-socket file");
      await rm(this.#socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const server = createServer((request, response) => void this.#route(request, response));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#socketPath, resolve);
    });
    this.#server = server;
    this.#bound = true;
    await chmod(this.#socketPath, this.#mode);
  }

  async stop(): Promise<void> {
    const server = this.#server;
    const bound = this.#bound;
    this.#server = undefined;
    this.#bound = false;
    if (server) {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
    if (bound) {
      await rm(this.#socketPath, { force: true });
    }
  }

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (request.method !== "POST" || request.url !== "/identity") {
        await writeResponse(Response.json({ error: "not_found" }, { status: 404 }), response);
        return;
      }
      const body = await readBody(request);
      const headers: Record<string, string> = {
        "content-type": request.headers["content-type"] ?? "application/octet-stream",
      };
      if (typeof request.headers.authorization === "string") {
        headers.authorization = request.headers.authorization;
      }
      const registration = new Request("http://localhost/identity", {
        method: "POST",
        headers,
        body: new Uint8Array(body),
      });
      await writeResponse(await this.#handler.handle(registration), response);
    } catch {
      await writeResponse(Response.json({ error: "identity_registration_failed" }, { status: 400 }), response);
    }
  }
}
