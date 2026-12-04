// On-device Quran recitation engine (offline after a one-time ~72 MB download). Main-thread side:
// downloads + caches the model and phoneme corpus (Cache Storage), runs quran-worker.js, maps the
// engine's per-word verdicts to the app's word list.
// CONTRACT:
//   engineSupported() -> bool                    WebAssembly + Worker + Cache Storage available
//   engineCached() -> Promise<bool>             both assets already downloaded
//   downloadEngine(onProgress(0..1)) -> Promise  fetch + cache the assets (resumable by re-calling)
//   removeEngine() -> Promise                    free the space
//   openEngine() -> Promise<Engine>             load the worker (once per app run, reused)
//   Engine.start(s, from, to, { onVerdicts(words), onIssue(issue), onError(msg), onSlow() }) -> sid ; Engine.pcm(Float32Array) ;
//   Engine.startFree(handlers, { hint:{surah,ayah} }?) -> sid   free recitation: no passage, the engine discovers where the
//     reciter is (whole Quran) and follows across ayahs and surahs; engine word counts arrive per ayah as they are reached
//   Engine.relock() free mode only: clears the surah lock (the engine keeps the surah it locked on and holds back matches
//     elsewhere; onRelocate(surah) says when one is held back, surah 0 when none is) and re-runs discovery
//   Engine.stop() -> Promise<words> (current session; [] on 20 s timeout) ; Engine.cancel() abandons the session
//   words: [{ s, a, w, st, vowel }]  (w is 0-based within ayah, as the engine numbers words; st 'ok'|'unsure'|'wrong'|'skipped'|'pending')
//   Engine.counts() -> { [a] | ['s:a']: n }  engine words per ayah of the current session
// The model is a Derivative of Quran-Lab's Work under the Quran-Lab No-Profit License 1.2: the app is free,
// and its automatic feedback may be wrong and does not replace a qualified teacher.
import { isNative } from './platform.js';

const CACHE = 'noor-models-v1';
const PAGES = 'https://mohammed0505432176.github.io/noor-quran/';
const FILES = { model: 'models/zipformer_a0w_ep1_a05.int8.onnx', corpus: 'models/zipformer_quran.json' };
export const ENGINE_MB = 72;
// exact byte sizes of the published files: a cached copy of any other size is broken and is fetched again
export const SIZES = { model: 69246033, corpus: 5453439 };
const TYPE = k => (k === 'corpus' ? 'application/json' : 'application/octet-stream');

/**
 * Is the cached copy of FILES[k] complete? Entries saved by this version carry their size in X-Noor-Size.
 * Older entries (saved when a 98% download was accepted) are measured once: a wrong size is deleted,
 * a right one is re-saved with the header so the check stays cheap. Never throws.
 */
export async function cachedOk(cache, path, size, type = 'application/octet-stream') {
  try {
    const r = await cache.match(path);
    if (!r) return false;
    const h = r.headers.get('X-Noor-Size');
    if (h !== null) {
      if (Number(h) === size) return true;
      await cache.delete(path);
      return false;
    }
    const b = await r.blob();
    if (b.size !== size) { await cache.delete(path); return false; }
    try { await cache.put(path, new Response(b, { headers: { 'Content-Type': type, 'X-Noor-Size': String(size) } })); } catch (e) { /* the copy is fine either way */ }
    return true;
  } catch (e) { return false; }
}

// on the web app (served from GitHub Pages) the files are same-origin; the APK fetches them from Pages (CORS *)
const base = () => (!isNative() && typeof location !== 'undefined' && location.origin + '/' === new URL(PAGES).origin + '/' ? import.meta.env.BASE_URL : PAGES);
const url = k => new URL(FILES[k], new URL(base(), typeof location !== 'undefined' ? location.href : PAGES)).href;

