import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { dotKey, Failure } from "./gateway.js";
import { catalog } from "./tools.js";
import { Journal } from "./journal.js";
import { listenLocal, withLocal } from "./pipe.js";
import {
  atomic,
  installed,
  configuration,
  home,
  LocalGateway,
  PersonalSession,
  protect,
  provisionKeys,
} from "./local-profile.js";

async function run() {
  const [action, runId] = process.argv.slice(2);
  installed();
  if (action === "provision") {
    await provisionKeys(home);
    return;
  }
  if (action === "status") {
    const { tools } = await withLocal(home, (c) => c.listTools(), runId);
    if (!tools.some((t) => t.name === "planora_account")) throw new Failure("INCOMPLETE_CATALOG");
    console.log(
      "Planora MCP ready. Tools: " +
        tools.length +
        (existsSync(join(home, "account.dpapi")) ? ". Linked profile present." : ". Sign-in required."),
    );
    return;
  }
  if (action !== "start" || !runId) throw new Failure("LAUNCH_ID_REQUIRED");
  const cfg = configuration();
  const signer = cfg.permissions.includes("comment")
    ? dotKey(await protect(readFileSync(join(home, "dot.dpapi"), "utf8"), "Unprotect"))
    : undefined;
  const gateway = new LocalGateway(new PersonalSession(home), { timeZone: cfg.timeZone, signer });
  const journal = new Journal(join(home, "receipts.sqlite"));
  const stop = await listenLocal(home, runId, gateway, catalog(journal), cfg);
  const { tools } = await withLocal(home, (c) => c.listTools(), runId);
  if (!tools.some((t) => t.name === "planora_account")) throw new Failure("INCOMPLETE_CATALOG");
  atomic(
    join(home, "ready.json"),
    JSON.stringify({ run: runId, tools: tools.length, linked: existsSync(join(home, "account.dpapi")) }),
  );
  const close = async () => {
    await stop();
    journal.close();
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}
run().catch((e) => {
  console.error(e instanceof Failure ? e.code : "MCP_LOCAL_UNAVAILABLE");
  process.exit(1);
});
