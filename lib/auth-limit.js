// จำกัดการเดา PIN/คีย์: ผิดครบ MAX ครั้งใน WINDOW ต่อ IP จะถูกพัก
// ใช้ D1 (โควตาเขียนสูงกว่า KV) ถ้า D1 ไม่พร้อมจะไม่จำกัด เพื่อไม่ให้ล็อกตัวเองออก
export const MAX = 10;
export const WINDOW_MS = 15 * 60 * 1000;

const ipOf = (request) => request.headers.get("CF-Connecting-IP") || "unknown";

export async function isBlocked(env, request) {
  if (!env.NEXUS_DB) return false;
  try {
    const row = await env.NEXUS_DB.prepare(
      "SELECT COUNT(*) AS n FROM auth_failures WHERE ip = ? AND at > ?"
    )
      .bind(ipOf(request), Date.now() - WINDOW_MS)
      .first();
    return (row?.n || 0) >= MAX;
  } catch {
    return false;
  }
}

export async function recordFailure(env, request) {
  if (!env.NEXUS_DB) return;
  try {
    const now = Date.now();
    await env.NEXUS_DB.prepare("DELETE FROM auth_failures WHERE at <= ?").bind(now - WINDOW_MS).run();
    await env.NEXUS_DB.prepare("INSERT INTO auth_failures (ip, at) VALUES (?, ?)")
      .bind(ipOf(request), now)
      .run();
  } catch {}
}
