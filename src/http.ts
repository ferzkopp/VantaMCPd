import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { expandHome } from "./config.js";
import { isAllowedOrigin } from "./http-security.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 16;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface HttpSettings {
  host: "127.0.0.1" | "::1";
  port: number;
  tokenDigest: Buffer;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function loadHttpSettings(env: NodeJS.ProcessEnv = process.env): HttpSettings | undefined {
  if (env.VANTA_HTTP === undefined) return undefined;
  const match = /^(127\.0\.0\.1|localhost|\[::1\]|::1):(\d+)$/.exec(env.VANTA_HTTP);
  const port = Number(match?.[2]);
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("VANTA_HTTP must be a loopback host:port (127.0.0.1, localhost or [::1], port 1-65535).");
  }
  if (!env.VANTA_HTTP_TOKEN_FILE) throw new Error("VANTA_HTTP_TOKEN_FILE is required in HTTP mode.");
  let descriptor: number | undefined;
  let token: string;
  try {
    descriptor = openSync(expandHome(env.VANTA_HTTP_TOKEN_FILE), constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error("Token must be a regular file with mode 0600 or stricter (no group/other access).");
    }
    token = readFileSync(descriptor, "utf8").trim();
  } catch {
    throw new Error("Cannot read VANTA_HTTP_TOKEN_FILE: use a readable regular file with mode 0600 or stricter.");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  if (!token) throw new Error("VANTA_HTTP_TOKEN_FILE must not be empty.");
  return { host: match[1]!.includes("::1") ? "::1" : "127.0.0.1", port, tokenDigest: digest(token) };
}

class RequestError extends Error {
  constructor(readonly status: number, message: string, readonly code = -32600) { super(message); }
}

function rejectRequest(res: ServerResponse, status: number, message: string, code = -32600): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) {
    req.resume();
    return Promise.reject(new RequestError(413, "Request body exceeds 4 MiB."));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let finished = false;
    req.on("data", (chunk: Buffer) => {
      if (finished) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        finished = true;
        chunks.length = 0;
        reject(new RequestError(413, "Request body exceeds 4 MiB."));
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (finished) return;
      finished = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new RequestError(400, "Invalid JSON.", -32700)); }
    });
    req.on("error", () => reject(new RequestError(400, "Request body interrupted.")));
    req.on("aborted", () => reject(new RequestError(400, "Request body interrupted.")));
  });
}

interface Session {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActive: number;
}

export async function startHttpServer(
  settings: HttpSettings,
  createMcpServer: () => McpServer,
  trustedOrigins: readonly string[] = [],
  idleTimeoutMs = IDLE_TIMEOUT_MS,
) {
  const sessions = new Map<string, Session>();
  const pending = new Set<Session>();
  let closing = false;
  const server = createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    void handle(req, res).catch((error: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) { res.end(); return; }
      if (error instanceof RequestError) rejectRequest(res, error.status, error.message, error.code);
      else {
        process.stderr.write("MCP HTTP request failed.\n");
        rejectRequest(res, 500, "Internal server error.", -32603);
      }
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : settings.port;
    if (![ `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}` ].includes(req.headers.host ?? "")) {
      throw new RequestError(403, "Forbidden host.");
    }
    if (!isAllowedOrigin(req.headers.origin, trustedOrigins)) throw new RequestError(403, "Forbidden origin.");
    const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "");
    const authenticated = timingSafeEqual(digest(bearer?.[1] ?? ""), settings.tokenDigest);
    if (!bearer || !authenticated) {
      res.setHeader("www-authenticate", 'Bearer realm="vanta"');
      throw new RequestError(401, "Bearer token required.");
    }
    if (req.url?.split("?")[0] !== "/mcp") throw new RequestError(404, "Not found.");
    if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) {
      res.setHeader("allow", "POST, GET, DELETE");
      throw new RequestError(405, "Method not allowed.");
    }
    const body = req.method === "POST" ? await readBody(req) : undefined;
    if (closing) throw new RequestError(503, "Server shutting down.");
    const sessionId = req.headers["mcp-session-id"];
    if (sessionId !== undefined) {
      const session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (!session) throw new RequestError(404, "Unknown session.");
      session.lastActive = Date.now();
      await session.transport.handleRequest(req, res, body);
      return;
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) throw new RequestError(400, "Initialize a session first.");
    if (sessions.size + pending.size >= MAX_SESSIONS) throw new RequestError(503, "Session limit reached.", -32000);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => { pending.delete(session); sessions.set(id, session); },
    });
    const session: Session = { server: createMcpServer(), transport, lastActive: Date.now() };
    transport.onclose = () => {
      pending.delete(session);
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    pending.add(session);
    try {
      await session.server.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      if (!transport.sessionId) {
        pending.delete(session);
        await session.server.close();
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, settings.host, resolve);
  });
  server.on("error", () => process.stderr.write("MCP HTTP listener error.\n"));
  const idleTimer = setInterval(() => {
    for (const session of sessions.values()) {
      if (Date.now() - session.lastActive > idleTimeoutMs) void session.server.close();
    }
  }, Math.min(60_000, idleTimeoutMs));
  idleTimer.unref();
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : settings.port;
  let shutdown: Promise<void> | undefined;
  return {
    server,
    url: `http://${settings.host === "::1" ? "[::1]" : settings.host}:${port}/mcp`,
    close(): Promise<void> {
      shutdown ??= (async () => {
        closing = true;
        clearInterval(idleTimer);
        const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
        await Promise.allSettled([...new Set([...sessions.values(), ...pending])].map((session) => session.server.close()));
        server.closeAllConnections();
        await stopped;
      })();
      return shutdown;
    },
  };
}