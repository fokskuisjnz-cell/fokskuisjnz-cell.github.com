// PIN/key brute-force protection. D1 errors fail closed rather than disabling the limit.
export const MAX = 10;
export const WINDOW_MS = 15 * 60 * 1000;

const ipOf = (request) => (request.headers.get("CF-Connecting-IP") || "unknown").slice(0, 64);

export async function isBlocked(env, request) {
  if (!env.NEXUS_DB) return true;
  try {
    const row = await env.NEXUS_DB.prepare(
      "SELECT COUNT(*) AS n FROM auth_failures WHERE ip = ? AND at > ?"
    ).bind(ipOf(request), Date.now() - WINDOW_MS).first();
    return (row?.n || 0) >= MAX;
  } catch {
    return true;
  }
}

export async function recordFailure(env, request) {
  if (!env.NEXUS_DB) return;
  const now = Date.now();
  try {
    await env.NEXUS_DB.prepare(
      "INSERT INTO auth_failures (ip, at) VALUES (?, ?)"
    ).bind(ipOf(request), now).run();
    // Rows older than the window can no longer block anyone, so they are safe to drop.
    await env.NEXUS_DB.prepare("DELETE FROM auth_failures WHERE at <= ?")
      .bind(now - WINDOW_MS).run();
  } catch {
    // A subsequent isBlocked() fails closed if D1 is unavailable.
  }
}
