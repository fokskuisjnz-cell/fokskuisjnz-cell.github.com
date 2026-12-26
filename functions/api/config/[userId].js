// NEXUS V7 Cloud Config Sync (/api/config/[userId])
// Keeps Delta settings synced in the cloud so reinstalls never wipe bot config

function cleanUser(u) {
  return String(u || "default").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "default";
}

export async function onRequestGet(context) {
  const { params, env } = context;
  const userId = cleanUser(params.userId);

  if (env.NEXUS_DB) {
    try {
      const row = await env.NEXUS_DB.prepare(
        "SELECT config_json, updated_at FROM bot_configs WHERE user_id = ?"
      )
        .bind(userId)
        .first();
      if (!row) {
        return Response.json({ ok: true, userId, config: {}, updatedAt: 0 });
      }
      return Response.json({
        ok: true,
        userId,
        config: JSON.parse(row.config_json),
        updatedAt: row.updated_at,
      });
    } catch (err) {
      return Response.json({ ok: false, error: String(err) }, { status: 500 });
    }
  }

  if (env.NEXUS_KV) {
    const raw = await env.NEXUS_KV.get(`cfg:${userId}`);
    if (!raw) return Response.json({ ok: true, userId, config: {}, updatedAt: 0 });
    const parsed = JSON.parse(raw);
    return Response.json({ ok: true, userId, ...parsed });
  }

  return Response.json({ error: "No KV or D1 bound" }, { status: 500 });
}

export async function onRequestPost(context) {
  const { params, request, env } = context;
  const userId = cleanUser(params.userId);

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const configObj = body.config && typeof body.config === "object" ? body.config : body;
  const jsonStr = JSON.stringify(configObj);
  const now = Date.now();

  if (env.NEXUS_DB) {
    try {
      await env.NEXUS_DB.prepare(
        `INSERT INTO bot_configs (user_id, config_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`
      )
        .bind(userId, jsonStr, now)
        .run();
      return Response.json({ ok: true, storage: "d1", userId, updatedAt: now });
    } catch (err) {
      return Response.json({ ok: false, error: String(err) }, { status: 500 });
    }
  }

  if (env.NEXUS_KV) {
    await env.NEXUS_KV.put(`cfg:${userId}`, JSON.stringify({ config: configObj, updatedAt: now }));
    return Response.json({ ok: true, storage: "kv", userId, updatedAt: now });
  }

  return Response.json({ error: "No KV or D1 bound" }, { status: 500 });
}
