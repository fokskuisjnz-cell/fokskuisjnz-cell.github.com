import { isBlocked, recordFailure } from "../../lib/auth-limit.js";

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

// ลบคอมเมนต์โดยไม่แตะข้อความใน string และคงจำนวนบรรทัดไว้ (เลขบรรทัด error จะตรงเดิม)
function stripLuauComments(code) {
  // ความยาวของ long bracket ที่ตำแหน่ง i เช่น [[...]] หรือ [==[...]==] (0 = ไม่ใช่)
  const longLength = (i) => {
    const open = /\[(=*)\[/y;
    open.lastIndex = i;
    const m = open.exec(code);
    if (!m) return 0;
    const close = "]" + m[1] + "]";
    const end = code.indexOf(close, open.lastIndex);
    return (end < 0 ? code.length : end + close.length) - i;
  };

  let out = "";
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (c === "-" && code[i + 1] === "-") {
      const long = longLength(i + 2);
      if (long) {
        const newlines = code.slice(i, i + 2 + long).replace(/[^\n]/g, "");
        out += newlines || " ";
        i += 2 + long;
        continue;
      }
      let end = code.indexOf("\n", i);
      if (end < 0) end = code.length;
      if (code[i + 2] === "!") out += code.slice(i, end); // --!strict, --!optimize
      i = end;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c && code[j] !== "\n") {
        j += code[j] === "\\" ? 2 : 1;
      }
      out += code.slice(i, j + 1);
      i = j + 1;
    } else if (c === "[" && longLength(i)) {
      const n = longLength(i);
      out += code.slice(i, i + n);
      i += n;
    } else {
      out += c;
      i++;
    }
  }
  return out;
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

  if (!isKeyOk && !isAdminPreview) {
    if (await isBlocked(env, request)) {
      return new Response('-- [NEXUS] Too many failed attempts. Try again in 15 minutes.', {
        status: 429,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (reqKey || reqPin) await recordFailure(env, request);
  }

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
