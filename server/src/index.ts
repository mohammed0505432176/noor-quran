// Neon Function "noor": the whole backend of نور الحياة.
//   POST /auth/guest            -> new guest account (per device), returns tokens
//   POST /auth/refresh          -> {refresh_token} -> new tokens
//   GET  /auth/google/start     -> ?redirect_to=…  (Google sign-in; returns to the app with #access_token=…)
//   GET  /auth/google/callback  -> Google redirect target
//   GET  /auth/me               -> the signed-in account
//   GET  /progress, PUT /progress -> the account's synced progress snapshot
//   POST /  {action: chat|transcribe|tajweed|status|family, …} -> AI and family circles (same shape as the old noor-ai)
// The URL is public, so every data route checks our own HS256 JWT (issued here, signed with JWT_SECRET).
import pg from "pg";
import { attachDatabasePool } from "@neon/functions";
import { SignJWT, jwtVerify } from "jose";
import { CORS, json, chat, transcribe, tajweed, providerStatus, MAX_AUDIO_B64 } from "./ai.ts";
import { makeGrounding } from "./sources.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);
const q = (text: string, params: unknown[] = []) => pool.query(text, params);
const ground = makeGrounding(q);

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET ?? "");
const ISS = "noor";
const ACCESS_TTL = 3600; // 1 hour
const REFRESH_TTL = 60 * 60 * 24 * 365; // 1 year
const GOOGLE_ID = (process.env.GOOGLE_CLIENT_ID ?? "").trim();
const GOOGLE_SECRET = (process.env.GOOGLE_CLIENT_SECRET ?? "").trim();
const SELF = process.env.NEON_BRANCH_ID && process.env.NEON_FUNCTION_HOST_SUFFIX
  ? `https://${process.env.NEON_BRANCH_ID}-noor${process.env.NEON_FUNCTION_HOST_SUFFIX}` : "";

// ---------- tokens ----------
type Claims = { sub: string; kind: "guest" | "google"; typ: "access" | "refresh" };
async function sign(c: Claims, ttl: number) {
  return new SignJWT({ kind: c.kind, typ: c.typ, is_anonymous: c.kind === "guest" })
    .setProtectedHeader({ alg: "HS256" }).setIssuer(ISS).setSubject(c.sub)
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + ttl).sign(SECRET);
}
async function tokens(sub: string, kind: Claims["kind"]) {
  const [access_token, refresh_token] = await Promise.all([
    sign({ sub, kind, typ: "access" }, ACCESS_TTL), sign({ sub, kind, typ: "refresh" }, REFRESH_TTL),
  ]);
  return { access_token, refresh_token, expires_in: ACCESS_TTL, expires_at: Math.floor(Date.now() / 1000) + ACCESS_TTL };
}
async function verify(token: string, typ: Claims["typ"]): Promise<Claims | null> {
  try {
    const { payload } = await jwtVerify(token, SECRET, { issuer: ISS, algorithms: ["HS256"] });
    if (payload.typ !== typ || typeof payload.sub !== "string") return null;
    return { sub: payload.sub, kind: payload.kind === "google" ? "google" : "guest", typ };
  } catch { return null; }
}
async function caller(req: Request): Promise<Claims | null> {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? verify(h.slice(7).trim(), "access") : null;
}
const randomId = (n = 16) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

// ---------- usage limits (per account, per network, global) ----------
const DAILY: Record<string, number> = { chat: 200, transcribe: 3000, tajweed: 40, status: 500, family: 400 };
const IP_DAILY: Record<string, number> = { chat: 600, transcribe: 9000, tajweed: 120, status: 1500, family: 1500 };
const GLOBAL_DAILY: Record<string, number> = { chat: 4000, transcribe: 60000, tajweed: 600, status: 20000, family: 20000 };
const GUEST_IP_DAILY = 30, GUEST_GLOBAL_DAILY = 5000; // new guest accounts per network / overall per day
const localUse = new Map<string, number>();
async function bump(uid: string, action: string, cost = 1): Promise<number> {
  try {
    const r = await q(
      `insert into noor_usage (uid, day, action, n) values ($1, current_date, $2, $3)
       on conflict (uid, day, action) do update set n = noor_usage.n + excluded.n returning n`, [uid, action, cost]);
    return Number(r.rows[0]?.n) || 0;
  } catch {
    // accounting down: per-isolate counter, never fail open
    const k = new Date().toISOString().slice(0, 10) + "|" + uid + "|" + action;
    const v = (localUse.get(k) ?? 0) + cost;
    localUse.set(k, v);
    if (localUse.size > 20000) localUse.clear();
    return v;
  }
}
async function ipKey(req: Request): Promise<string> {
  const ip = (req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ?? (req.headers.get("x-forwarded-for") ?? "").split(",")[0]).trim() || "unknown";
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("noor-ip:" + ip)));
  return "ip:" + Array.from(h.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}
