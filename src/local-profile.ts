import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, linkSync, renameSync, unlinkSync, statSync } from "node:fs";
import { join, resolve, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, generateKeyPairSync, createPublicKey } from "node:crypto";
import { decodeJwt } from "jose";
import { z } from "zod";
import { Failure, Gateway, guid, dotKey, readGatewayJson, type Settings } from "./gateway.js";
import { permissions } from "./tools.js";

// Installed layout: Mcp/releases/<id>/dist. Never take the state path from MCP input.
export const home = fileURLToPath(new URL("../../../", import.meta.url));
export function installed() {
  const dist = dirname(fileURLToPath(import.meta.url));
  if (
    process.platform !== "win32" ||
    basename(dist) !== "dist" ||
    !/^[a-f0-9]{32}$/.test(basename(dirname(dist))) ||
    basename(dirname(dirname(dist))) !== "releases" ||
    resolve(home).toLowerCase() !== resolve(process.env.LOCALAPPDATA ?? ".", "Planora", "Mcp").toLowerCase()
  )
    throw new Failure("WINDOWS_INSTALLATION_REQUIRED");
}
export const localOrigin = "http://127.0.0.1:5132";
export const policy = z.object({
  permissions: z.array(z.enum(permissions)).refine((p) => p.includes("read")),
  profile: z.enum(["standard", "review"]),
  timeZone: z.string().min(1),
});
export function configuration(root = home) {
  installed();
  return policy.parse(JSON.parse(readFileSync(join(root, "installation.json"), "utf8")));
}
export function atomic(path: string, data: string) {
  const temp = path + "." + randomUUID() + ".tmp";
  writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

// Only local child-process pipes carry plaintext. Neither credentials nor plaintext
// values are passed as process arguments or written to temporary files.
export function protect(value: string, operation: "Protect" | "Unprotect"): Promise<string> {
  const command = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$result=[Security.Cryptography.ProtectedData]::" +
      operation +
      "($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($result))",
  ].join("; ");
  return new Promise((ok, fail) => {
    const child = spawn(
      join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: 12000 },
    );
    const rejected = () => fail(new Failure("PROFILE_PROTECTION_FAILED"));
    child.on("error", rejected);
    child.stdin.on("error", rejected);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      if (code !== 0 || !/^[a-zA-Z0-9+/]+=*$/.test(output)) return rejected();
      ok(operation === "Protect" ? output : Buffer.from(output, "base64").toString("utf8"));
    });
    child.stdin.end(operation === "Protect" ? Buffer.from(value).toString("base64") : value);
  });
}

export async function provisionKeys(root: string) {
  const privatePath = join(root, "dot.dpapi");
  const publicPath = join(root, "dot-public.pem");
  if (existsSync(privatePath) || existsSync(publicPath)) {
    if (!existsSync(privatePath) || !existsSync(publicPath)) throw new Failure("INCOMPLETE_KEY_PAIR");
    const key = dotKey(await protect(readFileSync(privatePath, "utf8"), "Unprotect"));
    const pem = createPublicKey(key).export({ format: "pem", type: "spki" }).toString();
    if (pem.trim() !== readFileSync(publicPath, "utf8").trim()) throw new Failure("KEY_PAIR_MISMATCH");
    return;
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const encrypted = await protect(privateKey.export({ format: "pem", type: "pkcs8" }).toString(), "Protect");
  writeFileSync(privatePath, encrypted, { flag: "wx", mode: 0o600 });
  writeFileSync(publicPath, publicKey.export({ type: "spki", format: "pem" }), { flag: "wx", mode: 0o600 });
}

const credential = z.object({
  account: guid,
  access: z.string().min(1).max(8192),
  refresh: z
    .string()
    .max(4096)
    .regex(/^[A-Za-z0-9._~+%/=-]+$/),
});
type Credential = z.infer<typeof credential>;
type Login = { email: string; password: string; twoFactorCode?: string };

// Match Planora's Email value object and LoginCommandValidator before spending
// a login attempt. Passwords must keep their exact whitespace and punctuation.
export function loginEmail(value: string) {
  const email = value.trim();
  if (email.length > 255 || !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email))
    throw new Failure("INVALID_EMAIL");
  return email;
}

