// Arabic text normalization shared by the corpus loader and the search/verification code.

/** Strip diacritics, tatweel and Quranic marks; unify letter variants. Keeps Arabic letters, digits and spaces. */
export function plain(s: string): string {
  return String(s ?? "")
    .replace(/[ؐ-ًؚ-ٰٟۖ-ۭـ‌-‏]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/ؤ/g, "و").replace(/ئ/g, "ي").replace(/ء/g, "")
    .replace(/[^ء-ي0-9\s]/g, " ")
    .replace(/\s+/g, " ").trim();
}

/** Light stemming of one plain word: drop the article and attached conjunction/preposition. */
export function stem(w: string): string {
  const x = w.replace(/^(وبال|فبال|وكال|وال|فال|بال|كال|ولل|فلل|لل|ال)/, "");
  return x.length >= 2 ? x : w;
}

/** Search form of a text: plain + light stemming, space separated. */
export function searchForm(s: string): string {
  return plain(s).split(" ").filter(Boolean).map(stem).join(" ");
}

const STOP = new Set(searchForm(`ما ماذا هل كيف لماذا لما متي اين من عن في علي الي إلى على ان أن إن او أو ثم و هو هي هم هن انا انت انتم نحن هذا هذه ذلك تلك هؤلاء التي الذي الذين اللاتي كان كانت يكون تكون قد لا لم لن مع كل بعض غير بين عند اذا إذا لو حتى ايه ايش وش شو يا اريد ابي ابغي ابغى عطني اعطني اشرح وضح فسر تفسير معنى معني شرح اذكر لي لنا له لها لهم به بها فيه فيها منه منها عنه عنها ذكر قال يقول قيل الله سبحانه تعالى النبي الرسول رسول صلى عليه وسلم السلام حديث احاديث آية آيات الآية سورة السورة القرآن قرآن كريم الكريم شيء يعني ممكن هناك هنا جدا كثير اكثر افضل ما هو ما هي حكم فضل عليكم عليك عليهم عليها علينا السلام سلام مرحبا اهلا شكرا جزاك خيرا ورحمه وبركاته صباح مساء الخير`).split(" "));

/** Content keywords of a question (search form), most specific (longest) first. */
export function keywords(q: string, max = 6): string[] {
  const seen = new Set<string>();
  for (const w of searchForm(q).split(" ")) if (w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w)) seen.add(w);
  return [...seen].sort((a, b) => b.length - a.length).slice(0, max);
}
