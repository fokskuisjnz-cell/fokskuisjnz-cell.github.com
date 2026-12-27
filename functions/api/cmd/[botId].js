// NEXUS V7 Two-Way Command Queue (/api/cmd/[botId])
// Uses D1 (high write quota) with automatic KV fallback so it works out-of-the-box

function cleanBotId(id) {
  return String(id || "all").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "all";
}

// Delta polls GET /api/cmd/<botId> every 5-10s to fetch pending commands
export async function onRequestGet(context) {
  const { params, env } = context;
  const botId = cleanBotId(params.botId);

  if (env.NEXUS_DB) {
    try {
      const res = await env.NEXUS_DB.prepare(
        `SELECT id, bot_id, action, payload, created_at
         FROM bot_commands
         WHERE (bot_id = ? OR bot_id = 'all') AND delivered = 0
         ORDER BY created_at ASC LIMIT 10`
      )
        .bind(botId)
        .all();

      const commands = res.results || [];
      if (commands.length > 0) {
        // Mark targeted bot commands as delivered; keep 'all' commands alive for 30s
        const now = Date.now();
        for (const cmd of commands) {
          if (cmd.bot_id === botId || now - cmd.created_at > 30000) {
            await env.NEXUS_DB.prepare("UPDATE bot_commands SET delivered = 1 WHERE id = ?")
              .bind(cmd.id)
              .run();
          }
        }
      }

      return Response.json({
        ok: true,
        storage: "d1",
        botId,
        commands: commands.map((c) => ({
          id: c.id,
          action: c.action,
          payload: c.payload || "",
          createdAt: c.created_at,
        })),
      });
    } catch (err) {
      return Response.json({ ok: false, error: String(err) }, { status: 500 });
    }
  }

  // Fallback to KV if D1 is not yet bound
  if (env.NEXUS_KV) {
    const key = `cmd:${botId}`;
    const raw = await env.NEXUS_KV.get(key);
    const allRaw = botId !== "all" ? await env.NEXUS_KV.get("cmd:all") : null;

    const commands = [];
    if (raw) {
      try {
        commands.push(...JSON.parse(raw));
      } catch {}
      await env.NEXUS_KV.delete(key);
    }
    if (allRaw) {
      try {
        const allCmds = JSON.parse(allRaw);
        const fresh = allCmds.filter((c) => Date.now() - c.createdAt < 25000);
        commands.push(...fresh);
      } catch {}
    }

    return Response.json({ ok: true, storage: "kv", botId, commands });
  }

  return Response.json({ error: "No KV or D1 bound" }, { status: 500 });
}

// Web Dashboard sends POST /api/cmd/<botId> to enqueue command
export async function onRequestPost(context) {
  const { params, request, env } = context;
  const botId = cleanBotId(params.botId);

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const action = String(body.action || "").trim();
  const payload = typeof body.payload === "string" ? body.payload : JSON.stringify(body.payload || "");
  const allowedActions = new Set(["hop", "pause", "resume", "reload", "kill"]);
  if (!allowedActions.has(action)) {
    return Response.json({ error: "Unsupported command action" }, { status: 400 });
  }
  if (payload.length > 2048) {
    return Response.json({ error: "Payload too large" }, { status: 413 });
  }

  const now = Date.now();

  if (env.NEXUS_DB) {
    try {
      await env.NEXUS_DB.prepare(
        "INSERT INTO bot_commands (bot_id, action, payload, delivered, created_at) VALUES (?, ?, ?, 0, ?)"
      )
        .bind(botId, action, payload, now)
        .run();
      return Response.json({ ok: true, storage: "d1", botId, action, createdAt: now });
    } catch (err) {
      return Response.json({ ok: false, error: String(err) }, { status: 500 });
    }
  }

  if (env.NEXUS_KV) {
    const key = `cmd:${botId}`;
    const existingRaw = await env.NEXUS_KV.get(key);
    let queue = [];
    if (existingRaw) {
      try {
        queue = JSON.parse(existingRaw);
      } catch {}
    }
    queue.push({ id: now, action, payload, createdAt: now });
    // Keep queue compact
    queue = queue.slice(-10);
    await env.NEXUS_KV.put(key, JSON.stringify(queue), { expirationTtl: 300 });
    return Response.json({ ok: true, storage: "kv", botId, action, createdAt: now });
  }

  return Response.json({ error: "No KV or D1 bound" }, { status: 500 });
}
