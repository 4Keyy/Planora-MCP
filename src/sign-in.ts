import { createInterface } from "node:readline/promises";
import { Writable, type Readable } from "node:stream";
import { Failure } from "./gateway.js";
import { loginEmail, twoFactor } from "./local-profile.js";

// Static diagnostics only. A server message, token or pasted value should
// never become terminal output or part of an exception printed by PowerShell.
const messages: Record<string, string> = {
  INVALID_EMAIL: "Проверь адрес почты и раскладку. Введи только адрес, без имени и скобок.",
  PASSWORD_REQUIRED: "Введи пароль от Planora.",
  INVALID_TWO_FACTOR_FORMAT:
    "Введи шесть цифр или резервный код XXXXX-XXXXX. Если двухфакторная защита выключена, нажми Enter.",
  SIGN_IN_REJECTED:
    "Planora отклонила вход. Проверь почту, пароль, раскладку и код, если он включён. Если вход через сайт тоже не проходит, воспользуйся восстановлением пароля.",
  SIGN_IN_FORBIDDEN:
    "Planora запретила вход. Проверь доступ в приложении. Если действует блокировка, дождись её окончания.",
  LOGIN_SESSION_CHANGED: "Состояние сеанса изменилось. Проверь вход в Planora перед повторным подключением.",
  TWO_FACTOR_REQUIRED: "Нужен код второго фактора. При подключении введи его после пароля.",
  SIGN_IN_INPUT_INVALID: "Planora отклонила формат данных. Проверь почту и формат кода.",
  GATEWAY_UNAVAILABLE: "Проверь запуск Planora, шлюза и службы входа. Повторный запрос не отправлен.",
  RATE_LIMITED: "Слишком много попыток. Подожди перед следующим входом.",
  ACCOUNT_ALREADY_LINKED: "Сеанс уже сохранён. Проверь planora_account в клиенте.",
  PLANORA_LINK_REQUIRED: "Сеанс не найден. Запусти Connect после запуска Planora.",
  PROFILE_PROTECTION_FAILED: "Не удалось открыть защищённый профиль Windows.",
  DISCONNECTED_LOCALLY_CHECK_SERVER_SESSIONS: "Локальный сеанс удалён. Проверь список сеансов в Planora.",
  INTERACTIVE_TERMINAL_REQUIRED: "Открой интерактивный терминал PowerShell.",
  LOCAL_SERVICE_UNAVAILABLE: "Запусти Planora и дождись готовности MCP.",
  CANCELLED: "Вход отменён.",
};
export function diagnostic(error: unknown) {
  if (!(error instanceof Failure) || !Object.hasOwn(messages, error.code))
    return "PLANORA_SIGN_IN_UNAVAILABLE — Проверь запуск Planora и состояние MCP через Manage.ps1 Status.";
  const status = error.details.status;
  const suffix = typeof status === "number" && Number.isInteger(status) ? " (HTTP " + status + ")" : "";
  return error.code + suffix + " — " + messages[error.code];
}

export async function promptLogin(input: Readable, output: Writable) {
  const hidden = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const reader = createInterface({ input, output: hidden, terminal: true, historySize: 0 });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  reader.once("SIGINT", cancel);
  reader.once("close", cancel);
  // Only print masking characters, including during paste, delete and editing.
  let shown = 0;
  let active = false;
  const repaint = (_s: unknown, key: { name?: string }) => {
    if (!active || key?.name === "return" || key?.name === "enter") return;
    const length = Math.min(Array.from(reader.line ?? "").length, 32);
    if (length > shown) output.write("*".repeat(length - shown));
    if (length < shown) output.write("\b \b".repeat(shown - length));
    shown = length;
  };
  input.on("keypress", repaint);
  async function ask(prompt: string) {
    output.write(prompt);
    shown = 0;
    active = true;
    try {
      return await reader.question("", { signal: controller.signal });
    } catch {
      throw new Failure("CANCELLED");
    } finally {
      active = false;
      output.write("\n");
    }
  }
  async function field<T>(label: string, parse: (s: string) => T) {
    for (;;) {
      const value = await ask(label);
      try {
        return parse(value);
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        output.write(diagnostic(error) + " Запрос не отправлен.\n");
      }
    }
  }
  try {
    const email = await field("Почта Planora: ", loginEmail);
    const index = email.indexOf("@");
    const hint =
      email.slice(0, Math.min(2, index)) +
      "***" +
      (index > 4 ? email.slice(index - 2, index) : "") +
      email.slice(index);
    output.write("Аккаунт " + hint + ". Если адрес не твой, нажми Ctrl+C.\n");
    const password = await field("Пароль Planora: ", (value) => {
      if (!value.trim()) throw new Failure("PASSWORD_REQUIRED");
      return value;
    });
    const twoFactorCode = await field("Код 2FA (если выключена, нажми Enter): ", twoFactor);
    return { email, password, twoFactorCode };
  } finally {
    input.off("keypress", repaint);
    reader.close();
  }
}