const hits = new Map<string, number[]>();
function burst(uid: string, action: string): boolean {
  const max = action === "transcribe" ? 120 : action === "tajweed" ? 6 : action === "family" ? 20 : 30, win = 60_000;
  const k = uid + "|" + action, now = Date.now();
  const arr = (hits.get(k) ?? []).filter((t) => now - t < win);
  arr.push(now); hits.set(k, arr);
  if (hits.size > 5000) { let n = 0; for (const key of hits.keys()) { hits.delete(key); if (++n >= 1000) break; } }
  return arr.length > max;
}
/** null when allowed, otherwise the 429 response. */
async function limit(req: Request, uid: string, action: string, cost = 1): Promise<Response | null> {
  if (burst(uid, action)) return json(429, { error: "rate_limited", retry: 60 });
  const used = await bump(uid, action, cost);
  if (used > DAILY[action]) return json(429, { error: "daily_limit", limit: DAILY[action] });
  const [ipUsed, allUsed] = await Promise.all([ipKey(req).then((k) => bump(k, action, cost)), bump("all", action, cost)]);
  if (ipUsed > IP_DAILY[action]) return json(429, { error: "daily_limit", limit: DAILY[action] });
  if (allUsed > GLOBAL_DAILY[action]) return json(429, { error: "rate_limited", retry: 3600 });
  if (Math.random() < 0.002) q("delete from noor_usage where day < current_date - 3").catch(() => {});
  return null;
}

// ---------- body reading (bounded: Content-Length can be absent or forged) ----------
async function readJson(req: Request, max: number): Promise<any | Response> {
  if (Number(req.headers.get("content-length") ?? "0") > max) return json(413, { error: "too_large" });
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (req.body) {
    const reader = req.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } return json(413, { error: "too_large" }); }
        chunks.push(value);
      }
    } catch { return json(400, { error: "bad_json" }); }
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return json(400, { error: "bad_json" }); }
}

// ---------- accounts ----------
async function guest(req: Request) {
  const ip = await ipKey(req);
  if (burst(ip, "guest")) return json(429, { error: "rate_limited", retry: 60 });
  const [ipUsed, allUsed] = await Promise.all([bump(ip, "guest"), bump("all", "guest")]);
  if (ipUsed > GUEST_IP_DAILY || allUsed > GUEST_GLOBAL_DAILY) return json(429, { error: "rate_limited", retry: 3600 });
  const uid = "u_" + randomId();
  await q("insert into noor_users (uid, kind) values ($1, 'guest')", [uid]);
  return json(200, { ...(await tokens(uid, "guest")), user: { id: uid, is_anonymous: true } });
}
async function refresh(req: Request) {
  const body = await readJson(req, 8 * 1024);
  if (body instanceof Response) return body;
  const c = await verify(String(body?.refresh_token ?? ""), "refresh");
  if (!c) return json(401, { error: "unauthorized" });
  const r = await q("update noor_users set seen_at = now() where uid = $1 returning kind", [c.sub]);
  if (!r.rowCount) return json(401, { error: "unauthorized" });
  return json(200, await tokens(c.sub, r.rows[0].kind));
}
async function me(c: Claims) {
  const r = await q("select uid, kind, email, name, created_at from noor_users where uid = $1", [c.sub]);
  const u = r.rows[0];
  if (!u) return json(401, { error: "unauthorized" });
  return json(200, {
    id: u.uid, is_anonymous: u.kind === "guest", email: u.email, created_at: u.created_at,
    user_metadata: { full_name: u.name, name: u.name },
    identities: u.kind === "google" ? [{ provider: "google" }] : [],
  });
}

