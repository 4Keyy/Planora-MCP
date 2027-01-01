import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { withLocal } from "./pipe.js";
import { Failure } from "./gateway.js";
import { PersonalSession, configuration, home } from "./local-profile.js";

async function run() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Failure("INTERACTIVE_TERMINAL_REQUIRED");
  const setup = configuration();
  const auth = new PersonalSession(home);
  if (process.argv[2] === "disconnect") {
    await auth.disconnect();
    console.log("Planora MCP disconnected.");
    return;
  }
  await withLocal(home, (c) => c.listTools());
  console.log("Connect a dedicated session at http://127.0.0.1:5132");
  console.log(
    "Permissions: " + setup.permissions.join(", ") + ". The session is protected for this Windows user.",
  );
  const hidden = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const prompts = createInterface({ input: process.stdin, output: hidden, terminal: true, historySize: 0 });
  prompts.on("SIGINT", () => {
    prompts.close();
    process.exitCode = 1;
  });
  const read = (prompt: string) => {
    process.stdout.write(prompt);
    return prompts.question("");
  };
  try {
    const email = (await read("Email (hidden): ")).trim();
    const password = await read("\nPassword (hidden): ");
    const code = (await read("\nTwo-factor code if enabled, otherwise Enter (hidden): ")).trim();
    if (!email || !password) throw new Failure("MISSING_SIGN_IN_DETAILS");
    await auth.link({ email, password, twoFactorCode: code || undefined });
    console.log("\nPlanora MCP connected. Check planora_account before writing.");
  } finally {
    prompts.close();
  }
}
run().catch((e) => {
  console.error("\n" + (e instanceof Failure ? e.code : "PLANORA_SIGN_IN_UNAVAILABLE"));
  process.exitCode = 1;
});
