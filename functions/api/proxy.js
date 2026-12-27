// Authenticated edge proxy. Validate every redirect hop to reduce SSRF exposure.
export function isBlockedHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host === "metadata.google.internal" || host === "metadata.google") return true;

  // IPv4 literals, including loopback, link-local, private, multicast and reserved ranges.
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const [a, b, c] = parts.map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113);
  }

  // IPv6 literals are rejected entirely: this avoids alternate encodings of
  // loopback, link-local, unique-local and IPv4-mapped private addresses.
  if (host.includes(":")) return true;
  return false;
}

function validateTarget(value) {
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
      isBlockedHost(parsed.hostname)) return null;
  return parsed;
}

export async function onRequestGet(context) {
  const { request } = context;
  const input = new URL(request.url).searchParams.get("url");
  if (!input) return Response.json({ error: "Missing ?url= parameter" }, { status: 400 });

  let target = validateTarget(input);
  if (!target) return Response.json({ error: "Blocked or invalid target URL" }, { status: 403 });

  try {
    let upstream;
    for (let redirects = 0; redirects <= 3; redirects++) {
      upstream = await fetch(target.toString(), {
        headers: { "User-Agent": "NEXUS-V7-EdgeProxy/2.0", Accept: "*/*" },
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
      const location = upstream.headers.get("Location");
      if (!location || redirects === 3) return Response.json({ error: "Redirect limit exceeded" }, { status: 502 });
      target = validateTarget(new URL(location, target).toString());
      if (!target) return Response.json({ error: "Blocked redirect target" }, { status: 403 });
    }

    const body = await upstream.text();
    return Response.json({
      ok: upstream.ok,
      status: upstream.status,
      contentType: upstream.headers.get("Content-Type") || "text/plain",
      url: target.toString(),
      body: body.slice(0, 250000),
    });
  } catch {
    return Response.json({ ok: false, error: "Upstream request failed" }, { status: 502 });
  }
}
