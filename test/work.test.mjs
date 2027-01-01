import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, generateKeyPairSync, verify } from "node:crypto";
import { setup, input, user, task } from "./support.mjs";
import { Gateway, todos, comments } from "../dist/gateway.js";

test("audience writes preserve the old selection and refuse a silent conflict retry", async (t) => {
  const { run, state } = await setup(t);
  const old = randomUUID(),
    next = randomUUID(),
    requestId = randomUUID();
  const body = {
    isPublic: false,
    sharedWithUserIds: [next],
    expectedIsPublic: false,
    expectedSharedWithUserIds: [old],
  };
  const args = { id: randomUUID(), confirmed: true, ...body, requestId };
  assert.throws(() => run("audience", { ...args, confirmed: false }), { name: "ZodError" });
  state.override = (c, send) => (send({}, 409), true);
  await assert.rejects(run("audience", args), { code: "CONFLICT_RELOAD" });
  assert.deepEqual(state.writes[0].body, body);
  assert.equal(state.writes.length, 1);
});

test("focus commands bind to the week, statistics snapshots stay in headers", async (t) => {
  const { run, state } = await setup(t);
  const cmd = {
    action: "plan",
    commandId: randomUUID(),
    expectedRevision: 4,
    expectedWeekStart: "2025-01-06",
    taskIds: [randomUUID()],
  };
  state.override = (c, send) => (send({ revision: 5 }), true);
  assert.throws(() => run("focus_change", { ...cmd, expectedWeekStart: "2025-01-07" }), { name: "ZodError" });
  assert.throws(() => run("focus_change", { ...cmd, action: "deletePlan" }), { name: "ZodError" });
  await run("focus_change", cmd);
  assert.deepEqual(state.writes[0].body, cmd);
  await run("statistics_items", { snapshot: "opaque-1", cursor: "opaque-2", bucket: "closedWindow" });
  const call = state.calls.at(-1);
  assert.equal(call.headers["x-statistics-snapshot"], "opaque-1");
  assert.equal(call.headers["x-statistics-cursor"], "opaque-2");
  assert.equal(call.query.has("snapshot"), false);
});

test("an audience change during an import stops subsequent updates", async (t) => {
  const { run, state } = await setup(t);
  const { previewId } = await run("week_preview", input);
  state.override = (c, send) => {
    if (c.method === "GET" && c.path.startsWith(todos + "/") && state.tasks.length) {
      send({ ...state.tasks[0], isPublic: true });
      return true;
    }
  };
  await assert.rejects(
    run("week_apply", { input, previewId, confirmed: true }),
    (e) => e.code === "BATCH_STOPPED" && e.details.cause === "PARENT_IS_NO_LONGER_PRIVATE",
  );
  assert.equal(state.writes.length, 2);
});

test("weekly review handles Moscow midnight, steps, hidden rows and date-only evidence", async (t) => {
  const { state, run } = await setup(t);
  const root = task({ createdAt: "2025-01-05T21:00:00Z" });
  state.tasks.push(
    root,
    task({ parentTodoId: root.id, updatedAt: "2025-01-12T20:59:59Z" }),
    task({ completedAt: "2025-01-12T21:00:00Z" }),
    task({ actualDate: "2025-01-12T00:00:00Z" }),
    task({ hidden: true, userId: "00000000-0000-0000-0000-000000000000", updatedAt: "2025-01-10T00:00:00Z" }),
  );
  const summary = await run("week_review", { from: input.from });
  assert.equal(summary.total, 3);
  assert.equal(summary.items.find((i) => i.parentId).parentTitle, root.title);
  assert.equal(state.writes.length, 0);
  assert.ok((await run("week_preview", input)).previewId);
});