/** Why the engine cannot run here: null when it can, else 'wasm' | 'worker' | 'cache' (pure on its argument, so testable). */
export function unsupportedReason(env = globalThis) {
  if (typeof env.WebAssembly !== 'object' || !env.WebAssembly) return 'wasm';
  if (typeof env.Worker !== 'function') return 'worker';
  if (typeof env.caches !== 'object' || !env.caches) return 'cache';
  return null;
}
export function engineSupported() { return unsupportedReason() === null; }

const REASON_TEXT = {
  wasm: 'المتصفح لا يدعم WebAssembly المطلوب للمحرك القرآني، حدّث المتصفح أو استخدم كروم.',
  worker: 'المتصفح لا يدعم العمليات الخلفية (Web Worker) المطلوبة للمحرك القرآني.',
  cache: 'تخزين المتصفح غير متاح (ربما التصفح الخاص)، لا يمكن حفظ المحرك القرآني. استخدم نافذة عادية.',
  quota: 'لا توجد مساحة كافية لحفظ المحرك القرآني (نحو ٧٢ ميغابايت)، أفرغ مساحة ثم أعد المحاولة.',
  memory: 'ذاكرة الجهاز لا تكفي لتشغيل المحرك القرآني، أغلق التطبيقات الأخرى أو استخدم التسميع الفوري.',
  network: 'تعذّر تنزيل المحرك القرآني، تحقق من الإنترنت وأعد المحاولة (يكمل من حيث توقف).',
  incomplete: 'انقطع التنزيل قبل اكتماله، أعد المحاولة (يكمل من حيث توقف).',
  timeout: 'تأخر تشغيل المحرك القرآني، أعد المحاولة أو استخدم التسميع الفوري.',
  not_downloaded: 'المحرك القرآني غير محمّل بعد.',
  unknown: 'تعذّر تشغيل المحرك القرآني.',
};
/** Readable reason for any engine/download failure: { code, text, retry } (retry: the same action may succeed later). Never throws. */
export function classifyEngineError(e) {
  const name = (e && e.name) || '', msg = String((e && e.message) || e || '');
  let code = 'unknown';
  if (e && e.code && REASON_TEXT[e.code]) code = e.code;
  else if (name === 'QuotaExceededError' || /quota/i.test(msg)) code = 'quota';
  else if (e instanceof RangeError || /out of memory|oom|allocation failed|array buffer allocation|memory access out of bounds/i.test(msg)) code = 'memory';
  else if (/incomplete/.test(msg)) code = 'incomplete';
  else if (/timeout/i.test(msg)) code = 'timeout';
  else if (/not downloaded/.test(msg)) code = 'not_downloaded';
  else if (/^download \d+/.test(msg) || name === 'TypeError' || /failed to fetch|network|load failed/i.test(msg)) code = 'network';
  return { code, text: REASON_TEXT[code], retry: code === 'network' || code === 'incomplete' || code === 'timeout' };
}
export const engineUnsupportedText = () => { const r = unsupportedReason(); return r ? REASON_TEXT[r] : ''; };
const engineErr = (code, cause) => { const err = new Error(REASON_TEXT[code] || code); err.code = code; if (cause) err.cause = cause; return err; };
const rethrow = e => { throw (e && e.code && REASON_TEXT[e.code] ? e : engineErr(classifyEngineError(e).code, e)); };

/** Resume plan for a partial download: continue with a Range request only when we hold bytes and the file size is known. */
export function resumePlan(have, size) {
  if (!(have > 0) || !(size > 0) || have >= size) return { start: 0, range: null };
  return { start: have, range: 'bytes=' + have + '-' };
}
/** Does this response continue our partial download at byte `have`? (206 + matching Content-Range start) */
export function continuesAt(status, contentRange, have) {
  if (status !== 206) return false;
  const m = /^bytes\s+(\d+)-/.exec(String(contentRange || ''));
  return !!m && Number(m[1]) === have;
}

export async function engineCached() {
  if (!engineSupported()) return false;
  try {
    const c = await caches.open(CACHE);
    for (const k of Object.keys(FILES)) if (!(await cachedOk(c, FILES[k], SIZES[k], TYPE(k)))) return false;
    return true;
  } catch (e) { return false; }
}

