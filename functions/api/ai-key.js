// Admin-only management of the web-entered Gemini key. The key is write-only.
import { deleteAiKey, loadAiKey, saveAiKey } from "../../lib/ai-key.js";

const reply = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function guard({ data, env }) {
  if (data?.authRole !== "admin") return reply({ ok: false, error: "ต้องใส่ NEXUS_PIN ก่อน" }, 403);
  if (!env.NEXUS_KV) return reply({ ok: false, error: "NEXUS_KV not bound" }, 500);
  return null;
}

export async function onRequestGet(context) {
  const denied = guard(context);
  if (denied) return denied;
  const stored = await loadAiKey(context.env);
  return reply({ ok: true, configured: Boolean(stored), updatedAt: stored?.updatedAt || null });
}

export async function onRequestPost(context) {
  const denied = guard(context);
  if (denied) return denied;
  let body;
  try { body = await context.request.json(); }
  catch { return reply({ ok: false, error: "Invalid JSON body" }, 400); }
  const apiKey = String(body?.apiKey || "").trim();
  if (!/^[A-Za-z0-9._-]{20,256}$/.test(apiKey)) {
    return reply({ ok: false, error: "รูปแบบคีย์ไม่ถูกต้อง ตรวจว่าก๊อปมาครบและไม่มีช่องว่าง" }, 400);
  }

  // Check with Google first so a bad paste does not replace a working key.
  let status = 0;
  try {
    const check = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    status = check.status;
  } catch {}
  if ([400, 401, 403].includes(status)) {
    return reply({ ok: false, error: `Google ไม่รับคีย์นี้ (HTTP ${status}) ยังไม่ได้บันทึก` }, 400);
  }

  const updatedAt = await saveAiKey(context.env, apiKey);
  return reply({ ok: true, configured: true, verified: status === 200, updatedAt });
}

export async function onRequestDelete(context) {
  const denied = guard(context);
  if (denied) return denied;
  await deleteAiKey(context.env);
  return reply({ ok: true, configured: false });
}
