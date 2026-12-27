import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";

test("AI Studio dashboard exposes the requested panels and responsive mobile layout", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  for (const marker of [
    'id="tab-ai-studio"', "Chat / Command Center", "Task Plan Preview",
    "Run Management", "Approval Center", "Snapshot", "Provider Manager",
    "Audit History", "Assistant", "Operator", "Autonomous",
  ]) assert.ok(html.includes(marker), "missing UI marker: " + marker);
  assert.match(html, /@media\s*\(max-width:\s*640px\)/);
  assert.match(html, /apiFetch\("\/api\/ai-studio"\)/);
  assert.match(html, /apiFetch\("\/api\/ai"\)/);
  assert.match(html, /disabled>Approve \/ Reject/);
  assert.match(html, /disabled>Rollback/);
  const inline = html.match(/<script>([\\s\\S]*?)<\\/script>/);
  assert.ok(inline, "inline dashboard script must exist");
  assert.doesNotThrow(() => new Script(inline[1]), "dashboard JavaScript must parse");
});