let dlPromise = null;
const dlListeners = new Set();
export function downloadEngine(onProgress = () => {}) {
  dlListeners.add(onProgress);
  if (!dlPromise) {
    const notify = p => { for (const f of [...dlListeners]) { try { f(p); } catch (e) { /* ignore */ } } };
    dlPromise = doDownload(notify).catch(rethrow).finally(() => { dlPromise = null; dlListeners.clear(); });
  }
  return dlPromise;
}

// bytes of a download that failed half way, kept in memory so a retry continues instead of starting over
let partial = null;   // { k, parts: Uint8Array[], got }

async function doDownload(onProgress) {
  const reason = unsupportedReason();
  if (reason) throw engineErr(reason);
  const sizes = SIZES;
  const total = sizes.model + sizes.corpus;
  try {   // refuse early when the browser says there is clearly no room (the estimate is optional and may be absent)
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    if (est && est.quota && est.usage != null && est.quota - est.usage < total * 1.1) throw engineErr('quota');
  } catch (e) { if (e && e.code === 'quota') throw e; }
  let c;
  try { c = await caches.open(CACHE); } catch (e) { throw engineErr('cache', e); }
  let done = 0;
  for (const k of Object.keys(FILES)) {
    if (await cachedOk(c, FILES[k], sizes[k], TYPE(k))) { done += sizes[k]; onProgress(done / total); continue; }
    if (!partial || partial.k !== k) partial = { k, parts: [], got: 0 };
    const p = partial;
    let res = null;
    for (let tryRange = p.got > 0; !res; tryRange = false) {
      const plan = tryRange ? resumePlan(p.got, sizes[k]) : { range: null };
      try { res = await fetch(url(k), { cache: 'no-store', headers: plan.range ? { Range: plan.range } : {} }); }
      catch (e) { if (tryRange) { p.parts = []; p.got = 0; continue; } throw engineErr('network', e); }   // Range refused (CORS...): start over once
      if (!res.ok || !res.body) { if (tryRange) { res = null; p.parts = []; p.got = 0; continue; } throw engineErr('network'); }
      if (!plan.range || !continuesAt(res.status, res.headers.get('Content-Range'), p.got)) { p.parts = []; p.got = 0; }   // full body: restart this file
    }
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        p.parts.push(value); p.got += value.length;
        onProgress(Math.min(0.999, (done + p.got) / total));
      }
    } catch (e) { throw engineErr('network', e); }     // bytes already read stay in `partial` for the retry
    // a truncated download must never be cached as the model (the bytes are kept: the retry fetches only the rest)
    // only the exact size is the published file: fewer bytes = cut short (the retry fetches the rest), more = corrupt (start over)
    if (p.got !== sizes[k]) { if (p.got > sizes[k]) partial = null; throw engineErr('incomplete'); }
    try {
      await c.put(FILES[k], new Response(new Blob(p.parts), { headers: { 'Content-Type': TYPE(k), 'X-Noor-Size': String(sizes[k]) } }));
    } catch (e) { partial = null; throw engineErr(classifyEngineError(e).code, e); }
    partial = null;
    done += sizes[k];
  }
  onProgress(1);
}

export async function removeEngine() {
  partial = null;
  try { await caches.delete(CACHE); } catch (e) { /* ignore */ }
  if (worker) { try { worker.terminate(); } catch (e) {} worker = null; ready = null; }
}

let worker = null, ready = null, cur = null, nextSid = 1, counts = {};
const INIT_TIMEOUT = 45000, STOP_TIMEOUT = 20000;

function resetWorkerState() {
  if (worker) { try { worker.terminate(); } catch (e) { /* ignore */ } }
  worker = null; ready = null; cur = null;
}

