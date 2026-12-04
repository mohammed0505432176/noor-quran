// Loads the grounding corpus into Neon: Quran (Uthmani + clean text + Tafsir al-Muyassar) and graded hadith.
// Run once (idempotent): node --env-file=.env.local scripts/load-corpus.ts
// Sources: api.alquran.cloud (Tanzil text, King Fahd Complex Muyassar) and github.com/fawazahmed0/hadith-api.
import pg from "pg";
import { plain, searchForm } from "../src/arabic.ts";

const db = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL });
await db.connect();
await db.query("truncate noor_surahs, noor_quran, noor_hadith restart identity");
const get = async (u: string) => { const r = await fetch(u); if (!r.ok) throw new Error(u + " " + r.status); return r.json() as any; };

async function insertMany(table: string, cols: string[], rows: unknown[][], conflict: string) {
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500), params: unknown[] = [];
    const values = chunk.map((r) => "(" + r.map((v) => { params.push(v); return "$" + params.length; }).join(",") + ")").join(",");
    await db.query(`insert into ${table} (${cols.join(",")}) values ${values} on conflict ${conflict} do nothing`, params);
  }
}

// ---------- Quran ----------
const [uth, clean, tf] = await Promise.all(["quran-uthmani", "quran-simple-clean", "ar.muyassar"].map((e) => get("https://api.alquran.cloud/v1/quran/" + e)));
const surahs: unknown[][] = [], ayahs: unknown[][] = [];
uth.data.surahs.forEach((su: any, i: number) => {
  const name = String(su.name).replace(/^سُورَةُ\s*/, "");
  surahs.push([su.number, name, plain(name), su.ayahs.length, su.revelationType === "Meccan" ? "مكية" : "مدنية"]);
  su.ayahs.forEach((ay: any, j: number) => {
    let u = ay.text as string, c = clean.data.surahs[i].ayahs[j].text as string;
    // the API prefixes the basmala to the first ayah of every surah except al-Fatiha and at-Tawba: it is not part of that ayah
    if (su.number !== 1 && j === 0 && plain(c).startsWith("بسم الله الرحمن الرحيم ")) {
      u = u.trim().split(/\s+/).slice(4).join(" ");
      c = c.trim().split(/\s+/).slice(4).join(" ");
    }
    const t = tf.data.surahs[i].ayahs[j].text as string;
    ayahs.push([su.number, ay.numberInSurah, u.trim(), c.trim(), t.trim(), plain(c), searchForm(c), searchForm(t)]);
  });
});
await insertMany("noor_surahs", ["s", "name", "plain_name", "ayahs", "kind"], surahs, "(s)");
await insertMany("noor_quran", ["s", "a", "uthmani", "clean", "tafsir", "plain", "sa", "st"], ayahs, "(s, a)");
console.log("quran", surahs.length, "surahs", ayahs.length, "ayahs");

// ---------- Hadith (sahih/hasan only) ----------
const AR: Record<string, string> = { "sahih": "صحيح", "hasan": "حسن", "hasan sahih": "حسن صحيح", "sahih lighairihi": "صحيح لغيره", "hasan lighairihi": "حسن لغيره" };
const BOOKS: [string, string, string | null][] = [
  ["bukhari", "صحيح البخاري", null], ["muslim", "صحيح مسلم", null],
  ["abudawud", "سنن أبي داود", "Al-Albani"], ["tirmidhi", "جامع الترمذي", "Al-Albani"], ["nasai", "سنن النسائي", "Al-Albani"],
  ["ibnmajah", "سنن ابن ماجه", "Al-Albani"], ["malik", "موطأ مالك", "Salim al-Hilali"],
];
const GRADER_AR: Record<string, string> = { "Al-Albani": "الألباني", "Salim al-Hilali": "سليم الهلالي" };
for (const [key, book, grader] of BOOKS) {
  const j = await get(`https://cdn.jsdelivr.net/gh/fawazahmed0/hadith-api@1/editions/ara-${key}.min.json`);
  const rows: unknown[][] = [];
  for (const h of j.hadiths) {
    const text = String(h.text ?? "").replace(/[‌-‏]/g, "").replace(/\s+/g, " ").trim();
    if (text.length < 20) continue;
    const n = Number(key === "muslim" ? h.arabicnumber : h.hadithnumber);
    if (!Number.isFinite(n) || !(n > 0)) continue;
    let grade = "صحيح", by = "من أحاديث الصحيحين";
    if (grader) {
      const g = (h.grades ?? []).find((x: any) => x.name === grader);
      const ar = g && AR[String(g.grade).trim().toLowerCase()];
      if (!ar) continue; // weak, mawquf/maqtu' or ungraded: never offered as evidence
      grade = ar; by = GRADER_AR[grader];
    }
    rows.push([book, String(Math.floor(n)), String(key === "muslim" ? h.hadithnumber : n), text, grade, by, plain(text), searchForm(text)]);
  }
  await insertMany("noor_hadith", ["book", "num", "ref", "text", "grade", "grader", "plain", "sf"], rows, "(book, ref)");
  console.log(book, rows.length, "of", j.hadiths.length);
}
const c = await db.query("select (select count(*) from noor_quran) q, (select count(*) from noor_hadith) h, pg_size_pretty(pg_database_size(current_database())) size");
console.log(c.rows[0]);
await db.end();
