import test from "node:test";
import assert from "node:assert/strict";
import { isBlocked } from "../lib/auth-limit.js";
import { isBlockedHost, onRequestGet as proxyGet } from "../functions/api/proxy.js";
import { onRequestPost as commandPost } from "../functions/api/cmd/[botId].js";
import { onRequestGet as rawGet } from "../functions/raw/[id].js";
import { onRequestGet as aiStatus, onRequestPost as aiPost } from "../functions/api/ai.js";
import { onRequestPost as saveScript } from "../functions/api/scripts.js";
import { onRequestPost as telemetryPost } from "../functions/api/telemetry.js";
import { onRequest as middleware } from "../functions/_middleware.js";
import { onRequestPost as configPost } from "../functions/api/config/[userId].js";
import { nextScriptVersion } from "../lib/script-history.js";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

test("rate limiter fails closed when D1 is unavailable", async () => {
  const request = new Request("https://nexus.example/api/health");
  assert.equal(await isBlocked({}, request), true);
});

test("rate limiter blocks after threshold and permits below threshold", async () => {
  const request = new Request("https://nexus.example/api/health", { headers: { "CF-Connecting-IP": "203.0.113.5" } });
  const db = (count) => ({ prepare: () => ({ bind: () => ({ first: async () => ({ n: count }) }) }) });
  assert.equal(await isBlocked({ NEXUS_DB: db(10) }, request), true);
  assert.equal(await isBlocked({ NEXUS_DB: db(9) }, request), false);
});

test("proxy rejects private, loopback, link-local, reserved and IPv6 literals", () => {
  for (const host of ["127.0.0.2", "10.0.0.1", "169.254.169.254", "172.20.1.2", "192.168.1.1", "198.51.100.4", "203.0.113.9", "::1", "fe80::1"]) {
    assert.equal(isBlockedHost(host), true, host);
  }
  assert.equal(isBlockedHost("example.com"), false);
});

test("proxy revalidates redirect destinations before fetching them", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/admin" } });
  };
  try {
    const response = await proxyGet({ request: new Request("https://nexus.example/api/proxy?url=https%3A%2F%2Fexample.com") });
    assert.equal(response.status, 403);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("command API rejects arbitrary exec actions", async () => {
  const response = await commandPost({
    params: { botId: "bot-a" },
    request: new Request("https://nexus.example/api/cmd/bot-a", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "exec", payload: "print('no')" }),
    }),
    env: {},
  });
  assert.equal(response.status, 400);
});

test("raw endpoint rejects query-string credentials", async () => {
  const env = {
    RAW_KEY: "test-secret",
    NEXUS_KV: { get: async () => JSON.stringify({ code: "return true" }) },
    NEXUS_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 0 }) }) }) },
  };
  const response = await rawGet({
    params: { id: "sample" },
    request: new Request("https://nexus.example/raw/sample?key=test-secret", { headers: { "User-Agent": "Delta" } }),
    env,
  });
  assert.equal(response.status, 403);
});

test("dashboard keeps credentials out of localStorage and URL query strings", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  assert.equal(/localStorage\s*\./.test(withoutComments), false);
  assert.equal(/\?key=/.test(html), false);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length > 0);
  for (const script of scripts) new vm.Script(script[1]);
});


test("Gemini key pool rotates to the next key without putting secrets in URLs", async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push({ url: String(url), key: options.headers["x-goog-api-key"], body: JSON.parse(options.body) });
    if (seen.length === 1) return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: "คำตอบทดสอบ" }] } }],
    }), { status: 200 });
  };
  try {
    const response = await aiPost({
      request: new Request("https://nexus.example/api/ai", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "อธิบายการตรวจสอบ RemoteEvent ในเกมของฉัน", mode: "remote_audit" }),
      }),
      env: { GEMINI_API_KEY_1: "test-key-one", GEMINI_API_KEY_2: "test-key-two" },
      data: { authRole: "admin" },
    });
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, "gemini");
    assert.equal(data.answer, "คำตอบทดสอบ");
    assert.equal(seen.length, 2);
    assert.equal(seen[0].key, "test-key-one");
    assert.equal(seen[1].key, "test-key-two");
    assert.equal(seen.every((entry) => !entry.url.includes("?key=")), true);
    assert.match(seen[1].body.systemInstruction.parts[0].text, /Never generate exploit\/executor scripts/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AI status exposes only configured flags, never key values", async () => {
  const response = await aiStatus({ env: { GEMINI_API_KEY_1: "do-not-return-this", GEMINI_API_KEY_3: "also-secret" } });
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.equal(body.includes("do-not-return-this"), false);
  assert.equal(body.includes("also-secret"), false);
  assert.equal(body.includes('"slot":1'), true);
  assert.equal(body.includes('"slot":3'), true);
});