export function twoFactor(value?: string) {
  const code = value?.trim().toUpperCase();
  if (!code) return undefined;
  if (!/^(?:\d{6}|[A-Z0-9]{5}-[A-Z0-9]{5})$/.test(code)) throw new Failure("INVALID_TWO_FACTOR_FORMAT");
  return code;
}

async function signInFailure(response: Response) {
  const status = response.status;
  const fail = (code: string) => new Failure(code, { status });
  // Only use known response shapes to select a local message. Never echo
  // arbitrary service strings or infer that a particular account exists.
  if (status === 400 || status === 401) {
    const value = await readGatewayJson(response).catch(() => null);
    const parsed = z
      .object({
        code: z.string().optional(),
        error: z
          .union([z.string(), z.object({ code: z.string().optional(), message: z.string().optional() })])
          .optional(),
        errors: z
          .object({ Email: z.array(z.string()).optional(), TwoFactorCode: z.array(z.string()).optional() })
          .optional(),
      })
      .safeParse(value);
    const data = parsed.data;
    const nested = typeof data?.error === "object" ? data.error : undefined;
    const code = data?.code ?? nested?.code;
    if (status === 401) {
      if (code === "TWO_FACTOR_REQUIRED" || code === "LOGIN_SESSION_CHANGED") return fail(code);
      return fail("SIGN_IN_REJECTED");
    }
    const message = nested?.message ?? "";
    if (
      data?.errors?.Email ||
      message.includes("Email: Invalid email format") ||
      message === "Email format is invalid"
    )
      return fail("INVALID_EMAIL");
    if (data?.errors?.TwoFactorCode || message.includes("TwoFactorCode:"))
      return fail("INVALID_TWO_FACTOR_FORMAT");
    return fail("SIGN_IN_INPUT_INVALID");
  }
  await response.body?.cancel();
  if (status === 403) return fail("SIGN_IN_FORBIDDEN");
  if (status === 429) return fail("RATE_LIMITED");
  if (status === 409) return fail("LOGIN_SESSION_CHANGED");
  return fail("GATEWAY_UNAVAILABLE");
}

async function auth(
  path: "login" | "refresh" | "logout",
  body: Login | undefined,
  current?: Credential,
  beforeSend?: () => void,
) {
  const base = localOrigin + "/auth/api/v1/auth/";
  const options = { redirect: "error" as const, signal: AbortSignal.timeout(15000) };
  const common = { "User-Agent": "Planora-MCP-Windows/0.2", Accept: "application/json" };
  const csrf = await fetch(base + "csrf-token", { ...options, headers: common });
  if (!csrf.ok) {
    await csrf.body?.cancel();
    throw new Failure("GATEWAY_UNAVAILABLE");
  }
  const { token } = z
    .object({
      token: z
        .string()
        .max(512)
        .regex(/^[A-Za-z0-9+/]+=*$/),
    })
    .parse(await readGatewayJson(csrf));
  const cookie =
    "XSRF-TOKEN=" + encodeURIComponent(token) + (current ? "; refresh_token=" + current.refresh : "");
  beforeSend?.();
  const response = await fetch(base + path, {
    ...options,
    method: "POST",
    headers: {
      ...common,
      "Content-Type": "application/json",
      "X-CSRF-Token": token,
      Cookie: cookie,
      ...(path === "logout" && current ? { Authorization: "Bearer " + current.access } : {}),
    },
    body: JSON.stringify(body ? { ...body, rememberMe: true } : {}),
  });
  if (!response.ok || response.status === 204) {
    if (path === "login") throw await signInFailure(response);
    await response.body?.cancel();
    throw new Failure(
      response.status === 429
        ? "RATE_LIMITED"
        : path === "refresh"
          ? "PLANORA_LINK_REQUIRED"
          : "SIGN_IN_FAILED",
    );
  }
  if (path === "logout") {
    await response.body?.cancel();
    return;
  }
  const data = z
    .object({ accessToken: z.string().min(1), userId: guid.optional() })
    .parse(await readGatewayJson(response));
  const prefix = "refresh_token=";
  const refresh = response.headers
    .getSetCookie()
    .find((c) => c.startsWith(prefix))
    ?.split(";")[0]
    ?.slice(prefix.length);
  return credential.parse({ account: current?.account ?? data.userId, access: data.accessToken, refresh });
}

