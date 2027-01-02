import { randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { atomic, type policy } from "./local-profile.js";
import { Failure, type Gateway } from "./gateway.js";
import { server } from "./server.js";
import type { Tool } from "./tools.js";
import { maxMessageBytes } from "./boundaries.js";

const channel = z.object({
  id: z.string().regex(/^[a-f0-9]{48}$/),
  ticket: z.string().regex(/^[a-f0-9]{64}$/),
  run: z.string().regex(/^[a-f0-9]{32}$/),
});
function pipe(root: string, id: string) {
  return process.platform === "win32" ? "\\\\.\\pipe\\planora-" + id : join(root, id + ".sock");
}
const wire = (socket: Socket) =>
  new StdioServerTransport(socket, socket, { maxBufferSize: maxMessageBytes * 5 });

export async function listenLocal(
  root: string,
  run: string,
  gateway: Gateway,
  tools: Tool[],
  setup: z.infer<typeof policy>,
) {
  const marker = channel.parse({
    id: randomBytes(24).toString("hex"),
    ticket: randomBytes(32).toString("hex"),
    run,
  });
  const ticket = Buffer.from(marker.ticket, "hex");
  const sockets = new Set<Socket>();
  const host = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    // Authenticate before parsing any client-controlled JSON or invoking a tool.
    let bytes = Buffer.alloc(0);
    const accept = (chunk: Buffer) => {
      if (bytes.length + chunk.length > ticket.length) {
        socket.destroy();
        return;
      }
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < ticket.length) return;
      if (!timingSafeEqual(bytes, ticket)) {
        socket.destroy();
        return;
      }
      socket.off("data", accept);
      socket.setTimeout(180000);
      const mcp = server(gateway, tools, setup.permissions, false, setup.profile);
      socket.once("close", () => void mcp.close());
      const transport = wire(socket);
      mcp.onclose = () => socket.destroy();
      mcp
        .connect(transport)
        .then(() => socket.write(Buffer.from([1])))
        .catch(() => socket.destroy());
    };
    socket.on("data", accept);
  });
  host.maxConnections = 16;
  host.listen(pipe(root, marker.id));
  await once(host, "listening");
  try {
    atomic(join(root, "channel.json"), JSON.stringify(marker));
  } catch (error) {
    host.close();
    throw error;
  }
  return async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((ok) => host.close(() => ok()));
  };
}

// A fresh connection per operation also works when the desktop client stays open
// while Planora stops and the next launcher creates a different pipe.
export async function withLocal<T>(
  root: string,
  perform: (client: Client) => Promise<T>,
  expectedRun?: string,
): Promise<T> {
  const info = channel.parse(JSON.parse(readFileSync(join(root, "channel.json"), "utf8")));
  if (expectedRun && info.run !== expectedRun) throw new Failure("STALE_LAUNCH");
  const socket = createConnection(pipe(root, info.id));
  const client = new Client({ name: "planora-desktop-bridge", version: "0.2.1" });
  socket.on("error", () => socket.destroy());
  socket.setTimeout(3000, () => socket.destroy());
  try {
    await new Promise<void>((ok, fail) => {
      const reject = () => fail(new Failure("LOCAL_SERVICE_UNAVAILABLE"));
      socket.once("close", reject);
      socket.once("connect", () => socket.write(Buffer.from(info.ticket, "hex")));
      socket.once("data", (bytes) => {
        if (bytes.length !== 1 || bytes[0] !== 1) return reject();
        socket.off("close", reject);
        ok();
      });
    });
    socket.setTimeout(180000);
    const transport = wire(socket);
    socket.once("close", () => void transport.close());
    await client.connect(transport, { timeout: 5000 });
    return await perform(client);
  } finally {
    socket.destroy();
    await client.close().catch(() => {});
  }
}