test("script version number never resets after KV is recreated", async () => {
  let saved = null;
  const env = {
    NEXUS_KV: {
      get: async () => JSON.stringify({ id: "hub", version: 1 }),
      put: async (key, value) => { saved = JSON.parse(value); },
    },
    NEXUS_DB: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => ({ max_version: 5 }),
          run: async () => ({ success: true, args }),
        }),
      }),
    },
  };
  assert.equal(await nextScriptVersion(env, "hub", 1), 6);
  const response = await saveScript({
    request: new Request("https://nexus.example/api/scripts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "hub", code: "return true" }),
    }),
    env,
  });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.version, 6);
  assert.equal(data.historySaved, true);
  assert.equal(saved.version, 6);
});

test("telemetry heartbeat does not delete historical D1 rows", async () => {
  const statements = [];
  const env = {
    NEXUS_DB: {
      prepare: (sql) => {
        statements.push(sql);
        return { bind: () => ({ run: async () => ({ success: true }) }) };
      },
    },
  };
  const response = await telemetryPost({
    request: new Request("https://nexus.example/api/telemetry", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "test-bot", status: "ONLINE" }),
    }),
    env,
  });
  assert.equal(response.status, 200);
  assert.equal(statements.length, 1);
  assert.equal(statements.some((sql) => /^\\s*DELETE/i.test(sql)), false);
});

test("script history write failure is reported without hiding KV save", async () => {
  const env = {
    NEXUS_KV: {
      get: async () => null,
      put: async () => {},
    },
    NEXUS_DB: {
      prepare: (sql) => ({
        bind: () => ({
          first: async () => ({ max_version: 0 }),
          run: async () => { throw new Error("simulated D1 failure"); },
        }),
      }),
    },
  };
  const response = await saveScript({
    request: new Request("https://nexus.example/api/scripts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "new-script", code: "return true" }),
    }),
    env,
  });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.historySaved, false);
  assert.match(data.warning, /D1 version history/);
});


test("dedicated config key can write only the config route", async () => {
  const env = {
    NEXUS_PIN: "admin-pin",
    DELTA_KEY: "bot-key",
    DELTA_CONFIG_KEY_123: "config-write-key",
    NEXUS_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 0 }), run: async () => ({ success: true }) }) }) },
  };
  const context = {
    request: new Request("https://nexus.example/api/config/123", {
      method: "POST", headers: { "X-Nexus-Key": "config-write-key", Origin: "https://nexus.example" },
    }),
    env, data: {}, next: async () => Response.json({ ok: true }),
  };
  const response = await middleware(context);
  assert.equal(response.status, 200);
  assert.equal(context.data.authRole, "config-writer");
});

test("shared DELTA_KEY cannot write Cloud Config", async () => {
  const env = {
    NEXUS_PIN: "admin-pin",
    DELTA_KEY: "bot-key",
    DELTA_CONFIG_KEY: "config-write-key",
    NEXUS_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 0 }), run: async () => ({ success: true }) }) }) },
  };
  const context = {
    request: new Request("https://nexus.example/api/config/123", {
      method: "POST", headers: { "X-Nexus-Key": "bot-key" },
    }),
    env, data: {}, next: async () => Response.json({ ok: true }),
  };
  const response = await middleware(context);
  assert.equal(response.status, 403);
});

