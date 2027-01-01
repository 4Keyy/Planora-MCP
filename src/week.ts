import { z } from "zod";
import { categories, Failure, guid, todos, type Json, type Session } from "./gateway.js";
import { digest, Journal } from "./journal.js";

export const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\0]+$/);
export const priority = z.int().min(1).max(5);
export const day = z.iso.date();
const work = {
  existingId: guid.optional(),
  evidence: text(300).describe("Short source reference for this fact. Never include a secret."),
  day: day.describe("Local day of work. For Done use the actual completion day."),
  status: z.enum(["Todo", "InProgress", "Done"]),
};
export const week = z.strictObject({
  from: day.describe("First local calendar day of a seven-day window."),
  tasks: z
    .array(
      z.strictObject({
        ...work,
        title: text(200),
        category: text(50).optional(),
        description: z
          .string()
          .max(2000)
          .regex(/^[^\0]*$/)
          .optional()
          .describe("For new tasks only."),
        priority: priority.optional().describe("For new tasks only."),
        subtasks: z
          .array(z.strictObject({ ...work, title: text(1500) }))
          .max(40)
          .optional(),
      }),
    )
    .min(1)
    .max(25),
});

type Week = z.infer<typeof week>;
const row = z.object({
  id: guid,
  userId: z.guid().toLowerCase(),
  title: z.string(),
  status: z.string(),
  hidden: z.boolean(),
  parentTodoId: guid.nullish(),
  categoryId: guid.nullish(),
  updatedAt: z.string().nullish(),
  isPublic: z.boolean(),
  hasSharedAudience: z.boolean().nullable(),
  sharedWithUserIds: z.array(guid),
  createdAt: z.string().optional(),
  completedAt: z.string().nullish(),
  actualDate: z.string().nullish(),
});
type Row = z.infer<typeof row>;
const page = z.object({ items: z.array(row), totalCount: z.int().nonnegative() });
const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const byName = (s: string, t: string) => normalize(s) === normalize(t);
const state = (s: string) => s.replaceAll(" ", "").toLowerCase();
const privateRoot = (r: Row) =>
  !r.hidden && !r.parentTodoId && !r.isPublic && r.hasSharedAudience === false && !r.sharedWithUserIds.length;

async function owned(api: Session, includeSubtasks = false) {
  const found = new Map<string, Row>();
  let total: number | undefined;
  for (let i = 1; i <= 100; i++) {
    const current = page.parse(await api.get(todos, { pageNumber: i, pageSize: 50, includeSubtasks }));
    total ??= current.totalCount;
    if (total !== current.totalCount) throw new Failure("TASK_LIST_CHANGED");
    for (const item of current.items) {
      if (found.has(item.id)) throw new Failure("TASK_LIST_CHANGED");
      found.set(item.id, item);
    }
    if (found.size === total) return [...found.values()].filter((item) => item.userId === api.user.id);
    if (!current.items.length) break;
  }
  throw new Failure("INCOMPLETE_TASK_LIST");
}

type Step = {
  kind: "category" | "task" | "subtask" | "update";
  ref: string;
  parent?: string;
  category?: string;
  body: Json;
  expected?: string;
  before?: string;
};

export const reviewQuery = z.strictObject({
  from: day,
  limit: z.int().min(1).max(100).default(50),
  offset: z.int().min(0).default(0),
});

export async function review(api: Session, args: z.infer<typeof reviewQuery>) {
  const untilExclusive = new Date(Date.parse(args.from) + 7 * 86400000).toISOString().slice(0, 10);
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone: api.zone });
  const visible = (await owned(api, true)).filter((r) => !r.hidden);
  const parents = new Map(visible.filter((r) => !r.parentTodoId).map((r) => [r.id, r]));
  const matches = [];
  for (const r of visible) {
    if (r.parentTodoId && !parents.has(r.parentTodoId)) continue;
    const evidence: Json = {};
    for (const field of ["completedAt", "createdAt", "updatedAt", "actualDate"] as const) {
      const instant = r[field];
      if (!instant) continue;
      const utc = /(?:Z|[+-]\d{2}:\d{2})$/i.test(instant) ? instant : instant + "Z";
      const date = field === "actualDate" ? instant.slice(0, 10) : local.format(new Date(utc));
      if (date >= args.from && date < untilExclusive) evidence[field] = instant;
    }
    if (Object.keys(evidence).length)
      matches.push({
        id: r.id,
        title: r.title,
        status: r.status,
        parentId: r.parentTodoId,
        parentTitle: r.parentTodoId ? parents.get(r.parentTodoId)?.title : undefined,
        categoryId: r.categoryId,
        evidence,
        shared: r.hasSharedAudience,
      });
  }
  matches.sort((a, b) => a.id.localeCompare(b.id));
  const next = args.offset + args.limit;
  return {
    from: args.from,
    untilExclusive,
    timeZone: api.zone,
    total: matches.length,
    items: matches.slice(args.offset, next),
    nextOffset: next < matches.length ? next : null,
    coverage:
      "Current visible owned rows only. Creation or editing does not prove completion. No deleted history or external sources.",
  };
}

