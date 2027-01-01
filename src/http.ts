import { createServer } from "node:http";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Gateway, endpoint, Failure } from "./gateway.js";
import { server } from "./server.js";
import type { Permission, Tool } from "./tools.js";

export type OAuth = { resource: string; issuer: string; subject: string; jwks: string; origins: string[] };

export function http(
  gateway: Gateway,
  tools: Tool[],
  enabled: Permission[],
  config: OAuth,
  key: JWTVerifyGetKey = createRemoteJWKSet(new URL(endpoint(config.jwks))),
) {
  const resource = new URL(endpoint(config.resource));
  endpoint(config.issuer);
  if (!gateway.settings.account || resource.pathname !== "/mcp" || !config.subject)
    throw new Failure("OAUTH_ACCOUNT_MAPPING_REQUIRED");
  const metadata = resource.origin + "/.well-known/oauth-protected-resource/mcp";
  const scopes = enabled.map((p) => "planora." + p);
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (
      req.headers.host !== resource.host ||
      (req.headers.origin && !config.origins.includes(req.headers.origin))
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
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          resource: resource.href,
          authorization_servers: [config.issuer],
          scopes_supported: scopes,
          bearer_methods_supported: ["header"],
        }),
      );
      return;
    }
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    let allowed: Permission[];
    try {
      const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "");
      if (!match) throw new Error();
      const { payload } = await jwtVerify(match[1]!, key, {
        algorithms: ["RS256", "ES256"],
        issuer: config.issuer,
        audience: resource.href,
        subject: config.subject,
        requiredClaims: ["exp", "sub", "scope"],
      });
      if (typeof payload.scope !== "string") throw new Error();
      const granted = payload.scope.split(" ");
      allowed = enabled.filter((s) => granted.includes("planora." + s));
      if (!allowed.includes("read")) throw new Error();
    } catch {
      res
        .writeHead(401, {
          "WWW-Authenticate": 'Bearer resource_metadata="' + metadata + '", scope="' + scopes.join(" ") + '"',
        })
        .end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      res.writeHead(415).end();
      return;
    }
    const parts: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        if ((size += chunk.length) > 1_000_000) {
          res.writeHead(413).end();
          return;
        }
        parts.push(chunk);
      }
      const message = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const mcp = server(gateway, tools, allowed, true);
      res.on("close", () => {
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, message);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
}
