"use strict";
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { readFileSync } = require("node:fs");

async function start() {
  const { release } = JSON.parse(readFileSync(join(__dirname, "installation.json"), "utf8"));
  if (!/^[a-f0-9]{32}$/.test(release)) throw new Error();
  await import(pathToFileURL(join(__dirname, "releases", release, "dist", "bridge.js")).href);
}
start().catch(() => {
  console.error("MCP_BRIDGE_SETUP_REQUIRED");
  process.exitCode = 1;
});
