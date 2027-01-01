import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { setup, listen, user, token, input } from "./support.mjs";
import { http } from "../dist/http.js";

function client() {
  return new Client({ name: "planora-contract-test", version: "1.0.0" });
}

test("stdio client negotiates tools, previews, applies and reads receipts after process restart", async (t) => {
  const { origin, state } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), "planora-test-"));
  const open = async (permissions) => {
    const c = client();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/main.js")],
      stderr: "pipe",
      env: {
        PLANORA_STATE_DIR: dir,
        PLANORA_TIME_ZONE: "Europe/Moscow",
        PLANORA_ACCESS_TOKEN: token,
        PLANORA_GATEWAY: origin,
        PLANORA_ACCOUNT_ID: user,
        PLANORA_PERMISSIONS: permissions,
      },
    });
    await c.connect(transport);
    return c;
  };
  let c = await open("read,write");
  try {
    const { tools } = await c.listTools();
    assert.ok(
      tools.every(
        (tool) => tool.inputSchema.type === "object" && tool.inputSchema.additionalProperties === false,
      ),
    );
    assert.ok(!tools.some((x) => x.name === "planora_dot_comment"));
    const call = (name, args) => c.callTool({ name: "planora_" + name, arguments: args });
    const account = await call("account", {});
    assert.equal(account.structuredContent.result.id, user);
    assert.ok(!JSON.stringify(account).includes("private"));
    const invalid = await call("task_create", { title: "Task", requestId: randomUUID(), userId: user });
    assert.equal(invalid.isError, true);
    const plan = await call("week_preview", input);
    const { previewId } = plan.structuredContent.result;
    const write = await call("week_apply", { input, previewId, confirmed: true });
    assert.equal(write.structuredContent.result.count, 5);
    const { task, subtasks } = (await call("branch", { taskId: state.tasks[0].id })).structuredContent.result;
    assert.equal(subtasks[0].parentTodoId, task.id);
    await c.close();
    c = await open("read");
    assert.ok((await c.listTools()).tools.every((x) => x.annotations.readOnlyHint));
    assert.equal((await call("task_create", { title: "No", requestId: randomUUID() })).isError, true);
    assert.equal((await call("receipt", { key: "week:" + previewId })).structuredContent.result.count, 5);
    assert.equal(state.writes.length, 5);
  } finally {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const resource = "https://mcp.example.org/mcp";
const config = {
  resource,
  issuer: "https://issuer.example.org",
  jwks: "https://issuer.example.org/jwks",
  subject: "one-owner",
  origins: ["https://chatgpt.com"],
};

// The loopback server normally sits behind a TLS reverse proxy preserving the public Host.
function proxy(origin) {
  return async (url, init = {}) =>
    new Promise((resolve, reject) => {
      const headers = Object.fromEntries(new Headers(init.headers));
      const req = request(
        origin + new URL(url).pathname,
        { method: init.method, headers: { host: "mcp.example.org", ...headers } },
        (res) => {
          const parts = [];
          res.on("data", (p) => parts.push(p));
          res.on("end", () =>
            resolve(
              new Response(parts.length ? Buffer.concat(parts) : null, {
                status: res.statusCode,
                headers: res.headers,
              }),
            ),
          );
        },
      );
      req.on("error", reject);
      req.end(init.body);
    });
}

test("Streamable HTTP verifies OAuth issuer, account, audience and scopes, with a separate upstream identity", async (t) => {
  const { gateway, tools, state } = await setup(t);
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const service = http(gateway, tools, ["read", "write"], config, async () => publicKey);
  const send = proxy(await listen(service, t));
  const sign = (overrides = {}) =>
    new SignJWT({
      scope: "planora.read",
      sub: config.subject,
      aud: resource,
      iss: config.issuer,
      ...overrides,
    })
      .setProtectedHeader({ alg: "ES256" })
      .setExpirationTime("2m")
      .sign(privateKey);
  const metadata = await send("https://mcp.example.org/.well-known/oauth-protected-resource/mcp");
  assert.equal((await metadata.json()).resource, resource);
  assert.match((await send(resource)).headers.get("www-authenticate"), /resource_metadata/);
  assert.equal((await send(resource, { headers: { origin: "https://unrelated.example" } })).status, 403);
  for (const claims of [{ aud: "other" }, { sub: "other" }, { iss: "other" }, { scope: "planora.write" }]) {
    const r = await send(resource, { headers: { authorization: "Bearer " + (await sign(claims)) } });
    assert.equal(r.status, 401);
  }
  for (const write of [false, true]) {
    const c = client();
    try {
      const auth = await sign({ scope: write ? "planora.read planora.write" : "planora.read" });
      await c.connect(
        new StreamableHTTPClientTransport(new URL(resource), {
          fetch: send,
          requestInit: { headers: { Authorization: "Bearer " + auth } },
        }),
      );
      const { tools: offered } = await c.listTools();
      assert.equal(
        offered.some((x) => x.name === "planora_task_create"),
        write,
      );
      const response = await c.callTool({
        name: "planora_task_create",
        arguments: { requestId: randomUUID(), title: "One" },
      });
      assert.equal(response.isError, !write);
    } finally {
      await c.close();
    }
  }
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].headers.authorization, "Bearer " + token);
});
