// NEXUS V7 Central Middleware: CORS + Dual Auth (Web PIN & Delta Key)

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

  // 2) /raw/* handles its own Anti-Leak / DELTA_KEY verification so Delta never gets blocked by Web PIN
  if (path.startsWith("/raw/")) {
    const res = await next();
    return withCors(res);
  }

  const webPin = env.NEXUS_PIN || "";
  const deltaKey = env.DELTA_KEY || "";

  const reqPin = request.headers.get("X-Nexus-Pin") || url.searchParams.get("pin") || "";
  const reqKey = request.headers.get("X-Nexus-Key") || url.searchParams.get("key") || "";

  const isPinValid = !webPin || reqPin === webPin;
  const isDeltaValid = !deltaKey || reqKey === deltaKey;

  // 3) Bot-facing endpoints accept EITHER Web PIN (from dashboard) OR Delta Key (from Roblox executor)
  const isBotEndpoint =
    path.startsWith("/api/cmd") ||
    path.startsWith("/api/telemetry") ||
    path.startsWith("/api/config") ||
    path === "/api/health";

  if (path === "/api/health") {
    return withCors(
      Response.json({
        ok: true,
        version: "V7.0",
        kv_bound: Boolean(env.NEXUS_KV),
        d1_bound: Boolean(env.NEXUS_DB),
        pin_enabled: Boolean(webPin),
        delta_key_enabled: Boolean(deltaKey),
        ai_enabled: Boolean(env.GEMINI_API_KEY || env.OPENAI_API_KEY),
      })
    );
  }

  if (isBotEndpoint) {
    if (!isPinValid && !isDeltaValid) {
      return withCors(
        Response.json(
          { error: "Unauthorized: Invalid X-Nexus-Pin or X-Nexus-Key" },
          { status: 401 }
        )
      );
    }
    const res = await next();
    return withCors(res);
  }

  // 4) Admin/Web-only endpoints (/api/scripts, /api/ai, /api/proxy, /api/search)
  // Also allow Delta Remote-Spy AI pipeline to call /api/ai if valid DELTA_KEY is sent
  if (path === "/api/ai" && isDeltaValid && deltaKey) {
    const res = await next();
    return withCors(res);
  }

  if (!isPinValid) {
    return withCors(
      Response.json(
        { error: "Unauthorized: Invalid NEXUS_PIN" },
        { status: 401 }
      )
    );
  }

  const res = await next();
  return withCors(res);
}
