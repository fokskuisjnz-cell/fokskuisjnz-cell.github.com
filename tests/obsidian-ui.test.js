import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const page = await readFile(new URL("../public/obsidian.html", import.meta.url), "utf8");

test("OBSIDIAN ELITE page is a Thai-language responsive mini panel", () => {
  assert.match(page, /<html lang="th">/);
  assert.match(page, /OBSIDIAN ELITE/);
  assert.match(page, /viewport-fit=cover/);
  assert.match(page, /prefers-reduced-motion/);
});

test("panel exposes five accessible, linked tabs", () => {
  for (const name of ["combat", "move", "visual", "curse", "settings"]) {
    assert.match(page, new RegExp('data-tab="' + name + '"'));
    assert.match(page, new RegExp('id="pane-' + name + '"'));
  }
  assert.match(page, /role="tablist"/);
  assert.match(page, /aria-controls=/);
});

test("floating panel can collapse, reopen, and persist its position locally", () => {
  assert.match(page, /id="dock"/);
  assert.match(page, /id="launcher"/);
  assert.match(page, /setPanelOpen/);
  assert.match(page, /nexus-obsidian-settings/);
  assert.match(page, /pointermove/);
});

test("curse lab and dummy interactions are clearly local demonstrations", () => {
  assert.match(page, /CURSE LAB/);
  assert.match(page, /ร่ายคำสาปใส่ Dummy/);
  assert.match(page, /Dummy บนหน้าเว็บ/);
  assert.match(page, /dummy\.classList\.add\("cursed"\)/);
});

test("preview page does not contain remote execution or network request primitives", () => {
  for (const forbidden of [
    "loadstring(",
    "HttpGet",
    "http_request",
    "getgenv(",
    "fireServer(",
    "fetch(",
    "XMLHttpRequest",
    "WebSocket("
  ]) {
    assert.equal(page.includes(forbidden), false, "Unexpected remote execution primitive: " + forbidden);
  }
});

test("inline browser script parses without syntax errors", () => {
  const scripts = [...page.matchAll(/<script>([\\s\\S]*?)<\\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0][1]));
});
