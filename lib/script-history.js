// Shared version calculation for script snapshots stored in KV and D1.
export async function nextScriptVersion(env, scriptId, currentKvVersion = 0) {
  let historyVersion = 0;
  if (env.NEXUS_DB) {
    const row = await env.NEXUS_DB.prepare(
      "SELECT COALESCE(MAX(version_num), 0) AS max_version FROM script_versions WHERE script_id = ?"
    ).bind(scriptId).first();
    historyVersion = Number(row?.max_version || 0);
  }
  return Math.max(historyVersion, Number(currentKvVersion) || 0) + 1;
}

export async function recordScriptVersion(env, scriptId, version, code, note, createdAt) {
  if (!env.NEXUS_DB) return { saved: false, reason: "d1_unavailable" };
  try {
    await env.NEXUS_DB.prepare(
      "INSERT INTO script_versions (script_id, version_num, code, note, created_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(scriptId, version, code, note, createdAt).run();
    return { saved: true };
  } catch {
    // Keep the KV script available; surface the history gap to the dashboard.
    return { saved: false, reason: "d1_write_failed" };
  }
}
