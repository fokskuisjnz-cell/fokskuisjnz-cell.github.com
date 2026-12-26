// NEXUS V7 Anti-Leak Raw Script Server (/raw/[id])
// Supports Delta HttpGet (?key=...) AND Delta request() (X-Nexus-Key header)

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

function stripLuauComments(code) {
  // Lightweight safe minifier: strips single-line comments while preserving URLs/strings
  return code
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("--") && !trimmed.startsWith("--!")) return "";
      return line;
    })
    .filter((line) => line.trim().length > 0)
    .join("\n");
}

export async function onRequestGet(context) {
  const { params, request, env } = context;
  const id = (params.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
  const url = new URL(request.url);

  if (!env.NEXUS_KV) {
    return new Response('-- [NEXUS ERROR] NEXUS_KV is not bound in Cloudflare Settings', {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  if (!id) {
    return new Response('-- [NEXUS] Invalid script ID', {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const ua = (request.headers.get("User-Agent") || "").toLowerCase();
  const reqKey = request.headers.get("X-Nexus-Key") || url.searchParams.get("key") || "";
  const reqPin = request.headers.get("X-Nexus-Pin") || url.searchParams.get("pin") || "";

  // RAW_KEY only reads scripts; falls back to DELTA_KEY when unset
  const rawKey = env.RAW_KEY || env.DELTA_KEY || "";
  const webPin = env.NEXUS_PIN || "";

  // Fail-closed: nothing to authenticate against
  if (!rawKey && !webPin) {
    return new Response('-- [NEXUS ERROR] Server not configured: set NEXUS_PIN or RAW_KEY/DELTA_KEY', {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  const isKeyOk = Boolean(rawKey) && (await safeEqual(reqKey, rawKey));
  const isAdminPreview = Boolean(webPin) && (await safeEqual(reqPin, webPin));

  // Browser Anti-Leak Shield:
  // If someone opens /raw/id directly in Chrome/Safari/Edge without valid key/pin, show decoy
  const looksLikeBrowser =
    (ua.includes("mozilla") || ua.includes("chrome") || ua.includes("safari")) &&
    !ua.includes("roblox") &&
    !ua.includes("delta");

  if (!isAdminPreview) {
    if (!isKeyOk) {
      return new Response(
        'print("[NEXUS Shield] Access Denied: Invalid or missing key.")',
        {
          status: 403,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }
    if (looksLikeBrowser && url.searchParams.get("allow_browser") !== "1" && !reqKey) {
      return new Response(
        '-- NEXUS Anti-Leak Shield Active\n-- Open this endpoint from Roblox / Delta Executor with ?key=YOUR_DELTA_KEY',
        {
          status: 403,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }
  }

  const rawData = await env.NEXUS_KV.get(`script:${id}`);
  if (!rawData) {
    return new Response(`warn("[NEXUS] Script '${id}' not found on server.")`, {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  let scriptObj;
  try {
    scriptObj = JSON.parse(rawData);
  } catch {
    scriptObj = { code: rawData };
  }

  let outputCode = scriptObj.code || "";

  // Optional PlaceId Lock enforcement if set on the script
  const reqPlaceId = request.headers.get("X-Place-Id") || url.searchParams.get("placeId") || "";
  if (scriptObj.placeId && reqPlaceId && String(scriptObj.placeId) !== String(reqPlaceId)) {
    return new Response(
      `warn("[NEXUS] This script is locked to PlaceId ${scriptObj.placeId}")`,
      {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      }
    );
  }

  if (url.searchParams.get("minify") === "1") {
    outputCode = stripLuauComments(outputCode);
  }

  return new Response(outputCode, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "X-Nexus-Script-Id": id,
    },
  });
}
