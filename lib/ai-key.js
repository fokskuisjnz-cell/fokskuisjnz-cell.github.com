// Gemini key entered from the web dashboard. Stored in KV encrypted with AES-GCM,
// with the encryption key derived from NEXUS_PIN (changing the PIN invalidates it).
const KV_KEY = "secret:gemini_api_key";
const enc = new TextEncoder();
const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function cipherKey(env, salt) {
  const base = await crypto.subtle.importKey("raw", enc.encode(env.NEXUS_PIN), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: enc.encode("nexus-ai-key") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
  );
}

export async function saveAiKey(env, apiKey) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cipherKey(env, salt), enc.encode(apiKey));
  const record = { salt: toB64(salt), iv: toB64(iv), data: toB64(data), updatedAt: Date.now() };
  await env.NEXUS_KV.put(KV_KEY, JSON.stringify(record));
  return record.updatedAt;
}

// Returns { key, updatedAt } or null. Never send `key` back to the browser.
export async function loadAiKey(env) {
  if (!env.NEXUS_KV || !env.NEXUS_PIN) return null;
  try {
    const record = JSON.parse(await env.NEXUS_KV.get(KV_KEY));
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(record.iv) },
      await cipherKey(env, fromB64(record.salt)), fromB64(record.data)
    );
    return { key: new TextDecoder().decode(plain), updatedAt: record.updatedAt };
  } catch {
    return null;
  }
}

export async function deleteAiKey(env) {
  await env.NEXUS_KV.delete(KV_KEY);
}
