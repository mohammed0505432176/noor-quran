// Grounding for the assistant: retrieve Quran ayahs (with Tafsir al-Muyassar) and graded hadith from Postgres,
// put them in the system prompt as the only allowed evidence, then verify every quotation in the answer.
import { plain, searchForm, keywords } from "./arabic.ts";

type Query = (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
export type Source =
  | { id: string; kind: "quran"; s: number; a: number; surah: string; ref: string; text: string; tafsir: string }
  | { id: string; kind: "hadith"; book: string; num: string; grade: string; grader: string; ref: string; text: string };

const NAMED: [RegExp, number, number, number?][] = [
  [/ايه الكرسي/, 2, 255], [/ايه الدين/, 2, 282], [/ايه النور/, 24, 35],
  [/خواتيم (سوره )?البقره|اخر (ايتين|ايات) (من )?(سوره )?البقره/, 2, 285, 286],
];
const SAHIHAYN = ["صحيح البخاري", "صحيح مسلم"];
const tsq = (words: string[], op: "|" | "&") => words.map((w) => `${w}:*`).join(` ${op} `);
const phrase = (p: string) => searchForm(p).split(" ").filter(Boolean).join(" <-> ");

/** The part of a hadith worth showing: from just before the Prophet's words, bounded. */
function excerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  const i = text.indexOf("صلى الله عليه وسلم");
  const from = i > 120 ? i - 120 : 0;
  const cut = text.slice(from, from + max);
  return (from ? "… " : "") + cut + (from + max < text.length ? " …" : "");
}

