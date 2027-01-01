import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { decodeObject, maxMessageBytes } from "./boundaries.js";

export const todos = "/todos/api/v1/todos";
export const categories = "/categories/api/v1/categories";
export const comments = "/collaboration/api/v1/comments";
export const guid = z
  .guid()
  .toLowerCase()
  .refine((id) => !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(id));
export type Method = "POST" | "PUT" | "PATCH" | "DELETE";
export type Json = Record<string, unknown>;

export class Failure extends Error {
  constructor(
    public code: string,
    public details: Json = {},
    public uncertain = false,
  ) {
    super(code);
  }
}

export function endpoint(value: string, local = false) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Failure("INVALID_ENDPOINT");
  }
  if (/[\s\\?#]/.test(value)) throw new Failure("INVALID_ENDPOINT");
  const loopback = local && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Failure("INVALID_ENDPOINT");
  return url.href.replace(/\/$/, "");
}

export function dotKey(pem: string) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new Failure("DOT_KEY_MUST_BE_P256");
  return key;
}

export function proof(
  key: KeyObject,
  user: string,
  task: string,
  comment: string | undefined,
  request: string,
  body: string,
  at = Math.floor(Date.now() / 1000),
) {
  const data = ["planora.dot.v1", user, task, comment ?? "-", request, at, body].join("\n");
  const sig = sign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" });
  return [request, at, sig.toString("base64")].join(".");
}

const maxResponseBytes = 4_000_000;
const maxHeaderBytes = 8192;
const mePath = "/auth/api/v1/users/me";
const csrfPath = "/auth/api/v1/auth/csrf-token";
const friendsPath = "/auth/api/v1/friendships";
const guidSegment = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// Every route must be selected by the application, never by returned content.
const routes: Record<Method | "GET", ReadonlySet<string>> = {
  GET: new Set([
    mePath,
    csrfPath,
    friendsPath,
    categories,
    comments + "/:id",
    todos,
    todos + "/:id",
    todos + "/:id/subtasks",
    todos + "/public",
    todos + "/category-counts",
    todos + "/focus",
    todos + "/statistics",
    todos + "/statistics/items",
  ]),
  POST: new Set([
    categories,
    comments + "/:id/agents/dot",
    todos,
    todos + "/:id/subtasks",
    todos + "/:id/join",
    todos + "/:id/leave",
    todos + "/:id/duplicate",
    todos + "/focus/commands",
  ]),
  PUT: new Set([categories + "/:id", comments + "/:id/:id/agents/dot", todos + "/:id"]),
  PATCH: new Set([todos + "/:id/hidden", todos + "/:id/viewer-preferences"]),
  DELETE: new Set([categories + "/:id", comments + "/:id/:id", todos + "/:id"]),
};

function requireRoute(method: Method | "GET", path: string) {
  const shape = path
    .split("/")
    .map((s) => (guidSegment.test(s) ? ":id" : s))
    .join("/");
  if (path.includes(":") || !routes[method].has(shape)) throw new Failure("BAD_ROUTE");
}

function unwrap(value: unknown) {
  if (value && typeof value === "object") {
    const obj = value as Json;
    if (obj.success === false || obj.isFailure === true || obj.isSuccess === false)
      throw new Failure("PLANORA_REJECTED");
    if (obj.success === true) return obj.data;
    if (obj.isSuccess === true) return obj.value;
  }
  return value;
}

export type AgentRequest = { task: string; comment?: string; request: string };
export type Settings = {
  gateway: string;
  token: () => string;
  account?: string;
  timeZone: string;
  signer?: KeyObject;
  timeout?: number;
};

export class Gateway {
  readonly origin: string;
  constructor(readonly settings: Settings) {
    this.origin = endpoint(settings.gateway, true);
    new Intl.DateTimeFormat("en", { timeZone: settings.timeZone });
  }

  async connect(signal?: AbortSignal) {
    let token: string;
    try {
      token = this.settings.token().trim();
    } catch (e) {
      if (e instanceof Failure) throw e;
      throw new Failure("PLANORA_SIGN_IN_REQUIRED");
    }
    if (!token || token.length > maxHeaderBytes || !/^[\w.~/+-]+=*$/.test(token))
      throw new Failure("PLANORA_SIGN_IN_REQUIRED");
    const api = new Session(this, token, signal);
    const me = z
      .object({ id: guid, firstName: z.string(), lastName: z.string() })
      .parse(await api.get(mePath));
    if (this.settings.account && me.id !== this.settings.account) throw new Failure("ACCOUNT_MISMATCH");
    api.user = me;
    return api;
  }
}

export async function readGatewayJson(response: Response, writing = false) {
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (!response.body || !mediaType || !/^application\/(?:[\w.-]+\+)?json$/.test(mediaType)) {
    await response.body?.cancel();
    throw new Failure("UNEXPECTED_PLANORA_RESPONSE", {}, writing);
  }
  if (Number(response.headers.get("content-length")) > maxResponseBytes) {
    await response.body.cancel();
    throw new Failure("RESPONSE_TOO_LARGE", {}, writing);
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    if ((size += part.value.byteLength) > maxResponseBytes) {
      await reader.cancel();
      throw new Failure("RESPONSE_TOO_LARGE", {}, writing);
    }
    parts.push(part.value);
  }
  let decoded: object;
  try {
    decoded = decodeObject(Buffer.concat(parts, size), true);
  } catch {
    throw new Failure("UNEXPECTED_PLANORA_RESPONSE", {}, writing);
  }
  return decoded;
}