// ---------- Google sign-in ----------
const SITE = "https://mohammed0505432176.github.io/noor-quran/";
function allowedReturn(u: string): boolean {
  if (u === "noor://auth" || u.startsWith("noor://auth#") || u.startsWith("noor://auth?")) return true;
  try {
    const x = new URL(u);
    if (x.href.startsWith(SITE)) return true;
    return x.protocol === "http:" && (x.hostname === "localhost" || x.hostname === "127.0.0.1");
  } catch { return false; }
}
async function googleStart(url: URL) {
  const back = url.searchParams.get("redirect_to") ?? SITE;
  if (!allowedReturn(back)) return json(400, { error: "bad_redirect" });
  if (!GOOGLE_ID || !GOOGLE_SECRET || !SELF) return Response.redirect(`${back.split("#")[0]}#error=google_not_configured`, 302);
  const state = await new SignJWT({ back, typ: "state" }).setProtectedHeader({ alg: "HS256" }).setIssuer(ISS)
    .setIssuedAt().setExpirationTime("10m").sign(SECRET);
  const g = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  g.search = new URLSearchParams({
    client_id: GOOGLE_ID, redirect_uri: SELF + "/auth/google/callback", response_type: "code",
    scope: "openid email profile", state, prompt: "select_account",
  }).toString();
  return Response.redirect(g.toString(), 302);
}
async function googleCallback(url: URL) {
  let back = SITE;
  try {
    const { payload } = await jwtVerify(url.searchParams.get("state") ?? "", SECRET, { issuer: ISS, algorithms: ["HS256"] });
    if (payload.typ !== "state" || typeof payload.back !== "string" || !allowedReturn(payload.back)) throw new Error("state");
    back = payload.back;
  } catch { return json(400, { error: "bad_state" }); }
  const fail = (why: string) => Response.redirect(`${back.split("#")[0]}#error=${encodeURIComponent(why)}`, 302);
  const code = url.searchParams.get("code");
  if (!code) return fail(url.searchParams.get("error") ?? "cancelled");
  const tr = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, redirect_uri: SELF + "/auth/google/callback", grant_type: "authorization_code" }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  if (!tr?.ok) return fail("google_exchange");
  const tk = await tr.json() as { access_token?: string };
  const ur = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tk.access_token}` }, signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  if (!ur?.ok) return fail("google_profile");
  const p = await ur.json() as { sub?: string; email?: string; email_verified?: boolean; name?: string };
  if (!p.sub) return fail("google_profile");
  const uid = "g_" + p.sub;
  await q(
    `insert into noor_users (uid, kind, email, name) values ($1, 'google', $2, $3)
     on conflict (uid) do update set email = excluded.email, name = excluded.name, seen_at = now()`,
    [uid, p.email_verified ? p.email ?? null : null, (p.name ?? "").slice(0, 80) || null]);
  const t = await tokens(uid, "google");
  const frag = new URLSearchParams({ access_token: t.access_token, refresh_token: t.refresh_token, expires_in: String(t.expires_in), token_type: "bearer" });
  return Response.redirect(`${back.split("#")[0]}#${frag}`, 302);
}

// ---------- progress sync ----------
async function getProgress(c: Claims) {
  const r = await q("select data, updated_at from noor_progress where uid = $1", [c.sub]);
  return json(200, r.rows[0] ?? null);
}
async function putProgress(req: Request, c: Claims) {
  const body = await readJson(req, 1024 * 1024);
  if (body instanceof Response) return body;
  if (!body || typeof body.data !== "object" || body.data === null || Array.isArray(body.data)) return json(400, { error: "bad_data" });
  const at = new Date(body.updated_at ?? Date.now());
  const when = Number.isFinite(at.getTime()) && at.getTime() <= Date.now() + 5 * 60_000 ? at : new Date();
  await q(
    `insert into noor_progress (uid, data, updated_at) values ($1, $2, $3)
     on conflict (uid) do update set data = excluded.data, updated_at = excluded.updated_at`,
    [c.sub, JSON.stringify(body.data), when.toISOString()]);
  return json(200, { ok: true, updated_at: when.toISOString() });
}