export function makeGrounding(q: Query) {
  let surahs: { s: number; name: string; plain: string; bare: string; ayahs: number; kind: string }[] | null = null;
  let mushaf: string[] | null = null; // per surah, plain text of all its ayahs in both spellings (for quote verification)

  async function loadSurahs() {
    if (!surahs) {
      const r = await q("select s, name, plain_name, ayahs, kind from noor_surahs order by s");
      surahs = r.rows.map((x) => ({ s: x.s, name: x.name, plain: x.plain_name, bare: x.plain_name.replace(/^ال/, ""), ayahs: x.ayahs, kind: x.kind }));
    }
    return surahs;
  }
  async function loadMushaf() {
    if (!mushaf) {
      // simple spelling (الصلاة) and Uthmani spelling (الصلوة) differ, and the model may quote either
      const r = await q("select string_agg(plain, ' ' order by a) t, string_agg(uthmani, ' ' order by a) u from noor_quran group by s");
      mushaf = r.rows.flatMap((x) => [" " + x.t + " ", " " + plain(x.u) + " "]);
    }
    return mushaf;
  }

  /** Explicit references in the question: "2:255", "سورة البقرة آية 255", named ayahs, or a whole (short) surah. */
  async function explicitRefs(text: string): Promise<{ refs: [number, number][]; phrases: string[]; used: Set<string> }> {
    const p = plain(text), refs: [number, number][] = [], phrases: string[] = [], used = new Set<string>();
    const list = await loadSurahs();
    for (const m of p.matchAll(/(\d{1,3})\s*[:：]\s*(\d{1,3})/g)) {
      const s = Number(m[1]), a = Number(m[2]), su = list[s - 1];
      if (su && a >= 1 && a <= su.ayahs) refs.push([s, a]);
    }
    for (const [re, s, a, b] of NAMED) {
      const hit = p.match(re);
      if (!hit) continue;
      for (const w of searchForm(hit[0]).split(" ")) used.add(w);
      for (let x = a; x <= (b ?? a); x++) refs.push([s, x]);
    }
    for (const m of p.matchAll(/سوره\s+(\S+)(?:\s+(\S+))?/g)) {
      const w1 = m[1].replace(/^ال/, ""), two = (m[1] + " " + (m[2] ?? "")).replace(/^ال/, "").trim();
      const su = list.find((x) => x.bare === two) ?? list.find((x) => x.bare === w1);
      if (!su) continue;
      for (const w of searchForm(su.plain).split(" ")) used.add(w);
      const after = p.slice(m.index ?? 0, (m.index ?? 0) + 60);
      const n = after.match(/(?:الايه|ايه|الايات|ايات|رقم)\s*(\d{1,3})/);
      if (n && Number(n[1]) >= 1 && Number(n[1]) <= su.ayahs) { refs.push([su.s, Number(n[1])]); continue; }
      for (let a = 1; a <= Math.min(su.ayahs, su.ayahs <= 8 ? su.ayahs : 3); a++) refs.push([su.s, a]);
      const first = (await q("select plain from noor_quran where s = $1 and a = 1", [su.s])).rows[0]?.plain ?? "";
      const opening = String(first).split(" ").slice(0, 4).join(" ");
      if (opening.split(" ").length >= 3) phrases.push(opening); // hadith about a surah usually quote its opening words
    }
    const seen = new Set<string>();
    return { refs: refs.filter(([s, a]) => !seen.has(s + ":" + a) && seen.add(s + ":" + a)).slice(0, 8), phrases, used };
  }

  async function retrieve(messages: { role: string; content: string }[]): Promise<Source[]> {
    const users = messages.filter((m) => m.role === "user").map((m) => m.content);
    const last = users[users.length - 1] ?? "";
    let kw = keywords(last);
    if (kw.length < 2 && users.length > 1) kw = [...new Set([...kw, ...keywords(users[users.length - 2])])].slice(0, 6);
    const { refs, phrases, used } = await explicitRefs(last);
    kw = kw.filter((w) => !used.has(w));
    const list = await loadSurahs();
    const out: Source[] = [];
    const addAyah = (x: any) => {
      if (out.some((o) => o.kind === "quran" && o.s === x.s && o.a === x.a)) return;
      const su = list[x.s - 1];
      out.push({ id: "", kind: "quran", s: x.s, a: x.a, surah: su.name, ref: `سورة ${su.name}، الآية ${x.a}`, text: x.uthmani, tafsir: x.tafsir });
    };
    if (refs.length) {
      const r = await q(`select s, a, uthmani, tafsir from noor_quran where (s, a) in (${refs.map((_, i) => `($${2 * i + 1}::smallint, $${2 * i + 2}::smallint)`).join(",")}) order by s, a`, refs.flat());
      r.rows.forEach(addAyah);
    }
    const need = kw.length >= 2 ? 2 : 1;
    const hitsSql = (col: string) => kw.map((_, i) => `(${col} @@ to_tsquery('simple', $${i + 2}))::int`).join(" + ") || "0";
    if (kw.length && !refs.length) { // an explicit reference already names the ayahs: keyword hits would only add noise
      const r = await q(
        `select s, a, uthmani, tafsir, ${hitsSql("v")} as hits, ts_rank(v, to_tsquery('simple', $1)) as rank
           from noor_quran where v @@ to_tsquery('simple', $1) order by hits desc, rank desc limit 12`,
        [tsq(kw, "|"), ...kw.map((w) => `${w}:*`)]);
      const best = r.rows.filter((x) => x.hits >= need);
      (best.length ? best : r.rows).slice(0, best.length ? 5 : 3).forEach(addAyah);
    }
    const hadith: any[] = [];
    for (const p of phrases) {
      const r = await q(
        `select book, num, grade, grader, text from noor_hadith where v @@ to_tsquery('simple', $1)
          order by (book = any($2)) desc, length(text) asc limit 3`, [phrase(p), SAHIHAYN]);
      hadith.push(...r.rows);
    }
    if (kw.length) {
      const r = await q(
        `select book, num, grade, grader, text, ${hitsSql("v")} as hits, ts_rank(v, to_tsquery('simple', $1)) as rank
           from noor_hadith where v @@ to_tsquery('simple', $1)
          order by hits desc, (book = any($${kw.length + 2})) desc, rank desc limit 15`,
        [tsq(kw, "|"), ...kw.map((w) => `${w}:*`), SAHIHAYN]);
      const best = r.rows.filter((x) => x.hits >= need);
      hadith.push(...(best.length ? best : r.rows.slice(0, 3)));
    }
    const seenH = new Set<string>();
    for (const h of hadith) {
      const key = h.book + "#" + h.num;
      if (seenH.has(key)) continue;
      seenH.add(key);
      // bounded: the free tiers allow about 8k tokens a minute, and the matn is what matters
      out.push({ id: "", kind: "hadith", book: h.book, num: h.num, grade: h.grade, grader: h.grader, ref: `${h.book}، رقم ${h.num}`, text: excerpt(h.text, 600) });
      if (seenH.size >= 3) break;
    }
    let qi = 0, hi = 0;
    for (const s of out) s.id = s.kind === "quran" ? `ق${++qi}` : `ح${++hi}`;
    return out;
  }

  function promptBlock(sources: Source[]): string {
    const lines = sources.map((s) => s.kind === "quran"
      ? `[${s.id}] ${s.ref}\nنص الآية: ﴿${s.text}﴾\nالتفسير الميسر: ${s.tafsir}`
      : `[${s.id}] ${s.ref} — درجته: ${s.grade} (${s.grader})\nنصه: ${s.text}`);
    return `
# المصادر الموثقة المرفقة (من المصحف والتفسير الميسر وكتب الحديث المعتمدة)
${lines.length ? lines.join("\n\n") : "لا توجد مصادر مطابقة لهذا السؤال في قاعدة المصادر."}

# قواعد إلزامية للمسائل الدينية (العقيدة، الأحكام، الفضائل، معاني الآيات والأحاديث)
1. لا تذكر آية إلا إذا كانت في المصادر المرفقة، وانقلها حرفياً بين ﴿ ﴾ ثم ضع رمزها مثل [ق1].
2. لا تذكر حديثاً إلا إذا كان في المصادر المرفقة، وانقل موضع الشاهد منه حرفياً بين « » ثم ضع رمزه مثل [ح1] واذكر مصدره ودرجته.
3. اشرح معاني الآيات بالاعتماد على التفسير الميسر المرفق فقط، وانسب الشرح إليه.
4. اقرأ المصادر كلها جيداً قبل الحكم بعدم وجود جواب: كثيراً ما يأتي موضع الشاهد في الحديث بعد الإسناد. فإن لم تكفِ فعلاً فقل بوضوح إنك لم تجد في المصادر الموثقة المتاحة نصاً في هذه المسألة (بلا علامات اقتباس)، وانصح بسؤال أهل العلم. لا تكمل من ذاكرتك ولا تخمّن.
5. لا تنسب إلى الله أو إلى النبي ﷺ أو إلى الصحابة أو العلماء أي قول ليس في المصادر المرفقة.
6. لا تُفتِ في المسائل الفقهية الخلافية؛ اعرض ما في المصادر وانصح بسؤال عالم ثقة.
7. إن كانت بعض المصادر غير متصلة بالسؤال فتجاهلها ولا تذكرها.
أما الأمور العملية (خطط الحفظ، التحفيز، تنظيم الوقت، أساسيات التجويد) فأجب عنها مباشرة، مع الالتزام بالقاعدتين 1 و2 عند أي اقتباس.`;
  }

  /** Remove misquoted ayahs, flag unsourced hadith quotes, drop citation tags that point nowhere. */
  async function verify(answer: string, sources: Source[]): Promise<{ text: string; changed: boolean; removed: number; flagged: number }> {
    const corpus = await loadMushaf();
    const inQuran = (t: string) => { const p = " " + plain(t) + " "; return p.trim().length > 0 && corpus.some((c) => c.includes(p)); };
    const known = sources.map((s) => plain(s.kind === "quran" ? s.text + " " + s.tafsir : s.text));
    const bags = known.map((k) => new Set(k.split(" ")));
    // verbatim, or a faithful quote: nearly every word of it is in one and the same source (word order may differ)
    const inSources = (t: string) => {
      const p = plain(t);
      if (known.some((k) => k.includes(p))) return true;
      const words = p.split(" ").filter((w) => w.length >= 2);
      return words.length > 0 && bags.some((b) => words.filter((w) => b.has(w)).length / words.length >= 0.85);
    };
    let removed = 0, flagged = 0;
    let text = answer.replace(/﴿([^﴾]{2,1500})﴾/g, (all, body: string) => {
      const parts = body.split(/[۝\d٠-٩()]+/).map((x) => x.trim()).filter((x) => plain(x).length > 0);
      if (parts.length && parts.every(inQuran)) return all;
      removed++;
      return "﴿…﴾ (حُذف اقتباس لم يطابق نص المصحف)";
    });
    text = text.replace(/«([^»]{2,1500})»/g, (all, body: string) => {
      if (plain(body).split(" ").length < 4 || /لم اجد/.test(plain(body))) return all;
      if (inSources(body) || inQuran(body)) return all;
      flagged++;
      return all + " ⚠️(لم يُعثر على هذا اللفظ في المصادر الموثقة المرفقة)";
    });
    text = text.replace(/[【〔［]\s*((?:ق|ح)\d{1,2})\s*[】〕］]/g, "[$1]"); // models sometimes use full-width brackets for the tags
    const ids = new Set(sources.map((s) => s.id));
    text = text.replace(/\[((?:ق|ح)\d{1,2})\]/g, (all, id: string) => (ids.has(id) ? all : ""));
    return { text, changed: text !== answer, removed, flagged };
  }

  return { retrieve, promptBlock, verify };
}
export type Grounding = ReturnType<typeof makeGrounding>;