export function openEngine() {
  if (ready) return ready;
  const p = (async () => {
    const why = unsupportedReason();
    if (why) throw engineErr(why);
    const c = await caches.open(CACHE);
    const [m, j] = await Promise.all([c.match(FILES.model), c.match(FILES.corpus)]);
    if (!m || !j) throw engineErr('not_downloaded');
    // the 5 MB corpus goes over as raw bytes and is parsed in the worker (no JSON parse + structured clone on the UI thread)
    const [model, corpus] = await Promise.all([m.arrayBuffer(), j.arrayBuffer()]);
    const w = new Worker(new URL('./quran-worker.js', import.meta.url), { type: 'module' });
    worker = w;
    let timer;
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('engine init timeout')), INIT_TIMEOUT);
      w.onmessage = ev => {
        const d = ev.data || {};
        if (d.type === 'ready') resolve();
        else if (d.type === 'error' && !cur) reject(new Error(d.message));
        else route(d);
      };
      w.onerror = e => reject(new Error((e && e.message) || 'worker'));
      const wasmPaths = new URL(import.meta.env.BASE_URL + 'ort/', location.href).href;
      w.postMessage({ type: 'init', model, corpus, wasmPaths }, [model, corpus]);
    }).finally(() => clearTimeout(timer));
    w.onmessage = ev => route(ev.data || {});
    w.onerror = e => { if (cur && cur.handlers.onError) cur.handlers.onError((e && e.message) || 'worker'); };
    return { start, startFree, relock, pcm, stop, cancel, counts: () => counts };
  })();
  const guarded = p.catch(rethrow);        // callers get an Error with .code and a readable Arabic .message
  ready = guarded;
  guarded.catch(() => { if (ready === guarded) resetWorkerState(); });
  return guarded;
}

function finishStop(c, words) {
  if (c.timer) { clearTimeout(c.timer); c.timer = null; }
  c.done = true; c.result = words;
  const rs = c.stopResolvers; c.stopResolvers = [];
  for (const r of rs) r(words);
}

function route(d) {
  if (!cur || d.sid !== cur.sid) return;          // stale message from an abandoned session
  const c = cur;
  if (d.type === 'counts') counts = { ...counts, ...(d.counts || {}) };
  else if (d.type === 'verdicts') c.handlers.onVerdicts(d.words);
  else if (d.type === 'issue') c.handlers.onIssue(d.issue);
  else if (d.type === 'slow') c.handlers.onSlow();
  else if (d.type === 'relocate_suggest') c.handlers.onRelocate(d.surah | 0);
  else if (d.type === 'stopped') finishStop(c, d.words || []);
  else if (d.type === 'error') { if (c.handlers.onError) c.handlers.onError(d.message); finishStop(c, []); }
}

function start(s, from, to, h = {}) { return begin({ s, from, to }, h); }
function startFree(h = {}, opts = {}) {
  const hint = opts && opts.hint && opts.hint.surah > 0 && opts.hint.ayah > 0 ? { surah: opts.hint.surah | 0, ayah: opts.hint.ayah | 0 } : null;
  return begin({ free: true, hint }, h);
}
function begin(msg, h) {
  if (!worker) throw new Error('engine not open');
  if (cur && !cur.done) worker.postMessage({ type: 'cancel', sid: cur.sid });
  if (cur) finishStop(cur, []);
  counts = {};
  const sid = nextSid++;
  cur = {
    sid, stopResolvers: [], done: false, result: null, timer: null,
    handlers: {
      onVerdicts: h.onVerdicts || (() => {}), onIssue: h.onIssue || (() => {}),
      onError: h.onError || null, onSlow: h.onSlow || (() => {}), onRelocate: h.onRelocate || (() => {}),
    },
  };
  worker.postMessage({ type: 'start', sid, ...msg });
  return sid;
}
/** Free recitation: forget the surah lock and run discovery again (the reciter moved on / the view is on the wrong surah). */
function relock() {
  if (worker && cur && !cur.done) worker.postMessage({ type: 'relock', sid: cur.sid });
}
function pcm(samples) {
  if (!worker || !cur || cur.done) return;
  const copy = new Float32Array(samples);       // the recorder may reuse its buffer
  worker.postMessage({ type: 'pcm', sid: cur.sid, samples: copy }, [copy.buffer]);
}
function stop() {
  const c = cur;
  if (!worker || !c) return Promise.resolve([]);
  if (c.done) return Promise.resolve(c.result || []);
  return new Promise(resolve => {
    c.stopResolvers.push(resolve);
    if (c.timer) return;                          // a stop is already in flight: share its result
    worker.postMessage({ type: 'stop', sid: c.sid });
    c.timer = setTimeout(() => {
      c.timer = null;
      if (cur === c) { try { worker.postMessage({ type: 'cancel', sid: c.sid }); } catch (e) { /* ignore */ } }
      finishStop(c, []);
    }, STOP_TIMEOUT);
  });
}
function cancel() {
  const c = cur;
  if (!c) return;
  cur = null;
  if (worker) { try { worker.postMessage({ type: 'cancel', sid: c.sid }); } catch (e) { /* ignore */ } }
  finishStop(c, []);
}