test("weekly import makes a private root, a category and steps, then closes child before parent", async (t) => {
  const { run, state } = await setup(t);
  const { previewId, steps } = await run("week_preview", input);
  assert.equal(state.writes.length, 0);
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["category", "task", "subtask", "update", "update"],
  );
  const args = { previewId, input, confirmed: true };
  assert.equal((await run("week_apply", args)).count, 5);
  assert.equal((await run("week_apply", args)).replayed, true);
  assert.equal(state.writes.length, 5);
  const [parent, child] = state.tasks;
  assert.equal(child.parentTodoId, parent.id);
  assert.equal(parent.categoryId, state.categories[0].id);
  assert.equal(parent.actualDate, "2025-01-08T00:00:00Z");
  assert.equal(parent.status, "Done");
  assert.equal(child.status, "Done");
  assert.equal(child.actualDate, undefined);
  assert.equal(JSON.stringify(state.writes).includes("issue 42"), false);
  assert.equal(
    state.calls.every((c) => c.headers["x-time-zone"] === "Europe/Moscow"),
    true,
  );
  await assert.rejects(run("week_preview", input), { code: "EXISTING_ID_REQUIRED" });
  const linked = structuredClone(input);
  linked.tasks[0].existingId = parent.id;
  linked.tasks[0].subtasks[0].existingId = child.id;
  assert.equal((await run("week_preview", linked)).steps.length, 0);
});

test("preview detects duplicates beyond page one and rejects shared or changed targets", async (t) => {
  const { run, state } = await setup(t);
  state.tasks = Array.from({ length: 100 }, () => task());
  const existing = task({ title: " SHIP ", isPublic: true });
  state.tasks.push(existing);
  await assert.rejects(run("week_preview", input), { code: "EXISTING_ID_REQUIRED" });
  const data = structuredClone(input);
  data.tasks[0].existingId = existing.id;
  await assert.rejects(run("week_preview", data), { code: "EXISTING_ITEM_MISMATCH_OR_SHARED" });
  existing.isPublic = false;
  const { previewId } = await run("week_preview", data);
  existing.status = "In Progress";
  await assert.rejects(run("week_apply", { input: data, previewId, confirmed: true }), {
    code: "PREVIEW_CHANGED",
  });
  assert.equal(state.writes.length, 0);
});

test("a missing step blocks closing the parent, no silent reopening", async (t) => {
  const { run, state } = await setup(t);
  const existing = task({ title: "Ship" });
  state.tasks.push(existing, task({ parentTodoId: existing.id }));
  const data = structuredClone(input);
  data.tasks[0].existingId = existing.id;
  await assert.rejects(run("week_preview", data), { code: "OPEN_SUBTASK" });
  data.tasks[0].status = "Todo";
  existing.status = "Done";
  await assert.rejects(run("week_preview", data), { code: "WOULD_REOPEN_COMPLETED" });
});

test("rejects ambiguous duplicate titles, unsupported depth and dates outside the window", async (t) => {
  const { run } = await setup(t);
  const data = structuredClone(input);
  data.tasks.push(data.tasks[0]);
  await assert.rejects(run("week_preview", data), { code: "DUPLICATE_IN_INPUT" });
  data.tasks.pop();
  data.tasks[0].day = "2025-01-13";
  await assert.rejects(run("week_preview", data), { code: "INVALID_WORK_DAY" });
  data.tasks[0].subtasks[0].subtasks = [];
  assert.throws(() => run("week_preview", data), { name: "ZodError" });
});

test("partial failure stops the batch and preserves receipts for reconciliation", async (t) => {
  const { run, state } = await setup(t);
  const { previewId } = await run("week_preview", input);
  state.override = (c, send) => c.path.endsWith("/subtasks") && (send({ message: "private" }, 503), true);
  const args = { input, previewId, confirmed: true };
  await assert.rejects(
    run("week_apply", args),
    (e) =>
      e.code === "BATCH_STOPPED" &&
      e.details.committed.length === 2 &&
      e.details.uncertainStep &&
      !JSON.stringify(e).includes("private"),
  );
  await assert.rejects(run("week_apply", args), { code: "IN_FLIGHT_OR_UNKNOWN" });
  assert.equal((await run("receipt", { key: "week:" + previewId + ":1" })).id, state.tasks[0].id);
  assert.equal(state.writes.length, 3);
});

