import { loadAiKey } from "../../lib/ai-key.js";
import { nextScriptVersion, recordScriptVersion } from "../../lib/script-history.js";

// NEXUS V7 AI Gateway with server-side Gemini key rotation.
const SYSTEM_PROMPTS = {
  general:
    "You are NEXUS V7, a Roblox Studio Luau engineering assistant for games the user owns. Focus on maintainable gameplay systems, performance, accessibility, and secure server/client architecture. Never create executor scripts, cheats, exploit loaders, bypasses, auto-farming, or code intended to manipulate games the user does not own. Reply in Thai with concise explanations and Studio-ready examples.",
  remote_audit:
    "You are NEXUS V7, a Roblox game security reviewer. Analyze RemoteEvent/RemoteFunction logs for missing server-side authorization, distance checks, cooldowns, type validation, and rate limits. Provide secure server-side Roblox Studio patterns for a game the user owns. Never generate exploit/executor scripts, cheat automation, remote abuse, or bypass instructions. Reply in Thai.",
};

const KEY_COOLDOWN_MS = 60_000;
const keyCooldowns = new Map();

function geminiSlots(env) {
  const numbered = Array.from({ length: 5 }, (_, index) => ({
    slot: index + 1,
    key: env[`GEMINI_API_KEY_${index + 1}`],
  })).filter((entry) => typeof entry.key === "string" && entry.key.trim());
  if (numbered.length) return numbered;
  return env.GEMINI_API_KEY
    ? [{ slot: "legacy", key: env.GEMINI_API_KEY }]
    : [];
}

// A key saved from the dashboard is tried first, then the Cloudflare Secrets.
async function allGeminiKeys(env) {
  const stored = await loadAiKey(env);
  const web = stored ? [{ slot: "web", key: stored.key, cooldownKey: `web:${stored.updatedAt}` }] : [];
  return [...web, ...geminiSlots(env)];
}

function publicStatus(env, webConfigured) {
  const slots = Array.from({ length: 5 }, (_, index) => {
    const slot = index + 1;
    const configured = Boolean(env[`GEMINI_API_KEY_${slot}`]);
    const until = keyCooldowns.get(String(slot)) || 0;
    return { slot, configured, coolingDown: configured && until > Date.now() };
  });
  const legacyConfigured = !slots.some((item) => item.configured) && Boolean(env.GEMINI_API_KEY);
  return {
    ok: true,
    gemini: slots,
    legacyGeminiConfigured: legacyConfigured,
    openaiConfigured: Boolean(env.OPENAI_API_KEY),
    webKeyConfigured: webConfigured,
    aiEnabled: webConfigured || slots.some((item) => item.configured) || legacyConfigured || Boolean(env.OPENAI_API_KEY),
  };
}

async function callGemini(env, prompt, sysPrompt) {
  const keys = await allGeminiKeys(env);
  const model = env.GEMINI_MODEL || "gemini-3.8-flash";
  let lastStatus = 0;

  for (const entry of keys) {
    const cooldownKey = entry.cooldownKey || String(entry.slot);
    if ((keyCooldowns.get(cooldownKey) || 0) > Date.now()) continue;
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": entry.key,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: sysPrompt }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 4096 },
          }),
          signal: AbortSignal.timeout(25_000),
        }
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        lastStatus = response.status;
        keyCooldowns.set(cooldownKey, Date.now() + KEY_COOLDOWN_MS);
        continue;
      }
      const answer = data?.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
      if (!answer) {
        lastStatus = 502;
        keyCooldowns.set(cooldownKey, Date.now() + KEY_COOLDOWN_MS);
        continue;
      }
      keyCooldowns.delete(cooldownKey);
      return { answer, provider: "gemini", slot: entry.slot };
    } catch {
      lastStatus = 502;
      keyCooldowns.set(cooldownKey, Date.now() + KEY_COOLDOWN_MS);
    }
  }
  return { hasKeys: keys.length > 0, status: lastStatus || 503 };
}

