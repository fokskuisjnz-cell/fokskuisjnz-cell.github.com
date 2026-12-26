// NEXUS V7 Edge CORS Proxy (/api/proxy?url=...)

function isBlockedHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".local")) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(h)) return true;
  return false;
}

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);
  const target = url.searchParams.get("url");

  if (!target) {
    return Response.json({ error: "Missing ?url= parameter" }, { status: 400 });
  }

  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    return Response.json({ error: "Invalid URL format" }, { status: 400 });
  }

  if (!["http:", "https:"].includes(targetUrl.protocol) || isBlockedHost(targetUrl.hostname)) {
    return Response.json({ error: "Blocked target URL" }, { status: 403 });
  }

  try {
    const upstream = await fetch(targetUrl.toString(), {
      headers: {
        "User-Agent": "NEXUS-V7-EdgeProxy/1.0",
        Accept: "*/*",
      },
      redirect: "follow",
    });

    const text = await upstream.text();
    return Response.json({
      ok: upstream.ok,
      status: upstream.status,
      contentType: upstream.headers.get("Content-Type") || "text/plain",
      url: targetUrl.toString(),
      body: text.slice(0, 250000), // cap at 250KB for browser safety
    });
  } catch (err) {
    return Response.json({ ok: false, error: String(err) }, { status: 502 });
  }
}
