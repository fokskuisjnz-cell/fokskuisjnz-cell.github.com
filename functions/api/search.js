// NEXUS V7 Parallel Edge Meta-Search (/api/search?q=...)

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();

  if (!q) {
    return Response.json({ error: "Missing ?q= query" }, { status: 400 });
  }

  const tasks = [
    // 1) ScriptBlox public script search
    fetch(`https://scriptblox.com/api/script/search?q=${encodeURIComponent(q)}&max=10`, {
      headers: { "User-Agent": "NEXUS-V7-Search" },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const list = data?.result?.scripts || [];
        return list.map((s) => ({
          source: "ScriptBlox",
          title: s.title,
          game: s.game?.name || "Universal",
          verified: Boolean(s.verified),
          url: `https://scriptblox.com/script/${s.slug}`,
          snippet: s.script ? String(s.script).slice(0, 260) : "",
        }));
      })
      .catch(() => []),

    // 2) GitHub repositories search (Luau / Roblox scripts)
    fetch(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(q + " roblox lua")}&sort=stars&per_page=8`,
      {
        headers: {
          "User-Agent": "NEXUS-V7-Search",
          Accept: "application/vnd.github+json",
        },
      }
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const list = data?.items || [];
        return list.map((r) => ({
          source: "GitHub",
          title: r.full_name,
          game: `★ ${r.stargazers_count}`,
          verified: r.stargazers_count > 10,
          url: r.html_url,
          snippet: r.description || "No description",
        }));
      })
      .catch(() => []),
  ];

  const settled = await Promise.all(tasks);
  const results = settled.flat();

  return Response.json({
    ok: true,
    query: q,
    count: results.length,
    results,
  });
}