async function callOpenAI(env, prompt, sysPrompt) {
  if (!env.OPENAI_API_KEY) return null;
  const baseUrl = (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const model = env.OPENAI_MODEL || "gpt-4o-mini";
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: sysPrompt },
        { role: "user", content: prompt },
      ],
      temperature: 0.4,
    }),
    signal: AbortSignal.timeout(25_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("OpenAI provider unavailable");
  const answer = data?.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error("OpenAI returned an empty response");
  return answer;
}

export async function onRequestGet({ env }) {
  return Response.json(publicStatus(env, Boolean(await loadAiKey(env))));
}

export async function onRequestPost(context) {
  const { request, env } = context;
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  const prompt = String(body.prompt || "").trim();
  const mode = body.mode === "remote_audit" ? "remote_audit" : "general";
  const autoSaveId = String(body.autoSaveId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 48);

  if (!prompt) return Response.json({ ok: false, error: "Missing 'prompt'" }, { status: 400 });
  if (prompt.length > 20_000) return Response.json({ ok: false, error: "Prompt too large (max 20,000 characters)" }, { status: 413 });

  // Script storage remains admin-only and overwrite-protected.
  let previous = null;
  if (autoSaveId) {
    if (context.data?.authRole !== "admin") {
      return Response.json({ ok: false, error: "autoSaveId requires admin authentication" }, { status: 403 });
    }
    if (env.NEXUS_KV) {
      const existing = await env.NEXUS_KV.get(`script:${autoSaveId}`);
      if (existing !== null) {
        if (body.allowOverwrite !== true) {
          return Response.json({ ok: false, error: `Script '${autoSaveId}' already exists (send allowOverwrite: true)` }, { status: 409 });
        }
        try { previous = JSON.parse(existing); } catch {}
      }
    }
  }

  const sysPrompt = SYSTEM_PROMPTS[mode];
  let answer = "";
  let provider = "";

  try {
    const gemini = await callGemini(env, prompt, sysPrompt);
    if (gemini.answer) {
      answer = gemini.answer;
      provider = "gemini";
    } else if (env.OPENAI_API_KEY) {
      answer = await callOpenAI(env, prompt, sysPrompt);
      provider = "openai";
    } else {
      const noKeys = !gemini.hasKeys;
      return Response.json({
        ok: false,
        error: noKeys
          ? "ยังไม่ได้ตั้งค่า Gemini API Key (ใส่ในแท็บ 3 หรือ Cloudflare Secrets)"
          : `Gemini ใช้ไม่ได้ตอนนี้ (HTTP ${gemini.status}) รอ 1 นาทีแล้วลองใหม่`,
      }, { status: noKeys ? 503 : 502 });
    }

    let savedRawUrl = null;
    let historySaved = null;
    if (autoSaveId && env.NEXUS_KV) {
      const match = answer.match(/```(?:lua|luau)?\n([\s\S]*?)```/i);
      const extractedCode = match ? match[1].trim() : answer;
      const now = Date.now();
      const version = await nextScriptVersion(env, autoSaveId, Number(previous?.version || 0));
      await env.NEXUS_KV.put(
        `script:${autoSaveId}`,
        JSON.stringify({
          id: autoSaveId,
          title: `AI Generated: ${autoSaveId}`,
          placeId: previous?.placeId || "",
          code: extractedCode,
          version,
          updatedAt: now,
        })
      );
      const history = await recordScriptVersion(
        env, autoSaveId, version, extractedCode, "AI auto-save", now
      );
      historySaved = history.saved;
      savedRawUrl = `${new URL(request.url).origin}/raw/${autoSaveId}`;
    }

    return Response.json({
      ok: true, mode, provider, answer, savedRawUrl, historySaved,
      warning: historySaved === false ? "AI script saved to KV, but D1 version history was not updated" : null,
    });
  } catch {
    return Response.json({ ok: false, error: "AI providers are currently unavailable" }, { status: 502 });
  }
}
