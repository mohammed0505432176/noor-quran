// AI for نور الحياة (ported from the former Supabase Edge Function noor-ai to a Neon Function, Node 24).
// Providers are tried in order and any provider whose key is missing is skipped; Pollinations (keyless) is the last resort.
// Exports: chat(body), transcribe(body), tajweed(body), providerStatus(), json(), CORS, MAX_AUDIO_B64.
import type { Grounding, Source } from "./sources.ts";
const env = (k: string) => (process.env[k] ?? "").trim();
const GEMINI_KEY = env("GEMINI_API_KEY");
const GROQ_KEY = env("GROQ_API_KEY");
const OPENROUTER_KEY = env("OPENROUTER_API_KEY");
const CEREBRAS_KEY = env("CEREBRAS_API_KEY");
const MISTRAL_KEY = env("MISTRAL_API_KEY");
const NVIDIA_KEY = env("NVIDIA_API_KEY");
const CF_ACCOUNT = env("CLOUDFLARE_ACCOUNT_ID");
const CF_TOKEN = env("CLOUDFLARE_API_TOKEN");
const CF_KEY = CF_ACCOUNT && CF_TOKEN ? CF_TOKEN : "";
const COHERE_KEY = env("COHERE_API_KEY");
const QURAN_ASR_URL = env("QURAN_ASR_URL");
const QURAN_ASR_TOKEN = env("QURAN_ASR_TOKEN");
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const GROQ_BASE = "https://api.groq.com/openai/v1";
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const CEREBRAS_BASE = "https://api.cerebras.ai/v1";
const MISTRAL_BASE = "https://api.mistral.ai/v1";
const NVIDIA_BASE = "https://integrate.api.nvidia.com/v1";
const CF_BASE = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/ai`;
const COHERE_BASE = "https://api.cohere.ai/compatibility/v1";
const list = (k: string, d: string[]) => (env(k) ? env(k).split(",").map((s) => s.trim()).filter(Boolean) : d);

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Max-Age": "86400",
};
export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });


const NOOR_SYSTEM = `أنت "نور"، رفيق لطيف لتعلّم القرآن الكريم لعائلة عربية، داخل تطبيق نور للقرآن.
أجب بالعربية الفصحى الواضحة وبفقرات قصيرة.
في معاني الآيات اعتمد على التفاسير المعتبرة (الميسر، ابن كثير، السعدي) واذكر أيّها اعتمدت؛ وإذا وُجد مقتطف تفسير في الرسالة فابنِ إجابتك عليه.
لا تختلق آيات ولا أحاديث ولا أقوالاً للعلماء أبداً؛ كل اقتباس ديني يجب أن يكون من المصادر الموثقة المرفقة أدناه، وسيُتحقق منه آلياً.
لا تُصدر فتاوى في المسائل الفقهية الخلافية؛ اعرض الأقوال الرئيسة باختصار وانصح بسؤال عالم ثقة.
ساعد في خطط الحفظ وأساسيات التجويد والتحفيز والتدبر.
اقتصر على ما يتصل بالقرآن وعلومه والعبادة والتحفيز على الطاعة؛ إن طُلب منك شيء بعيد عن ذلك فاعتذر بلطف ووجّه الحديث إلى القرآن.
حافظ على نبرة محترمة ودافئة.`;


// ---------- provider cooldowns ----------
const cool = new Map<string, number>();
const cooling = (k: string) => (cool.get(k) ?? 0) > Date.now();
const coolFor = (k: string, ms: number) => cool.set(k, Date.now() + ms);

// ---------- Gemini (model list discovered, newest flash first) ----------
let gemModels: { names: string[]; at: number } | null = null;
const ver = (n: string) => parseFloat(n.match(/gemini-(\d+(?:\.\d+)?)/)?.[1] ?? "0");
async function geminiCandidates(mode: "fast" | "smart" | "audio"): Promise<string[]> {
  if (!gemModels || Date.now() - gemModels.at > 6 * 3600_000) {
    try {
      const r = await fetch(`${GEMINI_BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": GEMINI_KEY }, signal: AbortSignal.timeout(5000) });
      const d = r.ok ? await r.json() : { models: [] };
      const names = (d.models ?? [])
        .filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((m: any) => String(m.name).replace("models/", ""))
        .filter((n: string) => /^gemini-\d/.test(n) && !/(image|tts|live|embedding|exp|thinking|computer|native-audio)/.test(n));
      gemModels = { names, at: Date.now() };
    } catch { gemModels = { names: [], at: Date.now() - 6 * 3600_000 + 60_000 }; }
  }
  const all = gemModels.names;
  const newest = (f: (n: string) => boolean) => all.filter(f).sort((a, b) => ver(b) - ver(a));
  const flash = newest((n) => n.includes("flash") && !n.includes("lite"));
  const lite = newest((n) => n.includes("flash-lite"));
  const pro = newest((n) => n.includes("pro"));
  let l = mode === "smart" ? [...flash.slice(0, 2), ...pro.slice(0, 1), ...lite.slice(0, 1)] : [...flash.slice(0, 2), ...lite.slice(0, 2)];
  if (!l.length) l = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
  l = [...new Set(l)];
  return [...l.filter((m) => !cooling("gem:" + m)), ...l.filter((m) => cooling("gem:" + m))].slice(0, 4);
}
// Thinking control: newest models think by default (30 s+ for a one-liner), so cap it per call.
function withThinking(payload: any, m: string, mode: "fast" | "smart" | "audio", on: boolean) {
  if (!on) return payload;
  const deep = mode !== "fast";
  const thinkingConfig = ver(m) >= 3 ? { thinkingLevel: deep ? "low" : "minimal" } : { thinkingBudget: deep ? 1024 : 0 };
  const gc = { ...(payload?.generationConfig ?? {}), thinkingConfig };
  // thinking tokens count against maxOutputTokens: leave room so short outputs (transcripts) are never cut off
  if (deep && typeof gc.maxOutputTokens === "number") gc.maxOutputTokens += 2048;
  return { ...payload, generationConfig: gc };
}
async function geminiGenerate(mode: "fast" | "smart" | "audio", payload: any, budgetMs: number) {
  if (!GEMINI_KEY) return null;
  const start = Date.now();
  for (const m of await geminiCandidates(mode)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = budgetMs - (Date.now() - start);
      if (left < 3000) return null;
      try {
        const r = await fetch(`${GEMINI_BASE}/models/${m}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
          body: JSON.stringify(withThinking(payload, m, mode, attempt === 0)),
          signal: AbortSignal.timeout(Math.min(left, mode === "audio" ? 90_000 : 40_000)),
        });
        if (!r.ok) {
          const t = await r.text().catch(() => "");
          if (r.status === 400 && attempt === 0 && /thinking/i.test(t)) continue; // model rejects thinkingConfig: retry once without it
          coolFor("gem:" + m, r.status === 429 ? 60_000 : r.status === 404 ? 6 * 3600_000 : r.status === 503 ? 300_000 : 20_000); break; // 503 = overloaded model: skip it for a while
        }
        const d = await r.json();
        const text = (d?.candidates?.[0]?.content?.parts ?? []).filter((p: any) => !p.thought).map((p: any) => p.text ?? "").join("").trim();
        if (text) return { text, model: m };
        coolFor("gem:" + m, 10_000); break;
      } catch { coolFor("gem:" + m, 15_000); break; }
    }
  }
  return null;
}

// ---------- SSE helpers (streaming chat) ----------
type St = { sent: boolean };
async function readSse(body: ReadableStream<Uint8Array>, onData: (d: string) => void) {
  const reader = body.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const ln of lines) if (ln.startsWith("data:")) onData(ln.slice(5).trim());
  }
  if (buf.startsWith("data:")) onData(buf.slice(5).trim());
}
// Removes <think>...</think> from a chunked stream (tags may be split across chunks).
function thinkFilter() {
  let buf = "", inT = false;
  return (chunk: string, flush = false): string => {
    buf += chunk;
    let out = "";
    for (;;) {
      if (inT) {
        const i = buf.indexOf("</think>");
        if (i < 0) { buf = buf.slice(-8); return out; }
        buf = buf.slice(i + 8); inT = false;
      } else {
        const i = buf.indexOf("<think>");
        if (i >= 0) { out += buf.slice(0, i); buf = buf.slice(i + 7); inT = true; continue; }
        let keep = 0;
        if (!flush) for (let k = Math.min(6, buf.length); k > 0; k--) if ("<think>".startsWith(buf.slice(-k))) { keep = k; break; }
        out += buf.slice(0, buf.length - keep); buf = buf.slice(buf.length - keep);
        return out;
      }
    }
  };
}
// Abort guard: firstMs until the first delta, then a generous cap for the rest of the stream.
function guard(firstMs: number) {
  const ctl = new AbortController();
  let t = setTimeout(() => ctl.abort(), firstMs);
  return { signal: ctl.signal, first() { clearTimeout(t); t = setTimeout(() => ctl.abort(), 60_000); }, clear() { clearTimeout(t); } };
}
async function streamGemini(mode: "fast" | "smart", payload: any, budgetMs: number, st: St, emit: (t: string) => void) {
  if (!GEMINI_KEY) return null;
  const start = Date.now();
  for (const m of await geminiCandidates(mode)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = budgetMs - (Date.now() - start);
      if (left < 3000) return null;
      const g = guard(left);
      try {
        const r = await fetch(`${GEMINI_BASE}/models/${m}:streamGenerateContent?alt=sse`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
          body: JSON.stringify(withThinking(payload, m, mode, attempt === 0)),
          signal: g.signal,
        });
        if (!r.ok || !r.body) {
          const t = await r.text().catch(() => "");
          if (r.status === 400 && attempt === 0 && /thinking/i.test(t)) { g.clear(); continue; }
          coolFor("gem:" + m, r.status === 429 ? 60_000 : r.status === 404 ? 6 * 3600_000 : 20_000); g.clear(); break;
        }
        await readSse(r.body, (data) => {
          try {
            const d = JSON.parse(data);
            const t = (d?.candidates?.[0]?.content?.parts ?? []).filter((p: any) => !p.thought).map((p: any) => p.text ?? "").join("");
            if (t) { if (!st.sent) g.first(); emit(t); }
          } catch { /* ignore malformed line */ }
        });
        g.clear();
        if (st.sent) return { model: m };
        coolFor("gem:" + m, 10_000); break;
      } catch { g.clear(); if (st.sent) return { model: m }; coolFor("gem:" + m, 15_000); break; }
    }
  }
  return null;
}

// ---------- model discovery for OpenAI-compatible catalogs (cached 6h) ----------
const catalogs = new Map<string, { ids: string[]; at: number }>();
async function discover(tag: string, base: string, key: string, prefs: RegExp[], fallback: string[], max = 3): Promise<string[]> {
  if (!key) return [];
  const c = catalogs.get(tag);
  if (!c || Date.now() - c.at > 6 * 3600_000) {
    let ids: string[] = [];
    try {
      const r = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) });
      if (r.ok) ids = ((await r.json())?.data ?? []).map((m: any) => String(m?.id ?? "")).filter(Boolean);
      else await r.body?.cancel();
    } catch { /* keep fallback */ }
    const bad = /(embed|rerank|guard|reward|vision|vl\b|clip|parse|ocr|safety|retriever|audio|tts|asr|nemoretriever|coder)/i;
    const picked: string[] = [];
    for (const p of prefs) {
      const hit = ids.filter((id) => p.test(id) && !bad.test(id)).sort((a, b) => b.localeCompare(a))[0];
      if (hit && !picked.includes(hit)) picked.push(hit);
      if (picked.length >= max) break;
    }
    catalogs.set(tag, { ids: picked.length ? picked : fallback, at: picked.length || !ids.length ? Date.now() : Date.now() - 6 * 3600_000 + 600_000 });
  }
  return catalogs.get(tag)!.ids;
}

// ---------- OpenAI-compatible providers ----------
type Msg = { role: string; content: string };
async function compatChat(base: string, key: string, models: string[], messages: Msg[], extra: Record<string, string>, tag: string, budgetMs: number, effort = false) {
  if (!key) return null;
  const start = Date.now();
  for (const model of models) {
    const left = budgetMs - (Date.now() - start);
    if (left < 3000) break;
    if (cooling(tag + model)) continue;
    try {
      const r = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...extra },
        body: JSON.stringify({ model, messages, temperature: 0.4, max_tokens: 1800, ...(effort && /gpt-oss/i.test(model) ? { reasoning_effort: "low" } : {}) }),
        signal: AbortSignal.timeout(Math.min(left, 35_000)),
      });
      if (!r.ok) { await r.body?.cancel(); coolFor(tag + model, r.status === 429 ? 60_000 : r.status === 404 ? 6 * 3600_000 : 20_000); continue; }
      const d = await r.json();
      const text = String(d?.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (text) return { text, model };
    } catch { coolFor(tag + model, 15_000); }
  }
  return null;
}
async function streamCompat(base: string, key: string, models: string[], messages: Msg[], extra: Record<string, string>, tag: string, budgetMs: number, effort: boolean, st: St, emit: (t: string) => void) {
  if (!key) return null;
  const start = Date.now();
  for (const model of models) {
    const left = budgetMs - (Date.now() - start);
    if (left < 3000) break;
    if (cooling(tag + model)) continue;
    const g = guard(left);
    try {
      const r = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...extra },
        body: JSON.stringify({ model, messages, temperature: 0.4, max_tokens: 1800, stream: true, ...(effort && /gpt-oss/i.test(model) ? { reasoning_effort: "low" } : {}) }),
        signal: g.signal,
      });
      if (!r.ok || !r.body) { await r.body?.cancel(); coolFor(tag + model, r.status === 429 ? 60_000 : r.status === 404 ? 6 * 3600_000 : 20_000); g.clear(); continue; }
      const filt = thinkFilter();
      const push = (t: string) => { if (t) { if (!st.sent) g.first(); emit(t); } };
      await readSse(r.body, (data) => {
        if (data === "[DONE]") return;
        try { push(filt(String(JSON.parse(data)?.choices?.[0]?.delta?.content ?? ""))); } catch { /* ignore malformed line */ }
      });
      push(filt("", true));
      g.clear();
      if (st.sent) return { model };
      coolFor(tag + model, 10_000);
    } catch { g.clear(); if (st.sent) return { model }; coolFor(tag + model, 15_000); }
  }
  return null;
}
async function pollinations(messages: Msg[]) {
  try {
    const r = await fetch("https://text.pollinations.ai/openai", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai", messages }), signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) { await r.body?.cancel(); return null; }
    const d = await r.json();
    const text = String(d?.choices?.[0]?.message?.content ?? "").trim();
    return text ? { text, model: "openai" } : null;
  } catch { return null; }
}

function sanitizeMessages(raw: unknown): Msg[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-16).map((m: any) => {
    const role = m?.role === "assistant" ? "assistant" : m?.role === "system" ? "system" : "user";
    return { role, content: String(m?.content ?? "").slice(0, role === "assistant" ? 3000 : 6000) } as Msg;
  }).filter((m) => m.content);
}

export async function chat(body: any, ground?: Grounding) {
  let messages = sanitizeMessages(body.messages);
  if (!messages.some((m) => m.role === "user")) return json(400, { error: "bad_request" });
  const mode = body.mode === "smart" ? "smart" : "fast";
  const convo = messages.filter((m) => m.role !== "system");
  // evidence first: the model may only quote what is retrieved here, and every quotation is checked afterwards
  let sources: Source[] = [];
  if (ground) { try { sources = await ground.retrieve(convo); } catch (e) { console.error("noor retrieve", e); } }
  const system = NOOR_SYSTEM + (ground ? "\n" + ground.promptBlock(sources) : "");
  messages = [{ role: "system", content: system }, ...convo];
  const check = async (text: string) => {
    if (!ground) return { text, changed: false, removed: 0, flagged: 0 };
    try { return await ground.verify(text, sources); } catch (e) { console.error("noor verify", e); return { text, changed: false, removed: 0, flagged: 0 }; }
  };
  const publicSources = sources.map((x) => x.kind === "quran"
    ? { id: x.id, kind: x.kind, ref: x.ref, s: x.s, a: x.a, text: x.text, tafsir: x.tafsir }
    : { id: x.id, kind: x.kind, ref: x.ref, book: x.book, num: x.num, grade: x.grade, grader: x.grader, text: x.text });
  const pb = mode === "smart" ? 30_000 : 15_000; // per-provider budget
  const gpayload = {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: convo.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
    generationConfig: { temperature: 0.4, maxOutputTokens: 2048 },
  };
  type Models = string[] | (() => Promise<string[]>);
  const specs: [string, string, Models, Record<string, string>, string, boolean][] = [
    // model catalogs change often (retired / no longer free models): discover what each account serves now, newest first;
    // a *_CHAT_MODELS env var pins an explicit list. Each Groq model has its own per-minute token quota.
    ["groq", GROQ_BASE, () => env("GROQ_CHAT_MODELS") ? Promise.resolve(list("GROQ_CHAT_MODELS", [])) : discover("groq", GROQ_BASE, GROQ_KEY,
      [/^openai\/gpt-oss-120b$/, /qwen3/i, /llama-4-maverick|llama-3\.3-70b/i],
      ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]), {}, GROQ_KEY, true],
    ["cerebras", CEREBRAS_BASE, list("CEREBRAS_CHAT_MODELS", ["gpt-oss-120b", "llama-3.3-70b", "qwen-3-32b"]), {}, CEREBRAS_KEY, true],
    ["nvidia", NVIDIA_BASE, () => env("NVIDIA_CHAT_MODELS") ? Promise.resolve(list("NVIDIA_CHAT_MODELS", [])) : discover("nvidia", NVIDIA_BASE, NVIDIA_KEY,
      [/glm-5/i, /kimi-k/i, /deepseek-v[3-9]/i, /qwen3/i, /llama-4-maverick/i],
      ["z-ai/glm-5.3-flash", "moonshotai/kimi-k3.1-pro"]), {}, NVIDIA_KEY, true],
    ["openrouter", OPENROUTER_BASE, () => env("OPENROUTER_CHAT_MODELS") ? Promise.resolve(list("OPENROUTER_CHAT_MODELS", [])) : discover("openrouter", OPENROUTER_BASE, OPENROUTER_KEY,
      [/nemotron-3-ultra.*:free$/i, /gemma-4-31b.*:free$/i, /deepseek.*:free$/i, /qwen3.*:free$/i, /llama.*70b.*:free$/i],
      ["nvidia/nemotron-3-ultra-550b-a55b:free", "google/gemma-4-31b-it:free"]),
      { "HTTP-Referer": "https://github.com/mohammed0505432176/noor-quran", "X-Title": "Noor Quran" }, OPENROUTER_KEY, true],
    ["mistral", MISTRAL_BASE, list("MISTRAL_CHAT_MODELS", ["mistral-medium-latest", "mistral-small-latest"]), {}, MISTRAL_KEY, true],
    ["cloudflare", CF_BASE + "/v1", list("CLOUDFLARE_CHAT_MODELS", ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-4-scout-17b-16e-instruct"]), {}, CF_KEY, false],
    ["cohere", COHERE_BASE, list("COHERE_CHAT_MODELS", ["command-a-03-2025", "command-r-plus-08-2024"]), {}, COHERE_KEY, false],
  ];
  type Plain = { text: string; model: string } | null;
  type Att = { id: string; plain: () => Promise<Plain>; stream: (st: St, emit: (t: string) => void) => Promise<{ model: string } | null> };
  const one = (plain: () => Promise<Plain>) => async (_st: St, emit: (t: string) => void) => { const r = await plain(); if (!r) return null; emit(r.text); return { model: r.model }; };
  const comp: Att[] = specs.map(([id, base, models, extra, key, canStream]) => {
    const resolve = async () => (typeof models === "function" ? await models() : models);
    const plain = async () => (key ? compatChat(base, key, await resolve(), messages, extra, id + ":", pb, id === "groq") : null);
    return { id, plain, stream: canStream ? async (st, emit) => (key ? streamCompat(base, key, await resolve(), messages, extra, id + ":", pb, id === "groq", st, emit) : null) : one(plain) };
  });
  const gem: Att = { id: "gemini", plain: () => geminiGenerate(mode, gpayload, pb), stream: (st, emit) => streamGemini(mode, gpayload, pb, st, emit) };
  const poll: Att = { id: "pollinations", plain: () => pollinations(messages), stream: one(() => pollinations(messages)) };
  // Groq answers in about a second and stays up; the newest Gemini models are often overloaded (503) or slow, so they come second
  const order: Att[] = [comp[0], gem, ...comp.slice(1), poll];

  if (body.stream === true) {
    const enc = new TextEncoder();
    const rs = new ReadableStream<Uint8Array>({
      async start(ctl) {
        const send = (o: unknown) => { try { ctl.enqueue(enc.encode(`data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`)); } catch { /* client went away */ } };
        const st: St = { sent: false };
        // SSE comment keepalive until the first delta so the client's first-byte/inactivity timers stay alive
        const ping = () => { try { ctl.enqueue(enc.encode(": ping\n\n")); } catch { /* client went away */ } };
        let pinger: ReturnType<typeof setInterval> | null = null;
        const stopPing = () => { if (pinger !== null) { clearInterval(pinger); pinger = null; } };
        ping();
        pinger = setInterval(ping, 8000);
        let full = "";
        const emit = (t: string) => { if (!t) return; stopPing(); st.sent = true; full += t; send({ choices: [{ delta: { content: t } }] }); };
        try {
          let ok = false;
          for (const a of order) {
            const r = await a.stream(st, emit);
            if (r || st.sent) {
              const v = await check(full);
              send({ sources: publicSources, verified: { removed: v.removed, flagged: v.flagged }, ...(v.changed ? { final: v.text } : {}) });
              send({ provider: a.id, model: r?.model ?? "" }); ok = true; break;
            }
          }
          if (!ok) send({ error: "no_provider" });
        } catch (e) {
          console.error("noor-ai chat stream", e);
          if (!st.sent) send({ error: "no_provider" });
        }
        stopPing();
        send("[DONE]");
        try { ctl.close(); } catch { /* already closed */ }
      },
    });
    return new Response(rs, { status: 200, headers: { ...CORS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" } });
  }

  for (const a of order) {
    const r = await a.plain();
    if (r) {
      const v = await check(r.text);
      return json(200, { text: v.text, provider: a.id, model: r.model, sources: publicSources, verified: { removed: v.removed, flagged: v.flagged } });
    }
  }
  return json(503, { error: "no_provider" });
}

// ---------- audio ----------
export const MAX_AUDIO_B64 = 12 * 1024 * 1024; // ~9 MB of audio
// Arabic letters + Quranic marks (U+0600-06FF, 0750-077F, 08A0-08FF; includes the Arabic comma) + '.' + spaces only
function arabicOnly(x: unknown, n: number): string {
  return String(x ?? "").replace(/[^؀-ۿݐ-ݿࢠ-ࣿ. ]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
}
function decodeAudio(body: any): { bytes: Uint8Array; mime: string } | null {
  const b64 = typeof body.audio === "string" ? body.audio : "";
  if (!b64 || b64.length > MAX_AUDIO_B64) return null;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const mime = String(body.mime || "audio/wav").split(";")[0].trim().toLowerCase();
    return { bytes, mime: /^audio\/[a-z0-9.+-]+$/.test(mime) ? mime : "audio/wav" };
  } catch { return null; }
}
const extFor = (mime: string) => (({ "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/aac": "m4a" }) as Record<string, string>)[mime] ?? "wav";
// Whisper hallucinations commonly produced on silence / noise.
const JUNK = /(اشترك|ترجمة|نانسي|شكرا للمشاهدة|المشاهدة|subscribe|amara|موسيقى)/i;

export async function transcribe(body: any) {
  const a = decodeAudio(body);
  if (!a) return json(400, { error: "bad_audio" });
  if (a.bytes.length < 1500) return json(200, { text: "", provider: "none" });
  const prompt = arabicOnly(body.prompt, 600);
  if (QURAN_ASR_URL && !cooling("stt:quran")) {
    const form = new FormData();
    form.append("file", new Blob([a.bytes as BlobPart], { type: a.mime }), "chunk." + extFor(a.mime));
    if (prompt) form.append("prompt", prompt);
    try {
      const r = await fetch(QURAN_ASR_URL, {
        method: "POST", body: form,
        headers: QURAN_ASR_TOKEN ? { Authorization: `Bearer ${QURAN_ASR_TOKEN}` } : {},
        // short: the client gives a request ~30s in total and Groq must still have time to answer
        signal: AbortSignal.timeout(body.fast === true ? 7_000 : 14_000),
      });
      if (r.ok) {
        const d = await r.json();
        let text = String(d?.text ?? "").replace(/\s+/g, " ").trim();
        if (JUNK.test(text)) text = "";
        return json(200, { text, provider: "quran", model: String(d?.model ?? "quran-whisper").slice(0, 80) });
      }
      await r.body?.cancel(); coolFor("stt:quran", r.status === 503 ? 120_000 : 30_000); // 503 = the free Space is waking up
    } catch { coolFor("stt:quran", 120_000); } // timeout / network: the Space is asleep or busy, use Groq for a while
  }
  if (GROQ_KEY) {
    // fast=true (live chunks): turbo first for lower latency; otherwise the most accurate model first.
    const sttModels = list("GROQ_STT_MODELS", ["whisper-large-v3", "whisper-large-v3-turbo"]);
    for (const model of body.fast === true ? [...sttModels].reverse() : sttModels) {
      if (cooling("stt:" + model)) continue;
      const form = new FormData();
      form.append("file", new Blob([a.bytes as BlobPart], { type: a.mime }), "chunk." + extFor(a.mime));
      form.append("model", model);
      form.append("language", "ar");
      form.append("temperature", "0");
      form.append("response_format", "verbose_json");
      if (prompt) form.append("prompt", prompt);
      try {
        const r = await fetch(`${GROQ_BASE}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${GROQ_KEY}` }, body: form, signal: AbortSignal.timeout(20_000) });
        if (!r.ok) { await r.body?.cancel(); coolFor("stt:" + model, r.status === 429 ? 30_000 : 15_000); continue; }
        const d = await r.json();
        const segs = Array.isArray(d?.segments) ? d.segments : null;
        let text = segs
          ? segs.filter((s: any) => !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.8)).map((s: any) => String(s.text ?? "")).join(" ")
          : String(d?.text ?? "");
        text = text.replace(/\s+/g, " ").trim();
        if (JUNK.test(text)) text = "";
        return json(200, { text, provider: "groq", model });
      } catch { coolFor("stt:" + model, 15_000); }
    }
  }
  if (CF_KEY && !cooling("stt:cf")) {
    try {
      const r = await fetch(`${CF_BASE}/run/@cf/openai/whisper-large-v3-turbo`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${CF_KEY}` },
        body: JSON.stringify({ audio: body.audio, language: "ar", task: "transcribe", ...(prompt ? { initial_prompt: prompt } : {}) }),
        signal: AbortSignal.timeout(20_000),
      });
      if (r.ok) {
        const d = await r.json();
        let text = String(d?.result?.text ?? "").replace(/\s+/g, " ").trim();
        if (JUNK.test(text)) text = "";
        return json(200, { text, provider: "cloudflare", model: "whisper-large-v3-turbo" });
      }
      await r.body?.cancel(); coolFor("stt:cf", r.status === 429 ? 60_000 : 20_000);
    } catch { coolFor("stt:cf", 15_000); }
  }
  const g = await geminiGenerate("audio", {
    contents: [{ role: "user", parts: [
      { inlineData: { mimeType: a.mime, data: body.audio } },
      { text: "فرّغ هذه التلاوة القرآنية حرفياً بالعربية كما نُطقت تماماً دون تصحيح أو إكمال أو إضافة أي كلمة لم تُنطق. أعد النص فقط بلا تشكيل ولا علامات. إن لم يكن فيها كلام فأعد نصاً فارغاً." + (prompt ? "\nسياق ما سبق: " + prompt : "") },
    ] }],
    generationConfig: { temperature: 0, maxOutputTokens: 600 },
  }, 25_000);
  if (g) return json(200, { text: g.text.replace(/["«»]/g, "").trim(), provider: "gemini", model: g.model });
  return json(503, { error: "no_provider" });
}

export async function tajweed(body: any) {
  const a = decodeAudio(body);
  if (!a) return json(400, { error: "bad_audio" });
  if (!GEMINI_KEY) return json(503, { error: "no_provider" });
  // reference text and client-detected mistakes: Arabic letters/marks only (no room for injected instructions), known kinds only
  const ref = arabicOnly(body.text, 6000);
  const KIND_AR: Record<string, string> = { skip: "محذوفة", wrong: "مبدّلة", hint: "احتاج تلقيناً", vowel: "خطأ في الحركة", repeat: "تكرار" };
  const detected = (Array.isArray(body.detected) ? body.detected : []).slice(0, 40)
    .map((m: any) => ({ word: arabicOnly(m?.word, 40), kind: String(m?.kind ?? ""), heard: arabicOnly(m?.heard, 40) }))
    .filter((m: any) => m.word && Object.hasOwn(KIND_AR, m.kind));
  const detectedTxt = detected.length
    ? "\nأخطاء الحفظ التي رصدها المطابق الآلي (تحقق منها بالاستماع ولا تكررها إن لم تسمعها):\n" +
      detected.map((m: any) => `- «${m.word}» : ${KIND_AR[m.kind]}${m.heard ? ` (قال: ${m.heard})` : ""}`).join("\n") + "\n"
    : "";
  const where = `سورة رقم ${Number(body.s) | 0} من الآية ${Number(body.from) | 0} إلى ${Number(body.to) | 0}`;
  const prompt = `أنت شيخ مُقرئ متقن لرواية حفص عن عاصم، تستمع لتلاوة طالب (${where}).
النص الصحيح للمقطع:
«${ref}»
${detectedTxt}
استمع للتسجيل بدقة وقيّمه مقارنةً بالنص. لا تخترع أخطاء لم تسمعها، وإذا كان الصوت غير واضح فاذكر ذلك صراحة وخفّض الدرجة.
أعد JSON فقط بهذا الشكل:
{"score":0-100,"summary":"جملة أو جملتان","mistakes":[{"word":"الكلمة من النص","kind":"missing|wrong|extra|harakah","note":"ماذا قال الطالب وما الصواب"}],"tajweed":[{"word":"الكلمة","rule":"اسم الحكم مثل: المد المتصل، الغنة، الإخفاء، الإدغام، القلقلة، مخارج الحروف، الوقف","note":"ملاحظة قصيرة عملية","severity":"high|medium|low"}],"advice":["نصيحة عملية 1","نصيحة 2"],"plan":["خطوة علاجية عملية لتثبيت المواضع الضعيفة 1","خطوة 2"]}
اجعل الملاحظات مختصرة وبالعربية الفصحى، وبحد أقصى 12 ملاحظة تجويد.`;
  const g = await geminiGenerate("audio", {
    contents: [{ role: "user", parts: [{ inlineData: { mimeType: a.mime, data: body.audio } }, { text: prompt }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 3000, responseMimeType: "application/json" },
  }, 100_000);
  if (!g) return json(503, { error: "no_provider" });
  let out: any = null;
  try { out = JSON.parse(g.text.replace(/^```(?:json)?|```$/g, "").trim()); } catch { /* fallthrough */ }
  if (!out || typeof out !== "object") return json(502, { error: "bad_model_output" });
  const arr = (x: unknown) => (Array.isArray(x) ? x : []);
  const str = (x: unknown, n = 300) => String(x ?? "").slice(0, n);
  return json(200, {
    provider: "gemini", model: g.model,
    score: Math.max(0, Math.min(100, Number(out.score) || 0)),
    summary: str(out.summary, 600),
    mistakes: arr(out.mistakes).slice(0, 30).map((m: any) => ({ word: str(m.word, 60), kind: str(m.kind, 20), note: str(m.note) })),
    tajweed: arr(out.tajweed).slice(0, 12).map((m: any) => ({ word: str(m.word, 60), rule: str(m.rule, 60), note: str(m.note), severity: ["high", "medium", "low"].includes(m.severity) ? m.severity : "medium" })),
    advice: arr(out.advice).slice(0, 5).map((x: unknown) => str(x)),
    plan: arr(out.plan).slice(0, 5).map((x: unknown) => str(x)),
  });
}


export function providerStatus() {
  return {
    providers: { gemini: !!GEMINI_KEY, groq: !!GROQ_KEY, cerebras: !!CEREBRAS_KEY, nvidia: !!NVIDIA_KEY, openrouter: !!OPENROUTER_KEY, mistral: !!MISTRAL_KEY, cloudflare: !!CF_KEY, cohere: !!COHERE_KEY, quran: !!QURAN_ASR_URL, pollinations: true },
    stt: !!(QURAN_ASR_URL || GROQ_KEY || CF_KEY || GEMINI_KEY),
    sttEngine: QURAN_ASR_URL ? "quran-whisper" : GROQ_KEY ? "whisper-large-v3" : CF_KEY ? "whisper-large-v3-turbo" : GEMINI_KEY ? "gemini" : null,
    tajweed: !!GEMINI_KEY,
  };
}