export class PersonalSession {
  private path: string;
  private loaded?: { record: Credential; stamp: string };
  private opening?: Promise<Credential>;
  constructor(
    root: string,
    private request: typeof auth = auth,
  ) {
    this.path = resolve(root, "account.dpapi");
  }
  private stamp() {
    try {
      const file = statSync(this.path, { bigint: true });
      return [file.ino, file.mtimeNs, file.size].join(":");
    } catch {
      throw new Failure("PLANORA_LINK_REQUIRED", {
        action:
          "Use windows/Manage.ps1 Connect from the Planora-MCP directory in a separate terminal. Never enter credentials in a chat.",
      });
    }
  }
  private async save(c: Credential) {
    const encrypted = await protect(JSON.stringify(c), "Protect");
    const pending = this.path + "." + randomUUID() + ".tmp";
    writeFileSync(pending, encrypted, { flag: "wx", mode: 0o600 });
    try {
      linkSync(pending, this.path);
    } finally {
      unlinkSync(pending);
    }
    this.loaded = { record: c, stamp: this.stamp() };
  }
  async link(login: Login) {
    if (existsSync(this.path)) throw new Failure("ACCOUNT_ALREADY_LINKED");
    const email = loginEmail(login.email);
    if (!login.password.trim()) throw new Failure("PASSWORD_REQUIRED");
    const fresh = await this.request("login", {
      email,
      password: login.password,
      twoFactorCode: twoFactor(login.twoFactorCode),
    });
    if (!fresh) throw new Failure("SIGN_IN_FAILED");
    await this.save(fresh);
  }
  private async open() {
    const stamp = this.stamp();
    const record =
      this.loaded?.stamp === stamp
        ? this.loaded.record
        : credential.parse(JSON.parse(await protect(readFileSync(this.path, "utf8"), "Unprotect")));
    // exp is a scheduling hint only. The gateway independently authenticates every call.
    if (this.stamp() !== stamp) throw new Failure("PROFILE_CHANGED");
    if ((decodeJwt(record.access).exp ?? 0) > Date.now() / 1000 + 60) {
      this.loaded = { record, stamp };
      return record;
    }
    const claimed = this.path + "." + randomUUID() + ".consumed";
    try {
      const rotated = await this.request("refresh", undefined, record, () => {
        if (this.stamp() !== stamp) throw new Failure("PROFILE_CHANGED");
        // Never retry a refresh token after an uncertain rotation, even across a crash.
        renameSync(this.path, claimed);
        this.loaded = undefined;
      });
      if (!rotated) throw new Failure("PLANORA_LINK_REQUIRED");
      await this.save(rotated);
      return rotated;
    } finally {
      if (existsSync(claimed)) unlinkSync(claimed);
    }
  }
  current() {
    return (this.opening ??= this.open().finally(() => {
      this.opening = undefined;
    }));
  }
  async disconnect() {
    const record = await this.current();
    if (this.stamp() !== this.loaded?.stamp) throw new Failure("PROFILE_CHANGED");
    unlinkSync(this.path);
    this.loaded = undefined;
    try {
      await this.request("logout", undefined, record);
    } catch {
      throw new Failure("DISCONNECTED_LOCALLY_CHECK_SERVER_SESSIONS");
    }
  }
}

export class LocalGateway extends Gateway {
  private pinned?: string;
  constructor(
    private personal: PersonalSession,
    settings: Pick<Settings, "timeZone" | "signer">,
  ) {
    super({ ...settings, gateway: localOrigin, token: () => "" });
  }
  override async connect(signal?: AbortSignal) {
    const account = await this.personal.current();
    this.pinned ??= account.account;
    if (this.pinned !== account.account) throw new Failure("ACCOUNT_CHANGED_RESTART_REQUIRED");
    return new Gateway({ ...this.settings, account: this.pinned, token: () => account.access }).connect(
      signal,
    );
  }
}
