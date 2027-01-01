import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { setup, input as source, task } from "./support.mjs";
import { todos, comments } from "../dist/gateway.js";
import { Journal } from "../dist/journal.js";
import { applyWeek, week } from "../dist/week.js";
const input = week.parse(source);

test("two clients using one journal cannot import overlapping weeks at once", async (t) => {
  const { run, state, api } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), "planora-serial-"));
  const file = join(dir, "receipts.sqlite");
  const a = new Journal(file),
    b = new Journal(file);
  try {
    const copy = structuredClone(input);
    copy.tasks[0].evidence = "second report";
    const p = await run("week_preview", input),
      q = await run("week_preview", copy);
    const results = await Promise.allSettled([
      applyWeek(api, a, input, p.previewId),
      applyWeek(api, b, copy, q.previewId),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.find((r) => r.status === "rejected").reason.code, "IMPORT_IN_PROGRESS");
    assert.equal(state.tasks.length, 2);
    assert.equal(state.categories.length, 1);
    assert.equal((await applyWeek(api, b, input, p.previewId)).replayed, true);
    assert.equal(b.weekStatus("other-account", p.previewId).status, "unknown_key");
    assert.equal(b.weekStatus(api.scope, p.previewId).status, "applied");
    await assert.rejects(applyWeek(api, b, copy, q.previewId), { code: "EXISTING_ID_REQUIRED" });
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incomplete or inconsistent pages cannot trigger writes", async (t) => {
  const { run, state } = await setup(t);
  state.override = (c, send) =>
    c.path === todos && (send({ items: [], totalCount: 0, pageNumber: 2, pageSize: 100 }), true);
  await assert.rejects(run("week_preview", input), { code: "TASK_LIST_CHANGED" });
  state.override = (c, send) => c.path === todos && (send({ items: [task()], totalCount: 6000 }), true);
  await assert.rejects(run("week_preview", input), { code: "INCOMPLETE_TASK_LIST" });
  assert.equal(state.writes.length, 0);
});

