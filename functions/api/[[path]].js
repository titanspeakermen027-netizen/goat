// Cloudflare Pages Function: يخدم كل مسارات /api/*  — التخزين في KV (binding اسمه DATA)
const J = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json;charset=utf-8", ...h } });
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async t => hex(await crypto.subtle.digest("SHA-256", enc.encode(t)));
const hmac = async (key, msg) => {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
};
const rid = () => crypto.randomUUID().slice(0, 8);
const getCfg = async env => (await env.DATA.get("config", "json")) || { categories: [], candidates: [], endDate: null };
const putCfg = (env, c) => env.DATA.put("config", JSON.stringify(c));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

async function totals(env, cfg) {
  const out = {};
  for (const cat of cfg.categories) {
    let cursor;
    do {
      const r = await env.DATA.list({ prefix: `v:${cat.id}:`, cursor });
      for (const k of r.keys) { const c = k.metadata && k.metadata.c; if (c) out[c] = (out[c] || 0) + 1; }
      cursor = r.list_complete ? undefined : r.cursor;
    } while (cursor);
  }
  return out;
}

async function isAdmin(req, env) {
  const t = (req.headers.get("authorization") || "").replace("Bearer ", "");
  const [exp, sig] = t.split(".");
  if (!exp || !sig || +exp < Date.now() || !env.ADMIN_PASSWORD) return false;
  return sig === await hmac(env.ADMIN_PASSWORD, "adm." + exp);
}

export async function onRequest({ request: req, env, waitUntil }) {
    const url = new URL(req.url), p = url.pathname, m = req.method;
    const cache = caches.default, ck = new Request(url.origin + "/api/data");
    const body = async () => req.json().catch(() => ({}));

    // ---------- عام ----------
    if (p === "/api/data" && m === "GET") {
      const hit = await cache.match(ck); if (hit) return hit;
      const cfg = await getCfg(env), t = await totals(env, cfg);
      const res = J({
        endDate: cfg.endDate, categories: cfg.categories,
        candidates: cfg.candidates.map(c => ({ id: c.id, catId: c.catId, name: c.name, tag: c.tag, photo: c.v ? `/api/photo/${c.id}?v=${c.v}` : "", total: t[c.id] || 0 }))
      }, 200, { "cache-control": "public, max-age=30" });
      waitUntil(cache.put(ck, res.clone())); return res;
    }
    if (p.startsWith("/api/photo/") && m === "GET") {
      const b64 = await env.DATA.get("photo:" + p.split("/").pop());
      if (!b64) return new Response("not found", { status: 404 });
      return new Response(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
    }
    if (p === "/api/vote" && m === "POST") {
      const { candidateId, email, deviceId } = await body();
      const cfg = await getCfg(env), cand = cfg.candidates.find(c => c.id === candidateId);
      if (!cand || !EMAIL.test(email || "") || !deviceId) return J({ error: "bad" }, 400);
      if (cfg.endDate && Date.now() > Date.parse(cfg.endDate)) return J({ error: "ended" }, 403);
      const salt = env.SALT || env.ADMIN_PASSWORD || "x";
      const vk = `v:${cand.catId}:${await sha(salt + email.trim().toLowerCase())}`;
      const dk = `d:${cand.catId}:${await sha(salt + deviceId)}`;
      const [a, b] = await Promise.all([env.DATA.get(vk), env.DATA.get(dk)]);
      if (a || b) return J({ error: "dup" }, 409);
      await Promise.all([env.DATA.put(vk, "1", { metadata: { c: cand.id } }), env.DATA.put(dk, "1")]);
      return J({ ok: true });
    }

    // ---------- الإدارة ----------
    if (p === "/api/admin/login" && m === "POST") {
      const { password } = await body();
      if (!env.ADMIN_PASSWORD || await sha(password || "") !== await sha(env.ADMIN_PASSWORD)) { await new Promise(r => setTimeout(r, 800)); return J({ error: "bad" }, 401); }
      const exp = Date.now() + 12 * 3600e3;
      return J({ token: exp + "." + await hmac(env.ADMIN_PASSWORD, "adm." + exp) });
    }
    if (!p.startsWith("/api/admin/")) return J({ error: "not found" }, 404);
    if (!await isAdmin(req, env)) return J({ error: "auth" }, 401);

    const cfg = await getCfg(env), purge = () => cache.delete(ck);
    const photoOk = s => typeof s === "string" && /^data:image\/jpeg;base64,/.test(s) && s.length < 200000;
    const parts = p.split("/"); // ["", "api", "admin", kind, id?, sub?]
    const kind = parts[3], id = parts[4];

    if (kind === "settings" && m === "PUT") { const { endDate } = await body(); cfg.endDate = endDate || null; }
    else if (kind === "category" && m === "POST") { const { name } = await body(); if (!name) return J({ error: "bad" }, 400); cfg.categories.push({ id: rid(), name: String(name).slice(0, 80) }); }
    else if (kind === "category" && m === "DELETE") { cfg.categories = cfg.categories.filter(c => c.id !== id); cfg.candidates = cfg.candidates.filter(c => c.catId !== id); }
    else if (kind === "candidate" && m === "POST") {
      const { catId, name, tag, photo } = await body();
      if (!name || !cfg.categories.find(c => c.id === catId)) return J({ error: "bad" }, 400);
      const c = { id: rid(), catId, name: String(name).slice(0, 80), tag: String(tag || "").slice(0, 80), v: 0 };
      if (photo) { if (!photoOk(photo)) return J({ error: "photo" }, 400); await env.DATA.put("photo:" + c.id, photo.split(",")[1]); c.v = Date.now(); }
      cfg.candidates.push(c);
    }
    else if (kind === "candidate" && parts[5] === "photo" && m === "PUT") {
      const { photo } = await body(), c = cfg.candidates.find(x => x.id === id);
      if (!c || !photoOk(photo)) return J({ error: "bad" }, 400);
      await env.DATA.put("photo:" + id, photo.split(",")[1]); c.v = Date.now();
    }
    else if (kind === "candidate" && m === "DELETE") { cfg.candidates = cfg.candidates.filter(c => c.id !== id); await env.DATA.delete("photo:" + id); }
    else return J({ error: "not found" }, 404);

    await putCfg(env, cfg); await purge();
    return J({ ok: true });
}
