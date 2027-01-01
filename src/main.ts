import { readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { dotKey, Failure, Gateway, guid } from "./gateway.js";
import { catalog, permissions } from "./tools.js";
import { server } from "./server.js";
import { http } from "./http.js";
import { Journal } from "./journal.js";

const env = process.env;
function required(name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Failure("MISSING_" + name);
  return value;
}

async function start() {
  const profile = z.enum(["standard", "review"]).parse(env.PLANORA_PROFILE ?? "standard");
  const transport = z.enum(["stdio", "http"]).parse(env.PLANORA_TRANSPORT ?? "stdio");
  const allowed = z
    .array(z.enum(permissions))
    .parse((env.PLANORA_PERMISSIONS ?? "read").split(",").map((s) => s.trim()));
  if (!allowed.includes("read")) throw new Failure("READ_REQUIRED");
  if (allowed.some((p) => p !== "read") && !env.PLANORA_ACCOUNT_ID)
    throw new Failure("MISSING_PLANORA_ACCOUNT_ID");
  const dir = env.PLANORA_STATE_DIR ?? join(homedir(), ".planora-mcp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const gateway = new Gateway({
    gateway: required("PLANORA_GATEWAY"),
    token: () =>
      env.PLANORA_TOKEN_FILE
        ? readFileSync(env.PLANORA_TOKEN_FILE, "utf8")
        : required("PLANORA_ACCESS_TOKEN"),
    account: guid.optional().parse(env.PLANORA_ACCOUNT_ID),
    signer: allowed.includes("comment")
      ? dotKey(readFileSync(required("PLANORA_DOT_PRIVATE_KEY_FILE"), "utf8"))
      : undefined,
    timeZone: env.PLANORA_TIME_ZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const journal = new Journal(join(dir, "receipts.sqlite"));
  const tools = catalog(journal);
  if (transport === "stdio") {
    const mcp = server(gateway, tools, allowed, false, profile);
    mcp.onclose = () => journal.close();
    await mcp.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 1_008_192 }));
  } else {
    const service = http(gateway, tools, allowed, {
      profile,
      resource: required("MCP_RESOURCE"),
      issuer: required("MCP_ISSUER"),
      subject: required("MCP_SUBJECT"),
      jwks: required("MCP_JWKS_URL"),
      origins: (env.MCP_ALLOWED_ORIGINS ?? "").split(",").filter(Boolean),
    });
    service.on("error", () => {
      console.error("HTTP_LISTEN_FAILED");
      process.exit(1);
    });
    service.listen(
      z.coerce
        .number()
        .int()
        .min(1)
        .max(65535)
        .parse(env.PORT ?? 8787),
      "127.0.0.1",
    );
  }
}

start().catch((e) => {
  console.error(e instanceof Failure ? e.code : "INVALID_CONFIGURATION_OR_STARTUP_FAILURE");
  process.exit(1);
});
