import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";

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
  const url = new URL(value);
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

function unwrap(value: unknown) {
  if (value && typeof value === "object") {
    const obj = value as Json;
    if (obj.success === false || obj.isFailure === true || obj.isSuccess === false)
      throw new Failure("PLANORA_REJECTED");
    if (obj.success === true && "data" in obj) return obj.data;
    if (obj.isSuccess === true && "value" in obj) return obj.value;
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
    const token = this.settings.token().trim();
    if (!token || /\s/.test(token)) throw new Failure("PLANORA_SIGN_IN_REQUIRED");
    const api = new Session(this, token, signal);
    const me = z
      .object({ id: guid, firstName: z.string(), lastName: z.string() })
      .parse(await api.get("/auth/api/v1/users/me"));
    if (this.settings.account && me.id !== this.settings.account) throw new Failure("ACCOUNT_MISMATCH");
    api.user = me;
    return api;
  }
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
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) params.set(k, String(v));
    }
    return this.send(path + (params.size ? "?" + params : ""), "GET", headers);
  }

  async write(method: Method, path: string, body?: Json, agent?: AgentRequest) {
    const key = this.gateway.settings.signer;
    if (agent && !key) throw new Failure("DOT_SIGNER_UNAVAILABLE");
    this.csrf ??= z
      .object({ token: z.string().regex(/^[A-Za-z0-9+/]+=*$/) })
      .parse(await this.get("/auth/api/v1/auth/csrf-token")).token;
    const headers: Record<string, string> = {
      Cookie: "XSRF-TOKEN=" + encodeURIComponent(this.csrf),
      "X-CSRF-Token": this.csrf,
    };
    const source = body ? JSON.stringify(body) : undefined;
    if (agent && source && key)
      headers["X-Planora-Dot"] = proof(key, this.user.id, agent.task, agent.comment, agent.request, source);
    return this.send(path, method, headers, source);
  }

  private async send(path: string, method: string, headers: Record<string, string>, body?: string) {
    const writing = method !== "GET";
    const timeout = AbortSignal.timeout(this.gateway.settings.timeout ?? 15000);
    if (!path.startsWith("/") || path.startsWith("//")) throw new Failure("BAD_ROUTE");
    this.signal?.throwIfAborted();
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
          { status, ...(retry && /^\d+$/.test(retry) ? { retryAfterSeconds: Number(retry) } : {}) },
          writing && (status >= 500 || status === 408),
        );
      }
      if (response.status === 204) return null;
      const reader = response.body!.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        if ((size += part.value.byteLength) > 4_000_000) {
          await reader.cancel();
          throw new Failure("RESPONSE_TOO_LARGE", {}, writing);
        }
        parts.push(part.value);
      }
      return unwrap(JSON.parse(Buffer.concat(parts).toString("utf8"))) as unknown;
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure(timeout.aborted ? "TIMEOUT" : "TRANSPORT_OR_RESPONSE_ERROR", {}, writing);
    }
  }
}
