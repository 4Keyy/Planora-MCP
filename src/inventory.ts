import { z } from "zod";
import { comments, Failure, guid, todos, type Session, type Json } from "./gateway.js";
import { digest } from "./journal.js";

export const row = z.object({
  id: guid,
  userId: z.guid().toLowerCase(), // Masked rows may have an empty viewer GUID.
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
  description: z.string().nullish(),
  dueDate: z.string().nullish(),
  priority: z.string().optional(),
  expectedDate: z.string().nullish(),
  dueDateStart: z.string().nullish(),
  requiredWorkers: z.int().nullish(),
});
export type Row = z.infer<typeof row>;
export const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export const state = (s: string) => s.replaceAll(" ", "").toLowerCase();
export const privateRoot = (r: Row) =>
  !r.hidden && !r.parentTodoId && !r.isPublic && r.hasSharedAudience === false && !r.sharedWithUserIds.length;
export const priorityLabels = ["", "VeryLow", "Low", "Medium", "High", "Urgent"];

const metadata = {
  totalCount: z.int().nonnegative(),
  pageNumber: z.int().positive().optional(),
  pageSize: z.int().positive().optional(),
  totalPages: z.int().nonnegative().optional(),
  hasNextPage: z.boolean().optional(),
};
const page = z.object({ items: z.array(row), ...metadata });
const readable = z.looseObject({ id: guid, hidden: z.boolean(), parentTodoId: guid.nullish() });
const discussionPage = z.looseObject({
  items: z.array(z.looseObject({ id: guid, todoItemId: guid })),
  ...metadata,
});

function validatePage(
  p: z.infer<typeof page> | z.infer<typeof discussionPage>,
  n: number,
  size: number,
  code: string,
) {
  const count = Math.ceil(p.totalCount / size);
  if (
    (p.pageNumber !== undefined && p.pageNumber !== n) ||
    (p.pageSize !== undefined && p.pageSize !== size) ||
    (p.totalPages !== undefined && p.totalPages !== count) ||
    (p.hasNextPage !== undefined && p.hasNextPage !== n < count) ||
    p.items.length !== Math.min(size, Math.max(0, p.totalCount - (n - 1) * size))
  )
    throw new Failure(code);
}

export async function owned(api: Session, includeSubtasks = false) {
  const seen = new Set<string>();
  const output: Row[] = [];
  let total: number | undefined;
  const pageSize = 100,
    cap = 5000;
  for (let n = 1; n <= cap / pageSize; n++) {
    const current = page.parse(await api.get(todos, { pageNumber: n, pageSize, includeSubtasks }));
    total ??= current.totalCount;
    if (total > cap) throw new Failure("INCOMPLETE_TASK_LIST", { cap, total });
    validatePage(current, n, pageSize, "TASK_LIST_CHANGED");
    if (total !== current.totalCount) throw new Failure("TASK_LIST_CHANGED");
    for (const entry of current.items) {
      if (seen.has(entry.id)) throw new Failure("TASK_LIST_CHANGED");
      seen.add(entry.id);
      if (entry.userId === api.user.id) output.push(entry);
    }
    if (seen.size === total) return output;
  }
  throw new Failure("INCOMPLETE_TASK_LIST");
}

export async function visibleOwned(api: Session, includeSubtasks = true) {
  const visible = (await owned(api, includeSubtasks)).filter((r) => !r.hidden);
  const parents = new Map(visible.filter((r) => !r.parentTodoId).map((r) => [r.id, r]));
  return { parents, visible: visible.filter((r) => !r.parentTodoId || parents.has(r.parentTodoId)) };
}

export const windowFields = {
  limit: z.int().min(1).max(100).default(50),
  offset: z.int().min(0).max(5000).default(0),
  snapshot: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .describe("Reuse the first page snapshot to detect changes between pages."),
};

export function windowOf<T>(
  api: Session,
  items: T[],
  args: { offset: number; limit: number; snapshot?: string },
) {
  const { offset, limit, snapshot: previous, ...filters } = args;
  const snapshot = digest([api.scope, api.zone, filters, items]);
  if (previous && snapshot !== previous) throw new Failure("SNAPSHOT_CHANGED", { restartOffset: 0 });
  return {
    total: items.length,
    items: items.slice(offset, offset + limit),
    nextOffset: offset + limit < items.length ? offset + limit : null,
    snapshot,
  };
}

