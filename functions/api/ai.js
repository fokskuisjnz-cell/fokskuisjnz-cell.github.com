// NEXUS V7 AI Gateway & Remote Spy -> Luau Auto-Generator (/api/ai)
// Keeps GEMINI_API_KEY / OPENAI_API_KEY hidden on Cloudflare Edge

const SYSTEM_PROMPTS = {
  general:
    "You are NEXUS V7, an expert Roblox Luau engineer specializing in high-performance, mobile-safe (Delta Executor) Luau scripting, --!optimize 2, clean UI hubs, and anti-stuck farming architecture. Reply concisely in Thai with clean Luau code blocks.",
  remote_audit:
    "You are NEXUS V7 Remote Security Auditor & Auto-Generator. Analyze the provided RemoteEvent/RemoteFunction capture logs, identify missing sanity checks (distance, cooldown, parameter validation), and generate a clean, optimized Delta-compatible Luau script (with pcall protection, task.wait throttling, and Mobile Mini Hub toggle). Explain findings briefly in Thai, followed by complete runnable Luau code.",
};

export async function onRequestPost(context) {
  const { request, env } = context;

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const prompt = String(body.prompt || "").trim();
  const mode = body.mode === "remote_audit" ? "remote_audit" : "general";
  const autoSaveId = String(body.autoSaveId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");

  if (!prompt) {
    return Response.json({ error: "Missing 'prompt'" }, { status: 400 });
  }

  // Writing to the script store is admin-only, and never overwrites by accident
  let previous = null;
  if (autoSaveId) {
    if (context.data?.authRole !== "admin") {
      return Response.json({ ok: false, error: "autoSaveId requires admin (NEXUS_PIN)" }, { status: 403 });
    }
    if (env.NEXUS_KV) {
      const existing = await env.NEXUS_KV.get(`script:${autoSaveId}`);
      if (existing !== null) {
        if (body.allowOverwrite !== true) {
          return Response.json(
            { ok: false, error: `Script '${autoSaveId}' already exists (send allowOverwrite: true)` },
            { status: 409 }
          );
        }
        try {
          previous = JSON.parse(existing);
        } catch {}
      }
    }
  }

  const sysPrompt = SYSTEM_PROMPTS[mode];
  let answer = "";

  try {
    if (env.GEMINI_API_KEY) {
      const model = env.GEMINI_MODEL || "gemini-2.5-flash";
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: sysPrompt }] },
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 4096 },
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        return Response.json(
          { ok: false, error: data?.error?.message || "Gemini API error" },
          { status: 502 }
        );
      }
      answer = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
    } else if (env.OPENAI_API_KEY) {
      const baseUrl = (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
      const model = env.OPENAI_MODEL || "gpt-4o-mini";
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: sysPrompt },
            { role: "user", content: prompt },
          ],
          temperature: 0.4,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        return Response.json(
          { ok: false, error: data?.error?.message || "OpenAI API error" },
          { status: 502 }
        );
      }
      answer = data?.choices?.[0]?.message?.content || "";
    } else {
      return Response.json(
        {
          ok: false,
          error: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY หรือ OPENAI_API_KEY ใน Cloudflare Environment Variables",
        },
        { status: 400 }
      );
    }

    // Optional: Auto-extract first Luau code block and save straight to /raw/[autoSaveId]
    let savedRawUrl = null;
    if (autoSaveId && env.NEXUS_KV) {
      const match = answer.match(/```(?:lua|luau)?\n([\s\S]*?)```/i);
      const extractedCode = match ? match[1].trim() : answer;
      await env.NEXUS_KV.put(
        `script:${autoSaveId}`,
        JSON.stringify({
          id: autoSaveId,
          title: `AI Generated: ${autoSaveId}`,
          placeId: previous?.placeId || "",
          code: extractedCode,
          version: (previous?.version || 0) + 1,
          updatedAt: Date.now(),
        })
      );
      savedRawUrl = `${new URL(request.url).origin}/raw/${autoSaveId}`;
    }

    return Response.json({
      ok: true,
      mode,
      answer,
      savedRawUrl,
    });
  } catch (err) {
    return Response.json({ ok: false, error: String(err) }, { status: 502 });
  }
}
