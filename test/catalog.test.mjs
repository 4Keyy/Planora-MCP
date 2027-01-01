import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { catalogDefinitions } from "../dist/server.js";
import { catalog, permissions } from "../dist/tools.js";
import { Journal } from "../dist/journal.js";

test("documented tools match their actual permission and offline catalog", (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const tools = catalog(journal);
  const rows = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("\n");
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
  for (const permission of permissions) {
    const row = rows.find((line) => line.startsWith("| `" + permission + "` |"));
    assert.ok(row, permission);
    const documented = Array.from(row.matchAll(/`([a-z_]+)`/g), (match) => match[1]).slice(1);
    const expected = tools.filter((t) => t.permission === permission).map((t) => t.name);
    assert.deepEqual(documented.map((s) => "planora_" + s).sort(), expected.sort(), permission);
  }
  assert.equal(catalogDefinitions(tools, permissions, true).length, 34);
  assert.equal(catalogDefinitions(tools, ["read"], false).length, 16);
  const local = catalogDefinitions(tools, ["read", "write", "comment"], true);
  assert.equal(local.length, 29);
  assert.ok(local.every((tool) => !tool.name.endsWith("_delete") && tool.name !== "planora_audience"));
});
