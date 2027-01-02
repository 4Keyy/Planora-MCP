import { PassThrough } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { promptLogin, diagnostic } from "../dist/sign-in.js";
import { Failure } from "../dist/gateway.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalSession } from "../dist/local-profile.js";

const login = { email: "test+windows@example.invalid", password: randomUUID() + " !" };
function failedSession(t, status, reply) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const step = new URL(url).pathname.split("/").pop();
    calls.push(step);
    if (step === "csrf-token") return Response.json({ token: "test==" });
    assert.equal(step, "login");
    assert.equal(JSON.parse(options.body).password, login.password);
    return Response.json(reply, { status });
  });
  return { calls, session: new PersonalSession(join(tmpdir(), randomUUID())) };
}

test("login catches bad fields before sending any sign-in requests", async (t) => {
  const { session, calls } = failedSession(t, 400, {});
  for (const [invalid, code] of [
    [{ email: "not a mailbox" }, "INVALID_EMAIL"],
    [{ email: "name@host" }, "INVALID_EMAIL"],
    [{ password: "   " }, "PASSWORD_REQUIRED"],
    [{ twoFactorCode: "12345" }, "INVALID_TWO_FACTOR_FORMAT"],
  ])
    await assert.rejects(session.link({ ...login, ...invalid }), { code });
  assert.deepEqual(calls, []);
});

for (const [status, reply, expected] of [
  [400, { error: { message: "Validation failure. Email: Invalid email format" } }, "INVALID_EMAIL"],
  [400, { errors: { TwoFactorCode: ["invalid"] } }, "INVALID_TWO_FACTOR_FORMAT"],
  [400, {}, "SIGN_IN_INPUT_INVALID"],
  [401, { error: { message: "Unauthorized access" } }, "SIGN_IN_REJECTED"],
  [401, { code: "TWO_FACTOR_REQUIRED" }, "TWO_FACTOR_REQUIRED"],
  [401, { code: "LOGIN_SESSION_CHANGED" }, "LOGIN_SESSION_CHANGED"],
  [403, {}, "SIGN_IN_FORBIDDEN"],
  [429, {}, "RATE_LIMITED"],
  [503, {}, "GATEWAY_UNAVAILABLE"],
]) {
  test(
    "login handles HTTP " + status + " as " + expected + " without retrying or printing service text",
    async (t) => {
      const { session, calls } = failedSession(t, status, { ...reply, sensitive: login.password });
      await assert.rejects(session.link(login), (e) => {
        assert.equal(e.code, expected);
        assert.equal(e.details.status, status);
        assert.ok(!JSON.stringify(e).includes(login.password));
        return true;
      });
      assert.deepEqual(calls, ["csrf-token", "login"]);
    },
  );
}

function terminal() {
  const input = new PassThrough();
  const output = new PassThrough();
  let log = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => (log += chunk));
  const credentials = promptLogin(input, output);
  const send = async (value) => {
    input.write(value);
    await tick();
  };
  return { input, log: () => log, send, credentials };
}
test("interactive sign-in corrects a mistyped address locally and preserves spaces, Unicode and punctuation", async () => {
  const terminalState = terminal();
  const { send, log, credentials, input } = terminalState;
  await send("wrong-address\r");
  assert.match(log(), /INVALID_EMAIL/);
  assert.doesNotMatch(log(), /Пароль/);
  await send("  " + login.email + "  \r");
  assert.match(log(), /te\*\*\*ws@example.invalid/);
  assert.match(log(), /Пароль/);
  const password = "  Ввод !@#$%&()\"'~\\| " + randomUUID() + "  ";
  await send(password + "x\u007f\r");
  await send("12345\r");
  assert.match(log(), /INVALID_TWO_FACTOR_FORMAT/);
  await send(" 123456\r");
  assert.deepEqual(await credentials, { email: login.email, password, twoFactorCode: "123456" });
  assert.ok(log().includes("***"));
  for (const secret of [login.email, password.trim(), "12345", "wrong-address", "Ввод"])
    assert.ok(!log().includes(secret));
  assert.equal(input.listenerCount("keypress"), 0);
});
test("Enter without a code leaves 2FA optional and Ctrl+C cancels the next form", async () => {
  const a = terminal();
  await a.send(login.email + "\r");
  await a.send(login.password + "\r");
  await a.send("\r");
  assert.equal((await a.credentials).twoFactorCode, undefined);
  const b = terminal();
  const interrupted = assert.rejects(b.credentials, { code: "CANCELLED" });
  await b.send("\u0003");
  await interrupted;
});
test("login diagnostics do not disclose nested API text", () => {
  const raw = randomUUID();
  const msg = diagnostic(new Failure("SIGN_IN_REJECTED", { status: 401, body: raw }));
  assert.match(msg, /HTTP 401/);
  assert.ok(!msg.includes(raw));
  assert.ok(!diagnostic(new Error(raw)).includes(raw));
});