export const searchQuery = z
  .strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[^\0]+$/)
      .optional()
      .describe("Words in title or description, all must match. Case-insensitive."),
    categoryId: guid.optional(),
    status: z.enum(["Todo", "InProgress", "Done"]).optional(),
    priority: z.int().min(1).max(5).optional(),
    dueFrom: z.iso.date().optional(),
    dueTo: z.iso.date().optional(),
    includeSubtasks: z.boolean().default(true),
    ...windowFields,
  })
  .refine(
    (a) =>
      !!(a.query || a.categoryId || a.status || a.priority || a.dueFrom || a.dueTo) &&
      !(a.dueFrom && a.dueTo && a.dueFrom > a.dueTo),
  );

export async function search(api: Session, args: z.infer<typeof searchQuery>) {
  const { parents, visible } = await visibleOwned(api, args.includeSubtasks);
  const fold = (s: string) => normalize(s).replaceAll("ё", "е");
  const phrase = fold(args.query ?? "");
  const words = phrase ? phrase.split(" ") : [];
  const results = [];
  for (const item of visible) {
    const due = item.dueDate?.slice(0, 10);
    if (
      (args.categoryId && item.categoryId !== args.categoryId) ||
      (args.status && state(item.status) !== state(args.status)) ||
      (args.priority && item.priority !== priorityLabels[args.priority]) ||
      (args.dueFrom && (!due || due < args.dueFrom)) ||
      (args.dueTo && (!due || due > args.dueTo))
    )
      continue;
    const title = fold(item.title);
    const titleMatch = words.every((word) => title.includes(word));
    if (!titleMatch) {
      const description = fold(item.description ?? "");
      if (!words.every((word) => title.includes(word) || description.includes(word))) continue;
    }
    const rank = !phrase ? 0 : title === phrase ? 0 : title.startsWith(phrase) ? 1 : titleMatch ? 2 : 3;
    results.push({
      rank,
      id: item.id,
      title: item.title,
      categoryId: item.categoryId,
      status: item.status,
      parentId: item.parentTodoId,
      parentTitle: item.parentTodoId ? parents.get(item.parentTodoId)?.title : undefined,
      priority: item.priority,
      dueDate: due,
      shared: item.hasSharedAudience,
    });
  }
  results.sort(
    (a, b) =>
      a.rank - b.rank || (a.dueDate ?? "~").localeCompare(b.dueDate ?? "~") || a.id.localeCompare(b.id),
  );
  return windowOf(
    api,
    results.map(({ rank, ...entry }) => entry),
    args,
  );
}

export async function readRoot(api: Session, taskId: string) {
  const task = readable.parse(await api.get(todos + "/" + taskId));
  if (task.id !== taskId || task.hidden || task.parentTodoId) throw new Failure("VISIBLE_ROOT_REQUIRED");
  return task;
}

export async function readSubtasks(api: Session, taskId: string) {
  const items = z.array(readable).parse(await api.get(todos + "/" + taskId + "/subtasks"));
  if (items.some((s) => s.parentTodoId !== taskId) || new Set(items.map((s) => s.id)).size !== items.length)
    throw new Failure("SUBTASK_LIST_CHANGED");
  return items;
}

export async function readDiscussion(
  api: Session,
  args: { taskId: string; pageNumber: number; pageSize: number; pages?: number },
) {
  const { taskId, pageNumber, pageSize, pages = 1 } = args;
  if (pages * pageSize > 100) throw new Failure("DISCUSSION_LIMIT", { maxItems: 100 });
  let total: number | undefined;
  const items: Json[] = [];
  const seen = new Set<string>();
  let nextPageNumber: number | null = pageNumber;
  for (let n = pageNumber; n < pageNumber + pages; n++) {
    const result = discussionPage.parse(await api.get(comments + "/" + taskId, { pageNumber: n, pageSize }));
    validatePage(result, n, pageSize, "DISCUSSION_CHANGED");
    total ??= result.totalCount;
    if (result.totalCount !== total) throw new Failure("DISCUSSION_CHANGED");
    for (const entry of result.items) {
      if (entry.todoItemId !== taskId || seen.has(entry.id)) throw new Failure("DISCUSSION_CHANGED");
      seen.add(entry.id);
      items.push(entry);
    }
    nextPageNumber = n * pageSize < total ? n + 1 : null;
    if (!nextPageNumber) break;
  }
  return {
    items,
    pageNumber,
    pageSize,
    totalCount: total,
    totalPages: Math.ceil((total ?? 0) / pageSize),
    hasPreviousPage: pageNumber > 1,
    hasNextPage: nextPageNumber !== null,
    nextPageNumber,
  };
}