export class Session {
  user!: { id: string; firstName: string; lastName: string };
  private csrf?: string;
  constructor(
    readonly gateway: Gateway,
    private token: string,
    readonly signal?: AbortSignal,
  ) {}

  get zone() {
    return this.gateway.settings.timeZone;
  }
  get scope() {
    return this.gateway.origin + "/" + this.user.id;
  }

  async get(path: string, query: Json = {}, headers: Record<string, string> = {}) {
    requireRoute("GET", path);
    for (const [key, value] of Object.entries(headers)) {
      if (
        path !== todos + "/statistics/items" ||
        !["X-Statistics-Snapshot", "X-Statistics-Cursor"].includes(key) ||
        value.length > maxHeaderBytes ||
        !/^[!-~]+$/.test(value)
      )
        throw new Failure("BAD_HEADER");
    }
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) params.set(k, String(v));
    }
    const data = await this.send(path + (params.size ? "?" + params : ""), "GET", headers);
    // Verify the outer collection envelope before exposing it even on simple
    // reads. Domain-specific pagination and ownership stay in the tool layer.
    if (path === categories || path.endsWith("/subtasks")) {
      if (!Array.isArray(data)) throw new Failure("UNEXPECTED_PLANORA_RESPONSE");
    } else if (
      path === todos ||
      path === todos + "/public" ||
      path === friendsPath ||
      path.startsWith(comments + "/")
    ) {
      const page = data as Json;
      if (
        !Array.isArray(page.items) ||
        !Number.isSafeInteger(page.totalCount) ||
        (page.totalCount as number) < 0
      )
        throw new Failure("UNEXPECTED_PLANORA_RESPONSE");
    } else if (path.startsWith(todos + "/") && guidSegment.test(path.slice(todos.length + 1))) {
      const id = (data as Json).id;
      if (typeof id !== "string" || id.toLowerCase() !== path.slice(todos.length + 1).toLowerCase())
        throw new Failure("UNEXPECTED_PLANORA_RESPONSE");
    }
    return data;
  }

  async write(method: Method, path: string, body?: Json, agent?: AgentRequest) {
    requireRoute(method, path);
    if (agent || path.endsWith("/agents/dot")) {
      if (
        !agent ||
        !body ||
        path !== comments + "/" + agent.task + (agent.comment ? "/" + agent.comment : "") + "/agents/dot"
      )
        throw new Failure("DOT_REQUEST_MISMATCH");
    }
    const source = body ? JSON.stringify(body) : undefined;
    if (source && Buffer.byteLength(source) > maxMessageBytes) throw new Failure("INPUT_TOO_LARGE");
    const key = this.gateway.settings.signer;
    if (agent && !key) throw new Failure("DOT_SIGNER_UNAVAILABLE");
    this.csrf ??= z
      .object({
        token: z
          .string()
          .max(512)
          .regex(/^[A-Za-z0-9+/]+=*$/),
      })
      .parse(await this.get(csrfPath)).token;
    const headers: Record<string, string> = {
      Cookie: "XSRF-TOKEN=" + encodeURIComponent(this.csrf),
      "X-CSRF-Token": this.csrf,
    };
    if (agent && source && key)
      headers["X-Planora-Dot"] = proof(key, this.user.id, agent.task, agent.comment, agent.request, source);
    return this.send(path, method, headers, source);
  }

  private async send(path: string, method: string, headers: Record<string, string>, body?: string) {
    const writing = method !== "GET";
    const timeout = AbortSignal.timeout(this.gateway.settings.timeout ?? 15000);
    if (this.signal?.aborted) throw new Failure("CANCELLED");
    try {
      const response = await fetch(this.gateway.origin + path, {
        method,
        redirect: "error",
        body,
        signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
        headers: {
          Authorization: "Bearer " + this.token,
          "X-Time-Zone": this.zone,
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
      });
      if (!response.ok) {
        const status = response.status;
        const retry = response.headers.get("retry-after");
        await response.body?.cancel();
        const code =
          (
            {
              401: "PLANORA_SIGN_IN_REQUIRED",
              403: "ACCESS_DENIED",
              404: "NOT_FOUND",
              409: "CONFLICT_RELOAD",
              429: "RATE_LIMITED",
            } as Record<number, string>
          )[status] ?? "PLANORA_HTTP_ERROR";
        throw new Failure(
          code,
          { status, ...(retry && /^\d{1,8}$/.test(retry) ? { retryAfterSeconds: Number(retry) } : {}) },
          writing && (status >= 500 || status === 408),
        );
      }
      if (response.status === 204 && (method === "DELETE" || path.endsWith("/leave"))) return null;
      const decoded = await readGatewayJson(response, writing);
      const data = unwrap(decoded);
      if (!data || typeof data !== "object" || (writing && Array.isArray(data)))
        throw new Failure("UNEXPECTED_PLANORA_RESPONSE", {}, writing);
      return data as unknown;
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure(
        this.signal?.aborted ? "CANCELLED" : timeout.aborted ? "TIMEOUT" : "TRANSPORT_OR_RESPONSE_ERROR",
        {},
        writing,
      );
    }
  }
}
