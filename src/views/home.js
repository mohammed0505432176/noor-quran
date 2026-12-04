// Home dashboard.
import { S, dayStat, streak, totalRead, dueReviews } from '../core/store.js';
import { loadQuran, surahName, ayah, ayahCount, SURAH_COUNT } from '../core/quran.js';
import { pageOf } from '../core/pages.js';
import { ayahOfDay } from '../core/ayah-of-day.js';
import { esc, icon, N } from '../ui.js';

function greeting() {
  const h = new Date().getHours();
  const g = h < 12 ? 'صباح الخير' : 'مساء الخير';
  const n = (S.profile.name || '').trim();
  return n ? `${g}، ${n}` : g;
}

function dateLine() {
  const d = new Date();
  let hj = '', gr = '';
  try { hj = new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura', { day: 'numeric', month: 'long', year: 'numeric' }).format(d); } catch (e) { /* no locale data */ }
  try { gr = new Intl.DateTimeFormat('ar', { weekday: 'long', day: 'numeric', month: 'long' }).format(d); } catch (e) { /* no locale data */ }
  return [hj, gr].filter(Boolean).join(' · ');
}

/** The ayah of today (core/ayah-of-day.js). */
const ayahOfToday = () => ayahOfDay(new Date(), ayahCount, SURAH_COUNT);

function fmtCountdown(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const p = x => String(x).padStart(2, '0').replace(/\d/g, d => '٠١٢٣٤٥٦٧٨٩'[d]);
  return `${p(h)}:${p(m)}:${p(s)}`;
}

export default {
  async render(el) {
    let alive = true;
    const timers = [];
    const done = dayStat(0).a;
    const goal = S.settings.goal || 10;
    const due = dueReviews();
    const last = S.last;

    try { await loadQuran(); } catch (e) { /* offline fallback below */ }
    if (!alive) return;
    let ad = null;
    try { ad = ayahOfToday(); } catch (e) { ad = null; }

    // ONE primary card: next step = due reviews > last position > start with ayah of the day
    let cardMsg, cardBtn, cardGo;
    if (due.length) {
      cardMsg = `لديك ${N(due.length)} مقاطع للمراجعة`; cardBtn = 'ابدأ المراجعة'; cardGo = 'review';
    } else if (last && last.s) {
      let pg = '';
      try { pg = `صفحة ${N(pageOf(last.s, last.a))}`; } catch (e) { pg = ''; }
      cardMsg = `تابع من حيث توقفت: سورة ${surahName(last.s)}، آية ${N(last.a)}${pg ? ' · ' + pg : ''}`; cardBtn = 'تابع'; cardGo = `mushaf/${last.s}?a=${last.a}`;
    } else {
      cardMsg = 'ابدأ بآية اليوم'; cardBtn = 'ابدأ'; cardGo = ad ? `mushaf/${ad.s}?a=${ad.a}` : 'mushaf/1';
    }
    const goalLine = done > 0
      ? `<span class="hm-goal-t">هدف اليوم: ${N(Math.min(done, goal))} من ${N(goal)} آيات</span>`
      : `<span class="hm-goal-t">هدف اليوم: ابدأ بآية</span>`;
    const pct = Math.round(Math.min(1, goal > 0 ? done / goal : 0) * 100);
    const wirdCard = `<section class="card hm-wird" aria-label="وردك اليوم">
      <div class="hm-wird-h">وردك اليوم</div>
      <p class="hm-wird-msg">${esc(cardMsg)}</p>
      <div class="hm-goal-line">${goalLine}<div class="progress" role="progressbar" aria-label="هدف اليوم" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div></div>
      <button class="btn hm-wird-btn" data-go="${esc(cardGo)}">${esc(cardBtn)}</button></section>`;

    // latest 3 bookmarks (real data only: S.bookmarks); the row is omitted when there are none
    let bmRow = '';
    try {
      const bms = (Array.isArray(S.bookmarks) ? S.bookmarks : []).filter(b => b && b.s >= 1 && b.s <= SURAH_COUNT && b.a >= 1)
        .slice().sort((x, y) => (y.at || 0) - (x.at || 0)).slice(0, 3);
      if (bms.length) {
        bmRow = `<div class="hm-bms" role="group" aria-label="علاماتي"><span class="hm-bms-t muted small">${icon('bookmark', 16)} علاماتي</span>` +
          bms.map(b => `<button class="hm-bm" data-go="mushaf/${b.s}?a=${b.a}" aria-label="${esc(surahName(b.s))} آية ${N(b.a)}">${esc(surahName(b.s))} · ${N(b.a)}</button>`).join('') + `</div>`;
      }
    } catch (e) { bmRow = ''; }

    const adCard = ad ? `<div class="card hm-ayah">
      <div class="hm-ayah-tag">آية اليوم</div>
      <p class="quran hm-ayah-text">${esc(ayah(ad.s, ad.a))}</p>
      <p class="muted small hm-ayah-ref">${esc(surahName(ad.s))} · ${N(ad.a)}</p>
      <div class="row">
        <button class="btn sm" data-go="mushaf/${ad.s}?a=${ad.a}">${icon('play', 18)} استمع</button>
        <button class="btn sm ghost" data-go="ai?s=${ad.s}&a=${ad.a}">${icon('spark', 18)} تفسير بالذكاء</button>
      </div></div>` : '';

    let open = false;
    try { open = localStorage.getItem('hm-more-open') === '1'; } catch (e) { open = false; }

    el.innerHTML = `
      <header class="hm-head"><div><div class="hm-date muted small">${esc(dateLine())}</div><h1 class="page-title">${esc(greeting())}</h1></div></header>
      <div class="card hero hm-prayer"><div id="prayer-box"></div></div>
      ${wirdCard}
      <details class="hm-more mt" id="hm-more"${open ? ' open' : ''}>
        <summary>المزيد</summary>
        <div class="hm-more-body">
          ${adCard}
          ${bmRow}
          <div class="grid-3">
            <div class="stat"><b>${icon('fire', 20)} ${N(streak())}</b><span>أيام متتالية</span></div>
            <div class="stat"><b>${N(totalRead())}</b><span>آية مقروءة</span></div>
            <div class="stat"><b>${N(S.rec.length)}</b><span>تسميع</span></div>
          </div>
          <div id="fam-box"></div>
          <button class="k-entry mt" data-go="kids"><span class="k-entry-art"><img class="k-art" src="${import.meta.env.BASE_URL}kids/photo/mascot.webp" alt="طفل يبتسم ويحمل نجمة"></span>
              <span style="flex:1"><b>ركن الأطفال ✨</b><small>تعلّم ممتع بالصوت والنجوم</small></span></button>
        </div>
      </details>`;

    const more = el.querySelector('#hm-more');
    if (more) more.addEventListener('toggle', () => {
      try { localStorage.setItem('hm-more-open', more.open ? '1' : '0'); } catch (e) { /* storage blocked */ }
    });

    // Next prayer (lazy)
    const box = el.querySelector('#prayer-box');
    const fallback = () => {
      if (box) box.innerHTML = `<div class="hm-pr" data-go="prayer" style="cursor:pointer"><span class="hm-ic sm" style="--t:var(--tint-b)">${icon('mosque', 20)}</span><b class="hm-grow">مواقيت الصلاة</b><span class="muted">فعّل المواقيت</span></div>`;
    };
    try {
      const p = await import('../core/prayer.js');
      if (!alive) return;
      const cfg = p.currentConfig();
      if (!cfg.known) fallback();
      else {
        const np = p.nextPrayer(new Date(), cfg);
        box.innerHTML = `<div class="hm-pr" data-go="prayer" style="cursor:pointer"><span class="hm-ic sm" style="--t:var(--tint-b)">${icon('mosque', 20)}</span>
          <b class="hm-grow">${esc(np.name)} <span class="muted hm-pr-t">${esc(p.formatTime(np.time))}</span></b>
          <b class="hm-cd gold" id="cd" dir="ltr">--:--:--</b></div>`;
        const cd = box.querySelector('#cd');
        const tick = () => {
          const ms = np.time - Date.now();
          if (cd) cd.textContent = fmtCountdown(ms);
          if (ms <= 0) { clearInterval(iv); }
        };
        const iv = setInterval(tick, 1000);
        timers.push(iv); tick();
      }
    } catch (e) { if (alive) fallback(); }

    // Family rank (lazy, silent on failure)
    (async () => {
      try {
        const fm = await import('../core/family.js');
        if (!fm.getFamily()) return;
        const r = await fm.board(); // cached (60 s)
        if (!alive || !r.family || !r.members.length) return;
        const w = m => Number(m.stats && m.stats.week) || 0;
        const sorted = [...r.members].sort((a, b) => w(b) - w(a));
        const mine = sorted.findIndex(m => m.me), lead = sorted[0];
        const fb = el.querySelector('#fam-box'); if (!fb) return;
        const msg = mine === 0 ? 'أنت في الصدارة هذا الأسبوع 🥇' : `ترتيبك ${N(mine + 1)} من ${N(sorted.length)}`;
        fb.innerHTML = `<div class="card tight mt" data-go="family" style="cursor:pointer"><div class="row" style="align-items:center;flex-wrap:nowrap"><span class="hm-ic sm" style="--t:var(--tint-d)">${icon('home', 20)}</span>
          <div style="flex:1;min-width:0"><div class="muted small">${esc(r.family.name || 'دائرة العائلة')}</div><b>${mine >= 0 ? msg : 'دائرة العائلة'}</b>
          ${mine !== 0 && lead ? `<div class="muted small">المتصدر: ${esc(lead.name)} · ${N(w(lead))} آية</div>` : ''}</div></div></div>`;
      } catch (e) { /* silent */ }
    })();

    return () => { alive = false; timers.forEach(clearInterval); };
  }
};
