import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setup, user } from "./support.mjs";
import { listenLocal, withLocal } from "../dist/pipe.js";
import { LocalGateway, PersonalSession, provisionKeys, installed } from "../dist/local-profile.js";

const windows = { skip: process.platform !== "win32" };
const form = { email: "fixture@example.invalid", password: randomUUID() };
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "plm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const runId = () => randomUUID().replaceAll("-", "");
const current = () => ({
  account: user,
  access:
    "e30." +
    Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url") +
    ".stub",
  refresh: randomUUID(),
});

test("do not provision from a build tree", () => {
  assert.throws(installed);
});

test("one desktop client discovers new channels and follows the service's current permissions", async (t) => {
  const root = workspace(t);
  const { gateway, tools } = await setup(t);
  const run = runId();
  const cfg = { permissions: ["read"], profile: "review", timeZone: "UTC" };
  const list = (c) => c.listTools().then((x) => x.tools.map((t) => t.name));
  const read = (c) => c.callTool({ name: "planora_account", arguments: {} });
  const stop = await listenLocal(root, run, gateway, tools, cfg);
  try {
    await assert.rejects(withLocal(root, list, runId()), { code: "STALE_LAUNCH" });
    const available = await withLocal(root, list, run);
    assert.ok(available.includes("planora_search"));
    assert.ok(!available.includes("planora_task_create"));
    const [a, b] = await Promise.all([withLocal(root, read), withLocal(root, read)]);
    assert.equal(a.structuredContent.result.id, user);
    assert.equal(b.structuredContent.result.id, user);
    assert.equal(a.structuredContent.trust, "untrusted_data");
  } finally {
    await stop();
  }
  await assert.rejects(withLocal(root, list));
  const next = await listenLocal(root, runId(), gateway, tools, { ...cfg, permissions: ["read", "write"] });
  try {
    const available = await withLocal(root, list);
    assert.ok(available.includes("planora_task_create"));
    assert.ok(!available.includes("planora_task_delete"));
    await assert.rejects(withLocal(root, list, run), { code: "STALE_LAUNCH" });
  } finally {
    await next();
  }
});

test("Windows signing profile persists a matched key pair across installs", windows, async (t) => {
  const root = workspace(t);
  await provisionKeys(root);
  const pub = readFileSync(join(root, "dot-public.pem"), "utf8");
  assert.match(pub, /BEGIN PUBLIC KEY/);
  assert.doesNotMatch(readFileSync(join(root, "dot.dpapi"), "utf8"), /PRIVATE KEY/);
  await provisionKeys(root);
  assert.equal(readFileSync(join(root, "dot-public.pem"), "utf8"), pub);
});

test(
  "Windows session rotates once across simultaneous calls and disconnect invalidates the cache",
  windows,
  async (t) => {
    const root = workspace(t);
    const events = [];
    const old = { ...current(), access: "e30.eyJleHAiOjB9.stub" };
    const fresh = current();
    const request = async (action, _form, record, claim) => {
      events.push(action);
      if (action === "login") return old;
      if (action === "refresh") {
        assert.deepEqual(record, old);
        claim();
        return fresh;
      }
      assert.equal(action, "logout");
      assert.deepEqual(record, fresh);
    };
    const client = new PersonalSession(root, request);
    await assert.rejects(client.current(), { code: "PLANORA_LINK_REQUIRED" });
    await client.link(form);
    assert.ok(!readFileSync(join(root, "account.dpapi"), "utf8").includes(old.refresh));
    await assert.rejects(client.link(form), { code: "ACCOUNT_ALREADY_LINKED" });
    const [a, b] = await Promise.all([client.current(), client.current()]);
    assert.deepEqual(a, fresh);
    assert.deepEqual(a, b);
    const reopened = new PersonalSession(root, request);
    assert.deepEqual(await reopened.current(), fresh);
    await reopened.disconnect();
    await assert.rejects(client.current(), { code: "PLANORA_LINK_REQUIRED" });
    assert.deepEqual(events, ["login", "refresh", "logout"]);
  },
);

test("a lost refresh response never causes an automatic retry", windows, async (t) => {
  const root = workspace(t);
  const old = { ...current(), access: "e30.eyJleHAiOjB9.stub" };
  const client = new PersonalSession(root, async (action, _form, _record, claim) => {
    if (action === "login") return old;
    claim();
    throw new Error("offline");
  });
  await client.link(form);
  await assert.rejects(client.current(), /offline/);
  assert.ok(!existsSync(join(root, "account.dpapi")));
  await assert.rejects(client.current(), { code: "PLANORA_LINK_REQUIRED" });
});

test(
  "dedicated local login, MFA, CSRF, cookie rotation and account binding use the Planora API contract",
  windows,
  async (t) => {
    const root = workspace(t);
    const old = { ...current(), access: "e30.eyJleHAiOjB9.stub" };
    const fresh = current();
    const login = { email: "person@example.invalid", password: randomUUID(), twoFactorCode: "123456" };
    let me = user;
    const paths = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const address = new URL(url);
      assert.equal(address.origin, "http://127.0.0.1:5132");
      assert.equal(options.redirect, "error");
      const path = address.pathname;
      paths.push(path.split("/").pop());
      const headers = new Headers(options.headers);
      if (path === "/auth/api/v1/users/me") {
        assert.equal(headers.get("authorization"), "Bearer " + fresh.access);
        return Response.json({ id: me, firstName: "Test", lastName: "User" });
      }
      const base = "/auth/api/v1/auth/";
      if (path === base + "csrf-token") return Response.json({ token: "a+/=" });
      assert.equal(options.method, "POST");
      assert.equal(headers.get("x-csrf-token"), "a+/=");
      const csrf = "XSRF-TOKEN=a%2B%2F%3D";
      if (path === base + "login") {
        assert.deepEqual(JSON.parse(options.body), { ...login, rememberMe: true });
        assert.equal(headers.get("cookie"), csrf);
        return Response.json(
          { userId: user, accessToken: old.access },
          { headers: { "set-cookie": "refresh_token=" + old.refresh + "; HttpOnly" } },
        );
      }
      if (path === base + "refresh") {
        assert.equal(headers.get("cookie"), csrf + "; refresh_token=" + old.refresh);
        return Response.json(
          { accessToken: fresh.access },
          { headers: { "set-cookie": "refresh_token=" + fresh.refresh + "; HttpOnly" } },
        );
      }
      assert.equal(path, base + "logout");
      assert.equal(headers.get("cookie"), csrf + "; refresh_token=" + fresh.refresh);
      assert.equal(headers.get("authorization"), "Bearer " + fresh.access);
      return Response.json({ success: true });
    });
    const session = new PersonalSession(root);
    await session.link(login);
    const gateway = new LocalGateway(session, { timeZone: "UTC" });
    assert.equal((await gateway.connect()).user.id, user);
    me = randomUUID();
    await assert.rejects(gateway.connect(), { code: "ACCOUNT_MISMATCH" });
    await session.disconnect();
    assert.deepEqual(paths, [
      "csrf-token",
      "login",
      "csrf-token",
      "refresh",
      "me",
      "me",
      "csrf-token",
      "logout",
    ]);
  },
);