// ---------- family circles ----------
const cleanName = (x: unknown, max: number) =>
  String(x ?? "").replace(/[<>&"'`\u0000-\u001f‎‏‪-‮⁦-⁩]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const CODE_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CODE_ABC[b % CODE_ABC.length]).join("");
const num = (x: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(x) || 0)));
function cleanStats(s: any) {
  return {
    week: num(s?.week, 100000), today: num(s?.today, 10000), streak: num(s?.streak, 10000), best: num(s?.best, 10000),
    total: num(s?.total, 6236), rec: num(s?.rec, 100000), acc: num(s?.acc, 100), pts: num(s?.pts, 10_000_000),
    level: cleanName(s?.level, 20), khatma: num(s?.khatma, 100),
  };
}
async function myMembership(uid: string) {
  const r = await q(
    `select m.uid, m.name, m.family_id, f.code, f.name as fname, f.owner
       from noor_members m join noor_families f on f.id = m.family_id where m.uid = $1`, [uid]);
  return r.rows[0] ?? null;
}
async function leaveFamily(uid: string, me: any) {
  await q("delete from noor_members where uid = $1", [uid]);
  if (!me) return;
  const next = await q("select uid from noor_members where family_id = $1 order by joined_at asc limit 1", [me.family_id]);
  if (!next.rowCount) await q("delete from noor_families where id = $1", [me.family_id]);
  else if (me.owner === uid) await q("update noor_families set owner = $2 where id = $1", [me.family_id, next.rows[0].uid]);
}
async function family(uid: string, body: any) {
  const op = String(body.op ?? "");
  if (op === "create" || op === "join") {
    const memberName = cleanName(body.member, 24);
    if (!memberName) return json(400, { error: "bad_name" });
    let fam: any = null;
    if (op === "create") {
      const famName = cleanName(body.name, 40) || "عائلتي";
      for (let i = 0; i < 5 && !fam; i++) {
        try {
          fam = (await q("insert into noor_families (code, name, owner) values ($1, $2, $3) returning id, code, name, owner", [newCode(), famName, uid])).rows[0];
        } catch (e: any) { if (e?.code !== "23505") throw e; } // duplicate code: retry
      }
      if (!fam) return json(500, { error: "server_error" });
    } else {
      const code = String(body.code ?? "").toUpperCase().replace(/[^A-Z2-9]/g, "");
      if (code.length !== 6) return json(400, { error: "bad_code" });
      fam = (await q("select id, code, name, owner from noor_families where code = $1", [code])).rows[0];
      if (!fam) return json(404, { error: "not_found" });
      const c = await q("select count(*)::int as n, bool_or(uid = $2) as mine from noor_members where family_id = $1", [fam.id, uid]);
      if (c.rows[0].n >= 30 && !c.rows[0].mine) return json(409, { error: "family_full" });
    }
    const prev = await myMembership(uid);
    if (prev && prev.family_id !== fam.id) await leaveFamily(uid, prev);
    await q(
      `insert into noor_members (uid, family_id, name, stats, updated_at) values ($1, $2, $3, $4, now())
       on conflict (uid) do update set family_id = excluded.family_id, name = excluded.name, stats = excluded.stats, updated_at = now()`,
      [uid, fam.id, memberName, JSON.stringify(cleanStats(body.stats))]);
    return json(200, { ok: true, code: fam.code, name: fam.name, owner: fam.owner === uid });
  }
  if (op === "leave") {
    await leaveFamily(uid, await myMembership(uid));
    return json(200, { ok: true });
  }
  if (op === "sync") {
    const nm = cleanName(body.member, 24);
    await q("update noor_members set stats = $2, name = coalesce(nullif($3, ''), name), updated_at = now() where uid = $1",
      [uid, JSON.stringify(cleanStats(body.stats)), nm]);
    return json(200, { ok: true });
  }
  if (op === "board") {
    const me = await myMembership(uid);
    if (!me) return json(200, { ok: true, family: null, members: [] });
    const r = await q("select uid, name, stats, updated_at from noor_members where family_id = $1 order by updated_at desc limit 30", [me.family_id]);
    const members = r.rows.map((m: any) => ({ name: m.name, stats: m.stats ?? {}, updated_at: m.updated_at, me: m.uid === uid }));
    return json(200, { ok: true, family: { code: me.code, name: me.fname, owner: me.owner === uid }, members });
  }
  return json(400, { error: "unknown_op" });
}

// ---------- AI actions ----------
const ACTIONS = new Set(["chat", "transcribe", "tajweed", "status", "family"]);
async function action(req: Request, c: Claims) {
  const body = await readJson(req, MAX_AUDIO_B64 + 64 * 1024);
  if (body instanceof Response) return body;
  const act = String(body?.action ?? "");
  if (!ACTIONS.has(act)) return json(400, { error: "unknown_action" });
  const cost = typeof body?.audio === "string" ? Math.max(1, Math.ceil(body.audio.length / 1_500_000)) : 1;
  const limited = await limit(req, c.sub, act, cost);
  if (limited) return limited;
  switch (act) {
    case "status": return json(200, { ok: true, ...providerStatus(), limits: DAILY });
    case "chat": return chat(body, ground);
    case "transcribe": return transcribe(body);
    case "tajweed": return tajweed(body);
    default: return family(c.sub, body);
  }
}

// ---------- router ----------
async function route(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (req.method === "GET" && path === "/health") return json(200, { ok: true });
  if (req.method === "POST" && path === "/auth/guest") return guest(req);
  if (req.method === "POST" && path === "/auth/refresh") return refresh(req);
  if (req.method === "GET" && path === "/auth/google/start") return googleStart(url);
  if (req.method === "GET" && path === "/auth/google/callback") return googleCallback(url);
  const c = await caller(req);
  if (!c) return json(401, { error: "unauthorized" });
  if (req.method === "GET" && path === "/auth/me") return me(c);
  if (path === "/progress" && req.method === "GET") return getProgress(c);
  if (path === "/progress" && req.method === "PUT") return putProgress(req, c);
  if (req.method === "POST" && (path === "/" || path === "/ai")) return action(req, c);
  return json(404, { error: "not_found" });
}

export default {
  async fetch(req: Request): Promise<Response> {
    try { return await route(req); } catch (e) {
      console.error("noor", req.method, new URL(req.url).pathname, e);
      return json(500, { error: "server_error" });
    }
  },
};