test("the same UUID cannot silently change meaning or initiate two concurrent writes", async (t) => {
  const { state, run } = await setup(t);
  const args = { title: "A", requestId: randomUUID() };
  const [a, b] = await Promise.allSettled([run("task_create", args), run("task_create", args)]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.reason.code, "IN_FLIGHT_OR_UNKNOWN");
  await assert.rejects(run("task_create", { ...args, title: "B" }), {
    code: "KEY_REUSED_WITH_DIFFERENT_INPUT",
  });
  assert.equal((await run("task_create", args)).replayed, true);
  assert.equal(state.writes.length, 1);
});

test("signed Dot reply binds exact Unicode bytes to current account, task and request", async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { run, state } = await setup(t, { signer: privateKey });
  const args = {
    requestId: randomUUID(),
    taskId: randomUUID(),
    confirmed: true,
    format: "markdown-v1",
    content: "    **Проверено**\n",
    replyTo: { type: "subtask", id: randomUUID() },
  };
  assert.throws(() => run("dot_comment", { ...args, authorId: randomUUID() }), { name: "ZodError" });
  await run("dot_comment", args);
  const call = state.writes[0];
  assert.equal(call.path, comments + "/" + args.taskId + "/agents/dot");
  assert.equal(call.body.content, args.content);
  const [id, at, sig] = call.headers["x-planora-dot"].split(".");
  const source = ["planora.dot.v1", user, args.taskId, "-", id, at, call.raw].join("\n");
  assert.equal(
    verify(
      "sha256",
      Buffer.from(source),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig, "base64"),
    ),
    true,
  );
  state.override = (_, send) => (
    send({
      id: randomUUID(),
      todoItemId: randomUUID(),
      authorId: user,
      agent: { id: "planora.dot", verified: true, requestedById: user },
    }),
    true
  );
  await assert.rejects(run("dot_comment", { ...args, requestId: randomUUID() }), {
    code: "DOT_ATTRIBUTION_NOT_CONFIRMED",
  });
  assert.equal(state.writes.length, 2);
});

test("plain route is never used without a signer, even for an authenticated account", async (t) => {
  const { run, state } = await setup(t);
  await assert.rejects(
    run("dot_comment", { requestId: randomUUID(), taskId: randomUUID(), confirmed: true, content: "hello" }),
    { code: "DOT_SIGNER_UNAVAILABLE" },
  );
  assert.equal(state.writes.length, 0);
});

test("category removal is explicit, status isn't replayed, no conflicting ranges", async (t) => {
  const { run, state } = await setup(t);
  const item = task({ status: "In Progress" });
  state.tasks.push(item);
  await run("task_update", { id: item.id, requestId: randomUUID(), changes: { clearCategory: true } });
  assert.deepEqual(state.writes[0].body, { categoryId: "00000000-0000-0000-0000-000000000000" });
  await assert.rejects(
    run("task_create", { requestId: randomUUID(), title: "test", dueDateStart: "2025-01-10" }),
    { code: "INVALID_COMBINATION" },
  );
  assert.equal(state.writes.length, 1);
});

test("scope binding, blocked redirects, and safe error output", async (t) => {
  const { run, state, gateway } = await setup(t);
  await assert.rejects(new Gateway({ ...gateway.settings, account: randomUUID() }).connect(), {
    code: "ACCOUNT_MISMATCH",
  });
  assert.throws(() => new Gateway({ ...gateway.settings, gateway: "http://example.org" }), {
    code: "INVALID_ENDPOINT",
  });
  state.override = (_, send, res) => {
    res.writeHead(307, { Location: "/unrelated" }).end();
    return true;
  };
  await assert.rejects(run("tasks", {}), { code: "TRANSPORT_OR_RESPONSE_ERROR" });
  assert.equal(state.calls.at(-1).path, todos);
  state.override = (_, send, res) => {
    res.setHeader("Retry-After", "10");
    send({ details: "private" }, 429);
    return true;
  };
  await assert.rejects(
    run("tasks", {}),
    (e) =>
      e.code === "RATE_LIMITED" &&
      e.details.retryAfterSeconds === 10 &&
      !JSON.stringify(e).includes("private"),
  );
});
