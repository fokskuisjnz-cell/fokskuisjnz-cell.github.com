// NEXUS V7 Central Middleware: CORS + Dual Auth (Web PIN = admin, Delta Key = bot, fail-closed)

import { isBlocked, recordFailure } from "../lib/auth-limit.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Nexus-Pin, X-Nexus-Key, Authorization",
};

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Constant-time compare: hash both sides so the loop length never depends on input
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// The only routes DELTA_KEY may reach
function isBotRoute(method, path) {
  return (
    (method === "GET" && path.startsWith("/api/cmd/")) ||
    (method === "POST" && path === "/api/telemetry") ||
    (method === "GET" && path.startsWith("/api/config/"))
  );
}

function deny(status, error, extra = {}) {
  return withCors(Response.json({ ok: false, error, ...extra }, { status }));
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // 1) Static pages & PWA files pass through directly
  if (!path.startsWith("/api/") && !path.startsWith("/raw/")) {
    return next();
  }

  // 2) /raw/* does its own key verification
  if (path.startsWith("/raw/")) {
    return withCors(await next());
  }

  // 3) Fail-closed: no PIN configured means the API is disabled
  const webPin = env.NEXUS_PIN;
  if (!webPin) {
    return deny(503, "Server not configured: set NEXUS_PIN", { auth_configured: false });
  }

  const deltaKey = env.DELTA_KEY;
  const reqPin = request.headers.get("X-Nexus-Pin") || url.searchParams.get("pin") || "";
  const reqKey = request.headers.get("X-Nexus-Key") || url.searchParams.get("key") || "";

  const isAdmin = await safeEqual(reqPin, webPin);
  const isBot = Boolean(deltaKey) && (await safeEqual(reqKey, deltaKey));

  // คีย์บอทที่ถูกต้องบน route ของบอทผ่านได้เสมอ คำขออื่นถูกพักเมื่อ IP เดาผิดบ่อย
  if (!(isBot && isBotRoute(request.method, path))) {
    if (await isBlocked(env, request)) {
      return deny(429, "ใส่รหัสผิดบ่อยเกินไป รอ 15 นาทีแล้วลองใหม่");
    }
  }
  if ((reqPin || reqKey) && !isAdmin && !isBot) {
    await recordFailure(env, request);
  }

  if (path === "/api/health") {
    if (!isAdmin) {
      return withCors(Response.json({ ok: true, auth_configured: true }));
    }
    return withCors(
      Response.json({
        ok: true,
        version: "V7.0",
        auth_configured: true,
        kv_bound: Boolean(env.NEXUS_KV),
        d1_bound: Boolean(env.NEXUS_DB),
        delta_key_enabled: Boolean(deltaKey),
        ai_enabled: Boolean(env.GEMINI_API_KEY || env.OPENAI_API_KEY),
      })
    );
  }

  if (isAdmin) {
    context.data.authRole = "admin";
  } else if (isBot && isBotRoute(request.method, path)) {
    context.data.authRole = "bot";
  } else if (isBot) {
    return deny(403, "Forbidden: DELTA_KEY is not allowed on this endpoint");
  } else {
    return deny(401, "Unauthorized");
  }

  return withCors(await next());
}