const RANK = { pending: 0, ok: 1, unsure: 2, skipped: 3, wrong: 4 };

/** Map engine verdicts (a, w 0-based) onto flat word indices of the passage. groups: [{a, start, end}] (one surah), or
 *  [{s, a, start, end}] for a free recitation spanning surahs (then verdicts are matched on s too and counts keyed 's:a').
 *  engineCounts: { [a]: n } engine words per ayah; when it differs from the app's split an engine word w
 *  covers app indices [floor(w*n/en), floor((w+1)*n/en)) (at least one). */
export function mapVerdicts(words, groups, engineCounts = counts) {
  const out = new Map();
  const withS = groups.length > 0 && groups[0].s != null;
  const key = withS ? x => x.s + ':' + x.a : x => x.a;
  const byA = new Map(groups.map(g => [key(g), g]));
  for (const v of words) {
    const k0 = key(v), g = byA.get(k0); if (!g) continue;
    const n = g.end - g.start, en = engineCounts[k0] | 0;
    let lo = v.w, hi = v.w + 1;
    if (en && en !== n) {
      lo = Math.floor(v.w * n / en);
      hi = Math.floor((v.w + 1) * n / en);
      if (hi <= lo) hi = lo + 1;
    }
    for (let k = lo; k < hi; k++) {
      if (k < 0 || k >= n) continue;
      const i = g.start + k, prev = out.get(i);
      // two engine words on one app word: the worse verdict wins
      if (!prev || RANK[v.st] > RANK[prev.st]) out.set(i, v);
    }
  }
  return out;
}

/** Free recitation: the ayahs actually covered, as contiguous ranges per surah in Quran order: [{ s, from, to }].
 *  An ayah counts when any of its words was judged (not pending) or an issue named it (extraKeys 's:a', e.g. a
 *  skipped ayah). A hole of up to maxGap ayahs inside a surah stays in the range (those words were skipped);
 *  a longer jump starts a new range. minRead > 0 drops ranges with fewer than minRead words judged 'ok'. */
export function freeSegments(words, extraKeys = [], maxGap = 2, minRead = 0) {
  const set = new Set();
  for (const v of words || []) if (v && v.st !== 'pending' && v.s > 0 && v.a > 0) set.add(v.s * 1000 + v.a);
  for (const k of extraKeys || []) { const [s, a] = String(k).split(':').map(Number); if (s > 0 && a > 0) set.add(s * 1000 + a); }
  const out = [];
  for (const sa of [...set].sort((x, y) => x - y)) {
    const s = Math.floor(sa / 1000), a = sa % 1000, last = out[out.length - 1];
    if (last && last.s === s && a - last.to <= maxGap + 1) last.to = a;
    else out.push({ s, from: a, to: a });
  }
  if (minRead > 0) {                             // a stretch with fewer than minRead words read ok is a false lock, not a recitation
    const okN = (g) => (words || []).filter(v => v && v.st === 'ok' && v.s === g.s && v.a >= g.from && v.a <= g.to).length;
    return out.filter(g => okN(g) >= minRead);
  }
  return out;
}