function match(rows: Row[], item: { title: string; existingId?: string }, parent?: string) {
  const matches = rows.filter((r) => byName(r.title, item.title));
  if (!item.existingId) {
    if (matches.length)
      throw new Failure("EXISTING_ID_REQUIRED", { title: item.title, candidates: matches.map((x) => x.id) });
    return;
  }
  const exact = matches.find((r) => r.id === item.existingId);
  if (!exact || (parent ? exact.parentTodoId !== parent || exact.hidden : !privateRoot(exact)))
    throw new Failure("EXISTING_ITEM_MISMATCH_OR_SHARED", { id: item.existingId });
  return exact;
}

function unique<T>(items: T[], key: (t: T) => string) {
  if (new Set(items.map(key)).size !== items.length) throw new Failure("DUPLICATE_IN_INPUT");
}

export async function preview(api: Session, input: Week) {
  const until = new Date(Date.parse(input.from) + 7 * 86400000).toISOString().slice(0, 10);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: api.zone }).format(new Date());
  unique(input.tasks, (t) => normalize(t.title));
  const all = input.tasks.flatMap((t) => [t, ...(t.subtasks ?? [])]);
  if (all.length > 100) throw new Failure("SPLIT_IMPORT");
  for (const item of all) {
    if (item.day < input.from || item.day >= until || item.day > today) throw new Failure("INVALID_WORK_DAY");
  }
  const [tasks, cats] = await Promise.all([owned(api), api.get(categories)]);
  const known = z.array(z.object({ id: guid, name: z.string() })).parse(cats);
  const steps: Step[] = [];
  const report: Json[] = [];
  const categoryIds = new Map<string, string>();
  const setStatus = (
    item: (typeof all)[number],
    ref: string,
    current?: Row,
    child = false,
    category?: string,
  ) => {
    const body: Json = {};
    if (current && state(current.status) === "done" && item.status !== "Done")
      throw new Failure("WOULD_REOPEN_COMPLETED", { id: current.id });
    if (state(current?.status ?? "Todo") !== state(item.status)) {
      body.status = item.status;
      if (!child && item.status === "Done") body.actualDate = item.day + "T00:00:00Z";
    }
    if (Object.keys(body).length || category)
      steps.push({
        kind: "update",
        ref,
        body,
        category,
        expected: current ? digest(current) : undefined,
        before: current?.status,
      });
    report.push({ ref, title: item.title, day: item.day, status: item.status, evidence: item.evidence });
  };
  for (const [index, item] of input.tasks.entries()) {
    const existing = match(tasks, item);
    if (existing && (item.description !== undefined || item.priority !== undefined))
      throw new Failure("USE_TASK_UPDATE_FOR_EXISTING_METADATA", { id: existing.id });
    const ref = existing?.id ?? "task-" + index;
    let category: string | undefined;
    if (item.category) {
      const key = normalize(item.category);
      const matches = known.filter((c) => byName(c.name, key));
      if (matches.length > 1) throw new Failure("AMBIGUOUS_CATEGORY");
      category = matches[0]?.id ?? categoryIds.get(key);
      if (!category) {
        category = "category-" + index;
        categoryIds.set(key, category);
        steps.push({ kind: "category", ref: category, body: { name: item.category } });
      }
    }
    if (!existing)
      steps.push({
        kind: "task",
        ref,
        category,
        body: {
          title: item.title,
          description: item.description,
          priority: item.priority,
          isPublic: false,
        },
      });
    const children = item.subtasks ?? [];
    unique(children, (c) => normalize(c.title));
    const prior =
      existing && (children.length || item.status === "Done")
        ? z.array(row).parse(await api.get(todos + "/" + ref + "/subtasks"))
        : [];
    if (existing && state(existing.status) === "done" && item.status !== "Done")
      throw new Failure("WOULD_REOPEN_COMPLETED", { id: existing.id });
    if (
      item.status === "Done" &&
      (children.some((c) => c.status !== "Done") ||
        prior.some((c) => state(c.status) !== "done" && !children.some((s) => s.existingId === c.id)))
    )
      throw new Failure("OPEN_SUBTASK", { parent: ref });
    for (const [i, child] of children.entries()) {
      const old = match(prior, child, ref);
      const childRef = old?.id ?? ref + "-child-" + i;
      if (!old) steps.push({ kind: "subtask", ref: childRef, parent: ref, body: { title: child.title } });
      setStatus(child, childRef, old, true);
    }
    setStatus(
      item,
      ref,
      existing,
      false,
      existing && existing.categoryId !== category ? category : undefined,
    );
  }
  return {
    previewId: digest([api.scope, api.zone, input, steps]),
    from: input.from,
    untilExclusive: until,
    timeZone: api.zone,
    steps,
    report,
    notice:
      "Evidence stays in this preview. Planora records closure now. Only roots get actualDate. No historical events are fabricated.",
  };
}

