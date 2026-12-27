// NEXUS V7 Central Middleware: same-origin CORS + dual auth (fail closed).
import { loadAiKey } from "../lib/ai-key.js";
import { isBlocked, recordFailure } from "../lib/auth-limit.js";
import { isTrustedActorContext } from "../lib/ai-core/trusted-identity.js";

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const requestOrigin = new URL(request.url).origin;
  const headers = new Headers();
  if (origin && origin === requestOrigin) {
    headers.set("Access-Control-Allow-Origin", requestOrigin);
    headers.set("Vary", "Origin");
    headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type, X-Nexus-Pin, X-Nexus-Key, Authorization, X-Place-Id");
  }
  return headers;
}
function withCors(response, request) {
  const headers = new Headers(response.headers);
  for (const [key, value] of corsHeaders(request)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
async function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const left = new Uint8Array(x), right = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}
function isBotRoute(method, path) {
  return (method === "GET" && (path.startsWith("/api/cmd/") || path.startsWith("/api/config/"))) ||
    (method === "POST" && path === "/api/telemetry");
}
function deny(request, status, error, extra = {}) {
  return withCors(Response.json({ ok: false, error, ...extra }, { status }), request);
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url), path = url.pathname;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
  if (!path.startsWith("/api/") && !path.startsWith("/raw/")) return next();
  if (path.startsWith("/raw/")) return withCors(await next(), request);

  const webPin = env.NEXUS_PIN;
  if (!webPin) return deny(request, 503, "Server not configured: set NEXUS_PIN", { auth_configured: false });
  const deltaKey = env.DELTA_KEY;
  const configUserId = path.startsWith("/api/config/") ? path.slice("/api/config/".length).split("/")[0] : "";
  const deltaConfigKey = /^\d{1,20}$/.test(configUserId) ? env[`DELTA_CONFIG_KEY_${configUserId}`] : "";
  const reqPin = request.headers.get("X-Nexus-Pin") || "";
  const reqKey = request.headers.get("X-Nexus-Key") || "";
  const isAdmin = await safeEqual(reqPin, webPin);
  const isBot = Boolean(deltaKey) && await safeEqual(reqKey, deltaKey);
  const isConfigWriter = Boolean(deltaConfigKey) && await safeEqual(reqKey, deltaConfigKey);
  const isConfigWriteRoute = request.method === "POST" && path.startsWith("/api/config/");
  if (!((isBot && isBotRoute(request.method, path)) || (isConfigWriter && isConfigWriteRoute))) {
    if (await isBlocked(env, request)) return deny(request, 429, "ใส่รหัสผิดบ่อยเกินไป รอ 15 นาทีแล้วลองใหม่");
  }
  if ((reqPin || reqKey) && !isAdmin && !isBot && !isConfigWriter) await recordFailure(env, request);
  if (path === "/api/health") {
    if (!isAdmin) return withCors(Response.json({ ok: true, auth_configured: true }), request);
    return withCors(Response.json({
      ok: true, version: "V7.0", auth_configured: true,
      kv_bound: Boolean(env.NEXUS_KV), d1_bound: Boolean(env.NEXUS_DB),
      delta_key_enabled: Boolean(deltaKey),
      ai_enabled: Boolean(await loadAiKey(env) || env.GEMINI_API_KEY || env.OPENAI_API_KEY || [1, 2, 3, 4, 5].some((slot) => env[`GEMINI_API_KEY_${slot}`])),
    }), request);
  }
  context.data ||= {};
  if (isAdmin) context.data.authRole = "admin";
  else if (isBot && isBotRoute(request.method, path)) context.data.authRole = "bot";
  else if (isConfigWriter && isConfigWriteRoute) {
    context.data.authRole = "config-writer";
    context.data.configUserId = configUserId;
  } else if (isBot || isConfigWriter) return deny(request, 403, "Forbidden: credential is not allowed on this endpoint");
  else return deny(request, 401, "Unauthorized");

  // The resolver is injected only by trusted server middleware. Never read Actor,
  // Owner, Tenant or permission values from the request body, query or headers.
  if (context.data.trustedIdentityResolver !== undefined) {
    const resolver = context.data.trustedIdentityResolver;
    if (!resolver || typeof resolver.resolve !== "function") {
      context.data.trustedActor = null;
      return deny(request, 503, "Trusted identity provider unavailable");
    }
    let actor;
    try { actor = await resolver.resolve(request); }
    catch { actor = null; }
    if (!isTrustedActorContext(actor)) {
      context.data.trustedActor = null;
      return deny(request, 401, "Valid session required");
    }
    context.data.trustedActor = actor;
  }
  return withCors(await next(), request);
}
