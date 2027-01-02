import { existsSync } from "node:fs";
import { join } from "node:path";
import { withLocal } from "./pipe.js";
import { Failure } from "./gateway.js";
import { PersonalSession, configuration, home, localOrigin } from "./local-profile.js";
import { diagnostic, promptLogin } from "./sign-in.js";

async function run() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Failure("INTERACTIVE_TERMINAL_REQUIRED");
  const setup = configuration();
  const auth = new PersonalSession(home);
  if (process.argv[2] === "disconnect") {
    await auth.disconnect();
    console.log("Сеанс Planora MCP завершён.");
    return;
  }
  if (existsSync(join(home, "account.dpapi"))) throw new Failure("ACCOUNT_ALREADY_LINKED");
  try {
    await withLocal(home, (c) => c.listTools());
  } catch {
    throw new Failure("LOCAL_SERVICE_UNAVAILABLE");
  }
  console.log("Вход в Planora на " + localOrigin + " · " + setup.permissions.join(", "));
  console.log("Проверь раскладку и Caps Lock. Вводи по одному полю. Ctrl+C отменяет вход.");
  const login = await promptLogin(process.stdin, process.stdout);
  await auth.link(login);
  console.log("Сеанс сохранён для текущего пользователя Windows. Проверь planora_account в клиенте.");
}
run().catch((error) => {
  console.error(diagnostic(error));
  process.exitCode = 1;
});
