import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plain, searchForm, keywords } from '../src/arabic.ts';
import { makeGrounding } from '../src/sources.ts';

test('plain() unifies spelling and strips diacritics', () => {
  assert.equal(plain('ٱللَّهُ لَآ إِلَٰهَ إِلَّا هُوَ'), 'الله لا اله الا هو');
  assert.equal(plain('الصلاة، والزكاة!'), 'الصلاه والزكاه');
});
test('searchForm() drops attached article and conjunctions', () => {
  assert.equal(searchForm('وبالوالدين إحسانا'), 'والدين احسانا');
});
test('keywords() keeps the content words of a question', () => {
  assert.deepEqual(keywords('ما حكم الغيبة والنميمة؟').sort(), ['غيبه', 'نميمه']);
  assert.deepEqual(keywords('السلام عليكم'), []);
});

// a two-surah fake mushaf: verify() must accept true quotes in either spelling and remove made-up ones
const fake = async (sql) => {
  if (sql.includes('string_agg')) return { rows: [
    { t: 'الله لا اله الا هو الحي القيوم', u: 'ٱللَّهُ لَآ إِلَٰهَ إِلَّا هُوَ ٱلْحَىُّ ٱلْقَيُّومُ' },
    { t: 'واقيموا الصلاه واتوا الزكاه', u: 'وَأَقِيمُوا۟ ٱلصَّلَوٰةَ وَءَاتُوا۟ ٱلزَّكَوٰةَ' }] };
  return { rows: [] };
};
const g = makeGrounding(fake);
const src = [{ id: 'ح1', kind: 'hadith', book: 'صحيح مسلم', num: '811', grade: 'صحيح', grader: '', ref: '', text: 'قال رسول الله صلى الله عليه وسلم احشدوا فإني سأقرأ عليكم ثلث القرآن' }];

test('verify() keeps exact ayahs (simple or Uthmani spelling) and valid citations', async () => {
  const a = 'قال تعالى ﴿ٱلْحَىُّ ٱلْقَيُّومُ﴾ و﴿وأقيموا الصلاة﴾ و﴿وَأَقِيمُوا۟ ٱلصَّلَوٰةَ﴾ وقال ﷺ «سأقرأ عليكم ثلث القرآن» [ح1]';
  const v = await g.verify(a, src);
  assert.equal(v.changed, false);
});
test('verify() removes a made-up ayah, flags an unsourced hadith and drops dangling tags', async () => {
  const v = await g.verify('﴿إن الله يحب كل من صلى في الليل﴾ «من قرأها دخل الجنة بغير حساب» [ح7]', src);
  assert.equal(v.removed, 1);
  assert.equal(v.flagged, 1);
  assert.ok(!v.text.includes('يحب كل من صلى'));
  assert.ok(!v.text.includes('[ح7]'));
});

test('verify() accepts a faithful quote with reordered words, still flags an invented one', async () => {
  const v = await g.verify('«احشدوا فإني سأقرأ عليكم ثلث القرآن قال رسول الله» و«من قال هذا الذكر بنى الله له قصرا في الجنة»', src);
  assert.equal(v.flagged, 1);
  assert.ok(v.text.indexOf('⚠️') > v.text.indexOf('قصرا'));
});
