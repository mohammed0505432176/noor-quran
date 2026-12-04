// Live check against the Neon corpus: node --env-file=.env.local test/grounding.live.ts
import pg from "pg";
import { makeGrounding } from "../src/sources.ts";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const g = makeGrounding((t, p) => pool.query(t, p as any[]));
const qs = ["ما فضل سورة الإخلاص؟", "اشرح لي آية الكرسي", "ما جزاء الصابرين؟", "هل بر الوالدين واجب؟", "سورة البقرة، الآية 153", "ما حكم الغيبة والنميمة"];
for (const x of qs) {
  const t0 = Date.now();
  const s = await g.retrieve([{ role: "user", content: x }]);
  console.log(`\n## ${x}  (${Date.now() - t0}ms)`);
  for (const o of s) console.log(" ", o.id, o.ref, o.kind === "hadith" ? o.grade : "", "|", o.text.replace(/[ً-ْ]/g, "").slice(0, 110));
}
const src = await g.retrieve([{ role: "user", content: "اشرح لي آية الكرسي" }]);
const ans = "قال تعالى: ﴿ٱللَّهُ لَآ إِلَٰهَ إِلَّا هُوَ ٱلْحَىُّ ٱلْقَيُّومُ﴾ [ق1] وقال: ﴿الله نور قلوب المؤمنين جميعا﴾ [ق9]. وقال ﷺ: «من قرأ آية الكرسي دخل الجنة بلا حساب أبدا»";
console.log("\nverify:", await g.verify(ans, src));
await pool.end();
