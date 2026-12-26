// NEXUS V7 Live Telemetry & Bot Heartbeat (/api/telemetry)

export async function onRequestPost(context) {
  const { request, env } = context;
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const botId = String(body.botId || body.player || "unknown").slice(0, 64);
  const player = String(body.player || botId).slice(0, 64);
  const placeId = String(body.placeId || "").slice(0, 32);
  const status = String(body.status || "ONLINE").slice(0, 40);
  const fps = Number(body.fps || 0);
  const levelInfo = String(body.level || body.levelInfo || "").slice(0, 80);
  const note = String(body.note || "").slice(0, 300);
  const now = Date.now();

  if (env.NEXUS_DB) {
    try {
      await env.NEXUS_DB.prepare(
        `INSERT INTO telemetry_logs (bot_id, player_name, place_id, status, fps, level_info, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(botId, player, placeId, status, fps, levelInfo, note, now)
        .run();

      // Auto-prune old logs beyond 500 rows to keep DB tiny
      await env.NEXUS_DB.prepare(
        `DELETE FROM telemetry_logs WHERE id NOT IN (
           SELECT id FROM telemetry_logs ORDER BY created_at DESC LIMIT 500
         )`
      ).run();

      return Response.json({ ok: true, storage: "d1", timestamp: now });
    } catch (err) {
      return Response.json({ ok: false, error: String(err) }, { status: 500 });
    }
  }

  if (env.NEXUS_KV) {
    const record = { botId, player, placeId, status, fps, levelInfo, note, createdAt: now };
    await env.NEXUS_KV.put(`bot:${botId}`, JSON.stringify(record), { expirationTtl: 86400 });
    return Response.json({ ok: true, storage: "kv", timestamp: now });
  }

  return Response.json({ error: "No KV or D1 bound" }, { status: 500 });
}

export async function onRequestGet(context) {
  const { env } = context;

  if (env.NEXUS_DB) {
    try {
      const logsRes = await env.NEXUS_DB.prepare(
        "SELECT * FROM telemetry_logs ORDER BY created_at DESC LIMIT 50"
      ).all();

      const botsRes = await env.NEXUS_DB.prepare(
        `SELECT t1.* FROM telemetry_logs t1
         INNER JOIN (
           SELECT bot_id, MAX(created_at) AS max_time
           FROM telemetry_logs
           GROUP BY bot_id
         ) t2 ON t1.bot_id = t2.bot_id AND t1.created_at = t2.max_time
         ORDER BY t1.created_at DESC`
      ).all();

      return Response.json({
        ok: true,
        storage: "d1",
        bots: botsRes.results || [],
        logs: logsRes.results || [],
      });
    } catch (err) {
      return Response.json({ ok: false, error: String(err) }, { status: 500 });
    }
  }

  if (env.NEXUS_KV) {
    const list = await env.NEXUS_KV.list({ prefix: "bot:" });
    const bots = [];
    for (const key of list.keys) {
      const raw = await env.NEXUS_KV.get(key.name);
      if (raw) {
        try {
          const b = JSON.parse(raw);
          bots.push({
            bot_id: b.botId,
            player_name: b.player,
            place_id: b.placeId,
            status: b.status,
            fps: b.fps,
            level_info: b.levelInfo,
            note: b.note,
            created_at: b.createdAt,
          });
        } catch {}
      }
    }
    bots.sort((a, b) => b.created_at - a.created_at);
    return Response.json({ ok: true, storage: "kv", bots, logs: bots });
  }

  return Response.json({ error: "No KV or D1 bound" }, { status: 500 });
}