export async function applyWeek(api: Session, journal: Journal, input: Week, previewId: string) {
  const batch = "week:" + previewId;
  const fingerprint = { input, zone: api.zone };
  const prior = journal.lookup(api.scope, batch, fingerprint);
  if (prior) return { ...prior, replayed: true };
  const plan = await preview(api, input);
  if (plan.previewId !== previewId) throw new Failure("PREVIEW_CHANGED");
  const refs = new Map<string, string>();
  const committed: Json[] = [];
  const resolve = (ref: string) => refs.get(ref) ?? guid.parse(ref);
  return journal.run(api.scope, batch, fingerprint, async () => {
    for (const [index, step] of plan.steps.entries()) {
      const key = batch + ":" + index;
      try {
        const { kind, ref, category, parent } = step;
        const path =
          kind === "category"
            ? categories
            : kind === "subtask"
              ? todos + "/" + resolve(parent!) + "/subtasks"
              : kind === "update"
                ? todos + "/" + resolve(ref)
                : todos;
        const body: Json = { ...step.body, ...(category ? { categoryId: resolve(category) } : {}) };
        const receipt = await journal.run(api.scope, key, { path, body }, async () => {
          if (parent) {
            const owner = row.parse(await api.get(todos + "/" + resolve(parent)));
            if (owner.userId !== api.user.id || !privateRoot(owner))
              throw new Failure("PARENT_IS_NO_LONGER_PRIVATE");
          }
          if (kind === "update") {
            const live = row.parse(await api.get(path));
            if (
              live.id !== resolve(ref) ||
              live.userId !== api.user.id ||
              live.hidden ||
              live.isPublic ||
              live.hasSharedAudience !== false ||
              live.sharedWithUserIds.length ||
              state(live.status) !== state(step.before ?? "Todo")
            )
              throw new Failure("TARGET_CHANGED");
            if (live.parentTodoId) {
              const root = row.parse(await api.get(todos + "/" + live.parentTodoId));
              if (root.userId !== api.user.id || !privateRoot(root))
                throw new Failure("PARENT_IS_NO_LONGER_PRIVATE");
            } else if (body.status === "Done") {
              const children = z.array(row).parse(await api.get(path + "/subtasks"));
              if (children.some((c) => state(c.status) !== "done")) throw new Failure("OPEN_SUBTASK");
            }
          }
          const data = await api.write(kind === "update" ? "PUT" : "POST", path, body);
          const id = z.object({ id: guid }).parse(data).id;
          if (kind === "category") {
            if (!byName(z.object({ name: z.string() }).parse(data).name, String(body.name)))
              throw new Failure("WRITE_MISMATCH", {}, true);
          } else {
            const saved = row.parse(data);
            if (
              saved.userId !== api.user.id ||
              saved.hidden ||
              saved.isPublic ||
              saved.hasSharedAudience !== false ||
              saved.sharedWithUserIds.length ||
              (kind === "update" && id !== resolve(ref)) ||
              (parent && saved.parentTodoId !== resolve(parent)) ||
              (body.status && state(saved.status) !== state(String(body.status))) ||
              (body.title && !byName(saved.title, String(body.title))) ||
              (category && saved.categoryId !== resolve(category))
            )
              throw new Failure("WRITE_MISMATCH", {}, true);
          }
          return { id };
        });
        refs.set(ref, receipt.id!);
        committed.push({ key, kind, id: receipt.id });
      } catch (e) {
        const cause = e instanceof Failure ? e : new Failure("UNKNOWN_WRITE_OUTCOME", {}, true);
        throw new Failure(
          "BATCH_STOPPED",
          {
            committed,
            failedKey: key,
            cause: cause.code,
            ...cause.details,
            uncertainStep: cause.uncertain,
            recovery:
              "Inspect the branch and receipts. Build a fresh preview with existing IDs for the remaining work.",
          },
          cause.uncertain || committed.length > 0,
        );
      }
    }
    return { count: committed.length, items: committed };
  });
}
