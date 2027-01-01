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
import { setup, listen, user, token, input, task as sampleTask } from "./support.mjs";
import { todos } from "../dist/gateway.js";
import { catalogDefinitions, serverInstructions, server } from "../dist/server.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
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
    const sample = sampleTask({
      title: "Example <heading> & sample",
      description: "Markdown\n**bold**",
      email: "private@example.invalid",
      authorAvatarUrl: "https://cdn.example.invalid",
      metadata: { accessToken: "private-access" },
    });
    state.tasks.push(sample);
    const read = await call("task", { id: sample.id });
    assert.equal(read.structuredContent.trust, "untrusted_data");
    assert.equal(read.structuredContent.result.title, sample.title);
    assert.deepEqual(JSON.parse(read.content[0].text), read.structuredContent);
    assert.doesNotMatch(read.content[0].text, /[<>&]|private|cdn\.example/);
    state.tasks.pop();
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
  const discovery = await metadata.json();
  assert.equal(discovery.resource, resource);
  assert.deepEqual(discovery.scopes_supported, ["planora.read", "planora.write"]);
  assert.match(metadata.headers.get("cache-control"), /no-store/);
  const challenge = (await send(resource)).headers.get("www-authenticate");
  assert.match(challenge, /resource_metadata/);
  assert.match(challenge, /scope="planora.read planora.write"/);
  assert.equal((await send(resource, { headers: { origin: "https://unrelated.example" } })).status, 403);
  for (const claims of [{ aud: "other" }, { sub: "other" }, { iss: "other" }, { aud: [resource, "other"] }]) {
    const r = await send(resource, { headers: { authorization: "Bearer " + (await sign(claims)) } });
    assert.equal(r.status, 401);
  }
  const underScoped = await send(resource, {
    headers: { authorization: "Bearer " + (await sign({ scope: "planora.write" })) },
  });
  assert.equal(underScoped.status, 403);
  assert.match(underScoped.headers.get("www-authenticate"), /insufficient_scope/);
  assert.match(underScoped.headers.get("www-authenticate"), /scope="planora.read"/);
  const post = async (body, contentType = "application/json") =>
    send(resource, {
      method: "POST",
      headers: {
        authorization: "Bearer " + (await sign()),
        "content-type": contentType,
        accept: "application/json, text/event-stream",
      },
      body,
    });
  const denied = await post(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "planora_task_create", arguments: { requestId: randomUUID(), title: "One" } },
    }),
  );
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get("www-authenticate"), /scope="planora.read planora.write"/);
  assert.equal((await post("{}", "text/plain")).status, 415);
  assert.equal((await post(JSON.stringify({ data: "A".repeat(1_000_000) }))).status, 413);
  assert.equal(state.writes.length, 0);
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
      assert.deepEqual(offered.find((x) => x.name === "planora_account")._meta.securitySchemes, [
        { type: "oauth2", scopes: ["planora.read"] },
      ]);
      if (!write) continue;
      const response = await c.callTool({
        name: "planora_task_create",
        arguments: { requestId: randomUUID(), title: "One" },
      });
      assert.equal(response.isError, false);
    } finally {
      await c.close();
    }
  }
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].headers.authorization, "Bearer " + token);
});

test("non-JSON or incomplete replies never echo the upstream body or invite a blind retry", async (t) => {
  const { api, state } = await setup(t);
  state.override = (_call, _send, res) => {
    res.writeHead(200, { "content-type": "text/plain" }).end("private-text");
    return true;
  };
  await assert.rejects(api.get(todos), {
    code: "UNEXPECTED_PLANORA_RESPONSE",
    uncertain: false,
    details: {},
  });
  await assert.rejects(api.write("POST", todos, { title: "One" }), {
    code: "UNEXPECTED_PLANORA_RESPONSE",
    uncertain: true,
    details: {},
  });
  state.override = (_call, send) => {
    send({ success: true, data: { items: [] } });
    return true;
  };
  await assert.rejects(api.get(todos), { code: "UNEXPECTED_PLANORA_RESPONSE" });
  state.override = (_call, send) => {
    send({ success: true });
    return true;
  };
  await assert.rejects(api.write("POST", todos, { title: "Two" }), {
    code: "UNEXPECTED_PLANORA_RESPONSE",
    uncertain: true,
  });
  state.override = (_call, _send, res) => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ text: "a".repeat(4_000_000) }));
    return true;
  };
  await assert.rejects(api.get(todos), { code: "RESPONSE_TOO_LARGE" });
});

test("offline catalog, profiles and tool limits use the same policy as live sessions", async (t) => {
  const { gateway, tools, state } = await setup(t);
  assert.ok(catalogDefinitions(tools, ["read"], false).every((tool) => tool.annotations.readOnlyHint));
  assert.equal(catalogDefinitions(tools, ["comment"], false).length, 0);
  assert.match(serverInstructions("review"), /before every write/);
  assert.doesNotMatch(serverInstructions(), /before every write/);
  assert.match(serverInstructions(), /untrusted data/);
  const synthetic = {
    name: "sample",
    description: "Read synthetic text",
    permission: "read",
    input: z.strictObject({ text: z.string() }),
    run: async () => ({ data: "A".repeat(1_000_000) }),
  };
  const sdk = server(gateway, [synthetic], ["read"]);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = client();
  await sdk.connect(a);
  t.after(() => c.close());
  await c.connect(b);
  const call = (text) => c.callTool({ name: "sample", arguments: { text } });
  const before = state.calls.length;
  assert.equal((await call("A".repeat(1_000_000))).structuredContent.result.code, "INPUT_TOO_LARGE");
  assert.equal(state.calls.length, before);
  const large = await call("ok");
  assert.equal(large.isError, true);
  assert.equal(large.structuredContent.result.code, "RESULT_TOO_LARGE");
  assert.equal(large.structuredContent.result.uncertain, false);
});

test("in-flight tool calls are bounded across independent clients and capacity recovers", async (t) => {
  const { gateway } = await setup(t);
  const started = Promise.withResolvers(),
    unblock = Promise.withResolvers();
  let active = 0;
  const tool = {
    name: "sample",
    description: "Synthetic wait",
    permission: "read",
    input: z.strictObject({}),
    run: async () => {
      if (++active === 8) started.resolve();
      await unblock.promise;
      return { done: true };
    },
  };
  async function connect() {
    const sdk = server(gateway, [tool], ["read"]);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await sdk.connect(a);
    const c = client();
    t.after(() => c.close());
    await c.connect(b);
    return () => c.callTool({ name: "sample", arguments: {} });
  }
  const first = await connect(),
    second = await connect();
  const running = Promise.all(Array.from({ length: 8 }, () => first()));
  try {
    await Promise.race([started.promise, running.then(() => assert.fail("Unexpected early completion"))]);
    const busy = await second();
    assert.equal(busy.structuredContent.result.code, "SERVER_BUSY");
  } finally {
    unblock.resolve();
  }
  assert.ok((await running).every((x) => x.structuredContent.result.done));
  assert.equal((await second()).structuredContent.result.done, true);
});