test("config write handler requires scoped authorization and bounds payload", async () => {
  const context = {
    params: { userId: "123" },
    data: { authRole: "config-writer", configUserId: "123" },
    request: new Request("https://nexus.example/api/config/123", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: { theme: "dark" } }),
    }),
    env: { NEXUS_DB: { prepare: () => ({ bind: () => ({ run: async () => ({ success: true }) }) }) } },
  };
  const response = await configPost(context);
  assert.equal(response.status, 200);
  const denied = await configPost({ ...context, data: { authRole: "bot" } });
  const wrongUser = await configPost({ ...context, data: { authRole: "config-writer", configUserId: "456" } });
  assert.equal(denied.status, 403);
  assert.equal(wrongUser.status, 403);
});


test("Gemini key pool falls back to OpenAI when all configured Gemini keys fail", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "fallback answer" } }] }), { status: 200 });
  };
  try {
    const response = await aiPost({
      request: new Request("https://nexus.example/api/ai", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "อธิบายการตรวจสอบ input ของ RemoteEvent" }),
      }),
      env: { GEMINI_API_KEY_5: "test-key-five", OPENAI_API_KEY: "test-openai-key" },
      data: { authRole: "admin" },
    });
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.provider, "openai");
    assert.equal(data.answer, "fallback answer");
    assert.equal(urls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Delta loader no longer falls back to query-string authentication", async () => {
  const loader = await readFile(new URL("../delta-scripts/nexus-loader.lua", import.meta.url), "utf8");
  assert.equal(loader.includes("game:HttpGet(fullUrl"), false);
  assert.equal(loader.includes("fullUrl .. sep .. \"key=\""), false);
  assert.equal(loader.includes("NEXUS_CONFIG_KEY"), true);
  assert.equal(loader.includes("X-Nexus-Key"), true);
});


test("config key is bound to the Roblox user ID in its secret name", async () => {
  const env = {
    NEXUS_PIN: "admin-pin",
    DELTA_KEY: "bot-key",
    DELTA_CONFIG_KEY_123: "user-123-config-key",
    NEXUS_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 0 }), run: async () => ({ success: true }) }) }) },
  };
  const sameUser = {
    request: new Request("https://nexus.example/api/config/123", {
      method: "POST", headers: { "X-Nexus-Key": "user-123-config-key" },
    }),
    env, data: {}, next: async () => Response.json({ ok: true }),
  };
  const allowed = await middleware(sameUser);
  assert.equal(allowed.status, 200);
  const otherUser = {
    ...sameUser,
    request: new Request("https://nexus.example/api/config/456", {
      method: "POST", headers: { "X-Nexus-Key": "user-123-config-key" },
    }),
    data: {},
  };
  const denied = await middleware(otherUser);
  assert.notEqual(denied.status, 200);
});


test("safe operational command actions remain available; only arbitrary exec is rejected", async () => {
  const accepted = [];
  const env = {
    NEXUS_DB: {
      prepare: (sql) => ({
        bind: (...args) => ({
          run: async () => { accepted.push({ sql, args }); return { success: true }; },
        }),
      }),
    },
  };
  for (const action of ["hop", "pause", "resume", "reload", "kill"]) {
    const response = await commandPost({
      params: { botId: "owned-test-bot" },
      request: new Request("https://nexus.example/api/cmd/owned-test-bot", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, payload: "" }),
      }),
      env,
    });
    assert.equal(response.status, 200, action);
  }
  assert.equal(accepted.length, 5);
});

test("dashboard, script manager and Delta config controls remain in the project", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const loader = await readFile(new URL("../delta-scripts/nexus-loader.lua", import.meta.url), "utf8");
  assert.match(html, /Dashboard|สถานะระบบ|NEXUS V7/i);
  assert.match(html, /Script Manager|คลังสคริปต์/i);
  assert.match(html, /Cloud Config Sync/i);
  assert.match(html, /refreshAiKeyStatus/);
  assert.match(loader, /local function loadCloudConfig/);
  assert.match(loader, /NEXUS_SAVE_CONFIG/);
  assert.match(loader, /NEXUS_SEND_REMOTE_LOG/);
  assert.match(loader, /act == "exec"[\\s\\S]*Rejected unsupported remote exec command/);
  assert.equal(/loadstring\\(payload\\)/.test(loader), false);
  for (const action of ["pause", "resume", "hop", "reload", "kill"]) assert.match(loader, new RegExp(`act == "${action}"`));
});
