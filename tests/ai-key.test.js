import test from "node:test";
import assert from "node:assert/strict";
import { onRequestDelete, onRequestGet, onRequestPost } from "../functions/api/ai-key.js";
import { onRequestPost as askAi } from "../functions/api/ai.js";
import { loadAiKey } from "../lib/ai-key.js";
import { onRequest as middleware } from "../functions/_middleware.js";

const KEY = "AQ.fake_test_key_0123456789abcdefgh";
const kv = () => {
  const store = new Map();
  return { store, get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } };
};
const post = (env, apiKey, role = "admin") => onRequestPost({
  env, data: role ? { authRole: role } : {},
  request: new Request("https://nexus.invalid/api/ai-key", { method: "POST", body: JSON.stringify({ apiKey }) }),
});
async function withFetch(fake, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test("web AI key is stored encrypted, never returned, and can be deleted", async () => {
  const env = { NEXUS_PIN: "pin-for-test", NEXUS_KV: kv() };
  const saved = await withFetch(async () => new Response("{}"), () => post(env, KEY));
  assert.equal(saved.status, 200);
  assert.equal((await saved.text()).includes(KEY), false);
  assert.equal([...env.NEXUS_KV.store.values()].join().includes(KEY), false);
  assert.equal((await loadAiKey(env)).key, KEY);
  assert.equal(await loadAiKey({ ...env, NEXUS_PIN: "changed" }), null);
  const status = await (await onRequestGet({ env, data: { authRole: "admin" } })).text();
  assert.equal(status.includes(KEY), false);
  await onRequestDelete({ env, data: { authRole: "admin" } });
  assert.equal(await loadAiKey(env), null);
});

test("web AI key is admin only and rejected keys are not saved", async () => {
  const env = { NEXUS_PIN: "pin-for-test", NEXUS_KV: kv() };
  for (const role of [null, "bot", "config-writer"]) assert.equal((await post(env, KEY, role)).status, 403);
  const bad = await withFetch(async () => new Response("{}", { status: 401 }), () => post(env, KEY));
  assert.equal(bad.status, 400);
  assert.equal((await post(env, "short")).status, 400);
  assert.equal(env.NEXUS_KV.store.size, 0);
});

test("AI gateway sends the web key in the header", async () => {
  const env = { NEXUS_PIN: "pin-for-test", NEXUS_KV: kv() };
  await withFetch(async () => new Response("{}"), () => post(env, KEY));
  let sent;
  const response = await withFetch(async (url, init) => {
    sent = init.headers["x-goog-api-key"];
    return Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  }, () => askAi({ env, data: { authRole: "admin" }, request: new Request("https://nexus.invalid/api/ai", { method: "POST", body: JSON.stringify({ prompt: "hi" }) }) }));
  assert.equal(response.status, 200);
  assert.equal(sent, KEY);
});

test("middleware blocks the bot key from the AI key endpoint", async () => {
  const env = { NEXUS_PIN: "pin-for-test", DELTA_KEY: "bot-key", NEXUS_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 0 }), run: async () => ({}) }) }) } };
  let reached = false;
  const response = await middleware({ env, data: {}, next: async () => { reached = true; return new Response(); },
    request: new Request("https://nexus.invalid/api/ai-key", { method: "POST", headers: { "X-Nexus-Key": "bot-key" } }) });
  assert.equal(response.status, 403);
  assert.equal(reached, false);
});
