import { nextScriptVersion, recordScriptVersion } from "../../lib/script-history.js";

// NEXUS V7 Script Manager API (CRUD + Rollback Versioning)

function sanitizeId(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 48);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.NEXUS_KV) {
    return Response.json({ error: "NEXUS_KV not bound" }, { status: 500 });
  }

  const url = new URL(request.url);
  const id = url.searchParams.get("id");

  if (id) {
    const cleanId = sanitizeId(id);
    const raw = await env.NEXUS_KV.get(`script:${cleanId}`);
    if (!raw) return Response.json({ error: "Not found" }, { status: 404 });
    const data = JSON.parse(raw);

    // Fetch version history if D1 is bound
    let versions = [];
    if (env.NEXUS_DB) {
      try {
        const res = await env.NEXUS_DB.prepare(
          "SELECT id, version_num, note, created_at FROM script_versions WHERE script_id = ? ORDER BY version_num DESC LIMIT 10"
        )
          .bind(cleanId)
          .all();
        versions = res.results || [];
      } catch {}
    }

    return Response.json({ ok: true, script: data, versions });
  }

  const list = await env.NEXUS_KV.list({ prefix: "script:" });
  const items = [];
  for (const key of list.keys) {
    const raw = await env.NEXUS_KV.get(key.name);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      items.push({
        id: parsed.id,
        title: parsed.title || parsed.id,
        placeId: parsed.placeId || "",
        updatedAt: parsed.updatedAt || 0,
        size: (parsed.code || "").length,
        version: parsed.version || 1,
      });
    } catch {}
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return Response.json({ ok: true, scripts: items });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.NEXUS_KV) {
    return Response.json({ error: "NEXUS_KV not bound" }, { status: 500 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const id = sanitizeId(body.id);
  const code = String(body.code || "");
  if (!id || !code.trim()) {
    return Response.json({ error: "Both 'id' and 'code' are required" }, { status: 400 });
  }

  // Use the highest known version from D1 or the current KV record.
  let currentKvVersion = 0;
  const existingRaw = await env.NEXUS_KV.get(`script:${id}`);
  if (existingRaw) {
    try {
      const previous = JSON.parse(existingRaw);
      currentKvVersion = Number(previous.version || 0);
    } catch {}
  }
  let nextVersion;
  try {
    nextVersion = await nextScriptVersion(env, id, currentKvVersion);
  } catch {
    return Response.json({ ok: false, error: "Unable to read script version history" }, { status: 503 });
  }

  const now = Date.now();
  const payload = {
    id,
    title: String(body.title || id).slice(0, 80),
    placeId: String(body.placeId || "").replace(/[^0-9]/g, ""),
    code,
    version: nextVersion,
    updatedAt: now,
  };

  await env.NEXUS_KV.put(`script:${id}`, JSON.stringify(payload));

  const history = await recordScriptVersion(
    env, id, nextVersion, code, String(body.note || `v${nextVersion}`), now
  );

  const origin = new URL(request.url).origin;
  return Response.json({
    ok: true,
    id,
    version: nextVersion,
    historySaved: history.saved,
    warning: history.saved ? null : "Script saved to KV, but D1 version history was not updated",
    rawUrl: `${origin}/raw/${id}`,
  });
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  if (!env.NEXUS_KV) {
    return Response.json({ error: "NEXUS_KV not bound" }, { status: 500 });
  }

  const url = new URL(request.url);
  const id = sanitizeId(url.searchParams.get("id"));
  if (!id) {
    return Response.json({ error: "Missing id parameter" }, { status: 400 });
  }

  await env.NEXUS_KV.delete(`script:${id}`);
  return Response.json({ ok: true, deleted: id });
}