test("search scans every page, ranks direct matches and excludes hidden parents", async (t) => {
  const { run, state } = await setup(t);
  const root = task({ title: "Notes" });
  const hidden = task({ hidden: true });
  state.tasks.push(
    ...Array.from({ length: 100 }, () => task()),
    root,
    hidden,
    task({ title: "Draft", description: "ОТЧЁТ по бюджету", parentTodoId: root.id }),
    task({ title: "Отчёт по бюджету", parentTodoId: root.id }),
    task({ title: "Отчёт по бюджету", parentTodoId: hidden.id }),
    task({ title: "Отчёт по бюджету", userId: randomUUID() }),
  );
  const page = await run("search", { query: "отчет БЮДЖЕТ", limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.items[0].title, "Отчёт по бюджету");
  assert.equal(page.items[0].parentTitle, "Notes");
  assert.equal(page.nextOffset, 1);
  assert.equal(state.calls.filter((c) => c.path === todos).length, 2);
  const second = await run("search", {
    query: "отчет БЮДЖЕТ",
    limit: 1,
    offset: page.nextOffset,
    snapshot: page.snapshot,
  });
  assert.equal(second.items[0].title, "Draft");
  assert.equal(second.items[0].description, undefined);
  state.tasks.pop();
  state.tasks.pop();
  state.tasks.pop();
  await assert.rejects(run("search", { query: "отчет БЮДЖЕТ", offset: 1, snapshot: page.snapshot }), {
    code: "SNAPSHOT_CHANGED",
  });
  assert.equal(state.writes.length, 0);
});

test("weekly status reports confirmed steps and the uncertain request without saving source text", async (t) => {
  const { run, state } = await setup(t);
  const { previewId } = await run("week_preview", input);
  state.override = (c, send) => c.path.endsWith("/subtasks") && c.method === "POST" && (send({}, 503), true);
  await assert.rejects(run("week_apply", { previewId, input, confirmed: true }), { code: "BATCH_STOPPED" });
  const report = await run("week_status", { previewId });
  assert.equal(report.status, "in_flight_or_unknown");
  assert.deepEqual(
    report.committed.map((s) => s.kind),
    ["category", "task"],
  );
  assert.equal(report.pendingKey, "week:" + previewId + ":2");
  assert.equal(JSON.stringify(report).includes("issue 42"), false);
  assert.equal((await run("week_status", { previewId: "0".repeat(64) })).status, "unknown_key");
});

test("discussion reads contiguous pages without fetching subtasks and detects a changed thread", async (t) => {
  const { run, state } = await setup(t);
  const root = task(),
    taskId = root.id;
  state.tasks.push(root);
  const items = Array.from({ length: 5 }, () => ({ id: randomUUID(), todoItemId: taskId, content: "Reply" }));
  let changing = false;
  state.override = (c, send) => {
    if (c.path !== comments + "/" + taskId) return false;
    const n = Number(c.query.get("pageNumber"));
    send({
      items: items.slice((n - 1) * 2, n * 2),
      pageSize: 2,
      pageNumber: n,
      totalCount: changing && n === 2 ? 6 : 5,
    });
    return true;
  };
  const first = await run("discussion", { taskId, pageSize: 2, pages: 2 });
  assert.equal(first.items.length, 4);
  assert.equal(first.nextPageNumber, 3);
  assert.equal((await run("discussion", { taskId, pageSize: 2, pageNumber: 3 })).nextPageNumber, null);
  assert.equal(
    state.calls.some((c) => c.path.endsWith("/subtasks")),
    false,
  );
  changing = true;
  await assert.rejects(run("discussion", { taskId, pageSize: 2, pages: 2 }), { code: "DISCUSSION_CHANGED" });
  root.hidden = true;
  await assert.rejects(run("discussion", { taskId }), { code: "VISIBLE_ROOT_REQUIRED" });
});

test("late changes to a confirmed root abort both edits and new child writes", async (t) => {
  const { run, state } = await setup(t);
  const root = task({ title: "Ship" });
  state.tasks.push(root);
  const data = structuredClone(input);
  data.tasks[0].existingId = root.id;
  delete data.tasks[0].category;
  state.override = (c, send) =>
    c.path === todos + "/" + root.id && c.method === "GET" && (send({ ...root, title: "New title" }), true);
  for (const subtasks of [input.tasks[0].subtasks, []]) {
    data.tasks[0].subtasks = subtasks;
    const { previewId } = await run("week_preview", data);
    await assert.rejects(
      run("week_apply", { previewId, input: data, confirmed: true }),
      (e) => e.code === "BATCH_STOPPED" && e.details.cause === "TARGET_CHANGED" && !e.details.uncertainStep,
    );
  }
  assert.equal(state.writes.length, 0);
});

test("date drift in the server receipt remains uncertain and is never retried", async (t) => {
  const { run, state } = await setup(t);
  const data = structuredClone(input);
  data.tasks[0].priority = 4;
  data.tasks[0].description = "Release";
  data.tasks[0].subtasks = [];
  const { previewId } = await run("week_preview", data);
  state.override = (c, send) =>
    c.method === "PUT" && (send({ ...state.tasks[0], ...c.body, actualDate: "2025-01-09T00:00:00Z" }), true);
  const args = { previewId, input: data, confirmed: true };
  await assert.rejects(
    run("week_apply", args),
    (e) => e.code === "BATCH_STOPPED" && e.details.cause === "WRITE_MISMATCH" && e.details.uncertainStep,
  );
  await assert.rejects(run("week_apply", args), { code: "IN_FLIGHT_OR_UNKNOWN" });
  assert.equal(state.writes.length, 3);
});

test("root timestamps from adding children may change without invalidating the plan", async (t) => {
  const { run, state } = await setup(t);
  const { previewId } = await run("week_preview", input);
  state.override = (c, send) => {
    if (c.method !== "GET" || !state.tasks.length || c.path !== todos + "/" + state.tasks[0].id) return false;
    send({ ...state.tasks[0], updatedAt: new Date().toISOString() });
    return true;
  };
  const receipt = await run("week_apply", { previewId, input, confirmed: true });
  const status = await run("week_status", { previewId });
  assert.equal(status.status, "applied");
  assert.deepEqual(status.committed, receipt.items);
  assert.equal(status.count, 5);
});

test("status, deadline, priority and category filters intersect", async (t) => {
  const { run, state } = await setup(t);
  const categoryId = randomUUID();
  const root = task({
    title: "Plan",
    categoryId,
    dueDate: "2025-01-09T00:00:00Z",
    priority: "High",
    status: "In Progress",
  });
  state.tasks.push(
    root,
    task({ ...root, id: randomUUID(), priority: "Urgent" }),
    task({ ...root, id: randomUUID(), dueDate: null }),
  );
  const result = await run("search", {
    status: "InProgress",
    dueFrom: "2025-01-09",
    dueTo: "2025-01-09",
    categoryId,
    priority: 4,
  });
  assert.deepEqual(
    result.items.map((x) => x.id),
    [root.id],
  );
  assert.throws(() => run("search", {}), { name: "ZodError" });
  assert.throws(() => run("search", { dueFrom: "2025-01-09", dueTo: "2025-01-08" }), { name: "ZodError" });
});
