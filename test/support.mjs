import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Gateway, todos, categories, comments } from "../dist/gateway.js";
import { Journal } from "../dist/journal.js";
import { catalog } from "../dist/tools.js";

export const user = randomUUID();
export const token = randomUUID();
export const task = (props = {}) => ({
  id: randomUUID(),
  userId: user,
  title: "Project",
  priority: "Medium",
  status: "Todo",
  hidden: false,
  isPublic: false,
  sharedWithUserIds: [],
  hasSharedAudience: false,
  ...props,
});
export const input = {
  from: "2025-01-06",
  tasks: [
    {
      title: "Ship",
      category: "Work",
      day: "2025-01-08",
      status: "Done",
      evidence: "issue 42",
      subtasks: [{ title: "Review", status: "Done", day: "2025-01-07", evidence: "review 73" }],
    },
  ],
};
export async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + server.address().port;
}
export async function setup(t, settings = {}) {
  const state = { tasks: [], categories: [], calls: [], writes: [] };
  const origin = await listen(
    createServer(async (req, res) => {
      const u = new URL(req.url, "http://local");
      const path = u.pathname;
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const raw = Buffer.concat(chunks).toString();
      const body = raw ? JSON.parse(raw) : undefined;
      const send = (value, status = 200) =>
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      const call = { path, method: req.method, headers: req.headers, query: u.searchParams, raw, body };
      state.calls.push(call);
      if (req.headers.authorization !== "Bearer " + token) return send({}, 401);
      if (path === "/auth/api/v1/users/me")
        return send({ id: user, firstName: "Ada", lastName: "Test", email: "private" });
      if (path === "/auth/api/v1/auth/csrf-token") return send({ token: "a+/=" });
      if (req.method !== "GET") {
        if (req.headers.cookie !== "XSRF-TOKEN=a%2B%2F%3D" || req.headers["x-csrf-token"] !== "a+/=")
          return send({}, 403);
        state.writes.push(call);
      }
      if (state.override?.(call, send, res)) return;
      if (path === categories) {
        if (req.method === "GET") return send({ isSuccess: true, value: state.categories });
        const c = { id: randomUUID(), userId: user, ...body };
        state.categories.push(c);
        return send({ success: true, data: c }, 201);
      }
      if (path.startsWith(comments)) {
        if (req.method === "GET") return send({ items: [], totalCount: 0 });
        if (!path.endsWith("/agents/dot")) return send({}, 404);
        return send(
          {
            id: randomUUID(),
            authorId: user,
            todoItemId: path.slice(comments.length).split("/")[1],
            revision: 0,
            agent: { id: "planora.dot", verified: true, requestedById: user },
          },
          201,
        );
      }
      if (path.startsWith(todos)) {
        const [, id, kind] = path.slice(todos.length).split("/");
        const item = state.tasks.find((t) => t.id === id);
        if (req.method === "GET") {
          if (kind === "subtasks") return send(state.tasks.filter((t) => t.parentTodoId === id));
          if (id) return item ? send(item) : send({}, 404);
          const roots = state.tasks.filter(
            (x) => u.searchParams.get("includeSubtasks") === "true" || !x.parentTodoId,
          );
          const size = Number(u.searchParams.get("pageSize") || 10);
          const start = size * (Number(u.searchParams.get("pageNumber") || 1) - 1);
          return send({ items: roots.slice(start, start + size), totalCount: roots.length });
        }
        if (req.method === "PUT" && item) return send(Object.assign(item, body));
        if (req.method === "DELETE") return send(null, 204);
        const child = task({ ...body, parentTodoId: id ?? null });
        if (body?.priority)
          child.priority = ["", "VeryLow", "Low", "Medium", "High", "Urgent"][body.priority];
        state.tasks.push(child);
        return send(child, 201);
      }
      return send({}, 404);
    }),
    t,
  );
  const gateway = new Gateway({
    gateway: origin,
    token: () => token,
    timeZone: "Europe/Moscow",
    account: user,
    ...settings,
  });
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const tools = catalog(journal);
  const api = await gateway.connect();
  const run = (name, args) => tools.find((tool) => tool.name === "planora_" + name).run(api, args);
  return { state, origin, gateway, journal, tools, api, run };
}
