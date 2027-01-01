import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { decodeObject, maxMessageBytes } from "./boundaries.js";
import { Gateway, endpoint, Failure, guid } from "./gateway.js";
import { server, type Profile } from "./server.js";
import type { Permission, Tool } from "./tools.js";

export type OAuth = {
  resource: string;
  issuer: string;
  subject: string;
  jwks: string;
  origins: string[];
  profile?: Profile;
};

async function readMessage(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(req.headers["content-length"]) > maxMessageBytes) throw new RangeError();
  const parts: Buffer[] = [];
  let size = 0;
  // Preserve the socket so the caller receives an explicit 413 on a chunked body.
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if ((size += part.length) > maxMessageBytes) throw new RangeError();
    parts.push(part);
  }
  return decodeObject(Buffer.concat(parts, size)) as Record<string, unknown>;
}

export function http(
  gateway: Gateway,
  tools: Tool[],
  enabled: Permission[],
  config: OAuth,
  key: JWTVerifyGetKey = createRemoteJWKSet(new URL(endpoint(config.jwks)), { timeoutDuration: 5000 }),
) {
  const resource = new URL(endpoint(config.resource));
  endpoint(config.issuer);
  if (
    !guid.safeParse(gateway.settings.account).success ||
    resource.pathname !== "/mcp" ||
    resource.href !== config.resource ||
    !config.subject.trim() ||
    !enabled.includes("read")
  )
    throw new Failure("OAUTH_ACCOUNT_MAPPING_REQUIRED");
  const origins = new Set(
    config.origins.map((value) => {
      const url = new URL(endpoint(value));
      if (url.origin !== value) throw new Failure("INVALID_ALLOWED_ORIGIN");
      return url.origin;
    }),
  );
  const metadata = resource.origin + "/.well-known/oauth-protected-resource/mcp";
  const permissions = [...new Set(enabled)].filter((p) => p !== "comment" || gateway.settings.signer);
  const scopes = permissions.map((p) => "planora." + p);
  const discovery = JSON.stringify({
    resource: resource.href,
    authorization_servers: [config.issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
  });

  function challenge(res: ServerResponse, missing?: Permission) {
    // The initial challenge advertises only the operator-enabled catalog.
    // Once authenticated, step-up requests name just the missing tool's scopes.
    const required =
      missing === undefined
        ? scopes
        : missing === "read"
          ? ["planora.read"]
          : ["planora.read", "planora." + missing];
    const header = ['Bearer resource_metadata="' + metadata + '"', 'scope="' + required.join(" ") + '"'];
    if (missing) header.push('error="insufficient_scope"');
    res.writeHead(missing ? 403 : 401, { "WWW-Authenticate": header.join(", ") }).end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const auth = req.headers.authorization;
    if (req.headersDistinct.authorization?.length !== 1 || !auth || auth.length > 8192) return challenge(res);
    let allowed: Permission[];
    try {
      const match = /^Bearer ([^\s]+)$/i.exec(auth);
      if (!match) return challenge(res);
      const { payload } = await jwtVerify(match[1]!, key, {
        algorithms: ["RS256", "ES256"],
        issuer: config.issuer,
        audience: resource.href,
        subject: config.subject,
        requiredClaims: ["exp", "sub", "scope"],
      });
      // One deployment serves one owner and a dedicated MCP audience.
      if (typeof payload.scope !== "string" || (Array.isArray(payload.aud) && payload.aud.length !== 1))
        return challenge(res);
      const granted = new Set(payload.scope.split(" "));
      allowed = permissions.filter((p) => granted.has("planora." + p));
    } catch {
      return challenge(res);
    }
    if (!allowed.includes("read")) return challenge(res, "read");
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    if (
      req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity")
    ) {
      res.writeHead(415).end();
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = await readMessage(req);
    } catch (e) {
      // Drain without buffering so a rejected upload receives the status
      // before a TCP reset. The server request timeout still applies.
      req.resume();
      res.writeHead(e instanceof RangeError ? 413 : 400).end();
      return;
    }
    if (message.method === "tools/call") {
      const name = (message.params as { name?: unknown } | undefined)?.name;
      const tool = tools.find((t) => t.name === name);
      if (tool && permissions.includes(tool.permission) && !allowed.includes(tool.permission))
        return challenge(res, tool.permission);
    }
    if (res.destroyed) return;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const mcp = server(gateway, tools, allowed, true, config.profile);
    res.once("close", () => {
      void mcp.close().catch(() => {});
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, message);
  }

  let pending = 0;
  const service = createServer(
    { headersTimeout: 10000, requestTimeout: 20000, keepAliveTimeout: 5000 },
    (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const headers = req.headersDistinct;
      if (
        headers.host?.length !== 1 ||
        req.headers.host !== resource.host ||
        (headers.origin && (headers.origin.length !== 1 || !origins.has(headers.origin[0]!)))
      ) {
        res.writeHead(403).end();
        return;
      }
      if (
        req.method === "GET" &&
        ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"].includes(
          req.url!,
        )
      ) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(discovery);
        return;
      }
      if (req.url !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      if (pending >= 16) {
        res.writeHead(429, { "Retry-After": "1" }).end();
        return;
      }
      pending++;
      void handle(req, res)
        .catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        })
        .finally(() => {
          pending--;
        });
    },
  );
  service.maxConnections = 64;
  service.maxRequestsPerSocket = 256;
  return service;
}
