import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { configuration, home } from "./local-profile.js";
import { catalogDefinitions, serverInstructions } from "./server.js";
import { Journal } from "./journal.js";
import { catalog } from "./tools.js";
import { withLocal } from "./pipe.js";
import { maxMessageBytes } from "./boundaries.js";

async function start() {
  const cfg = configuration();
  const schemaStore = new Journal(":memory:");
  const definitions = catalogDefinitions(catalog(schemaStore), cfg.permissions, true);
  schemaStore.close();
  const mcp = new Server(
    { name: "planora-mcp", version: "0.2.0" },
    {
      capabilities: { tools: {} },
      instructions: serverInstructions(cfg.profile),
    },
  );
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const tool = definitions.find((t) => t.name === params.name);
    if (!tool) return { isError: true, content: [{ type: "text", text: "TOOL_NOT_AVAILABLE" }] };
    let started = false;
    try {
      return await withLocal(home, (client) => {
        signal.throwIfAborted();
        started = true;
        return client.callTool({ name: params.name, arguments: params.arguments }, undefined, {
          signal,
          timeout: 150000,
        });
      });
    } catch {
      const uncertain = started && !tool.annotations?.readOnlyHint;
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: uncertain
              ? "UNKNOWN_WRITE_OUTCOME. Check the original receipt and current state. Do not retry with a new key."
              : "PLANORA_OFFLINE. Start Planora with the local launcher and check MCP status.",
          },
        ],
      };
    }
  });
  await mcp.connect(
    new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: maxMessageBytes + 8192 }),
  );
}
start().catch(() => {
  console.error("MCP_BRIDGE_SETUP_REQUIRED");
  process.exit(1);
});
