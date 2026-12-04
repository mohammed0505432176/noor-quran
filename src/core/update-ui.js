// Update prompt (sheet with progress) + the automatic check on app start (Android only; the web updates itself).
import { esc, sheet, toast, N } from '../ui.js';
import { isNative } from './platform.js';
import { CURRENT, checkUpdate, applyUpdate, installDownloaded, updateErrorText, skipVersion, skippedVersion } from './update.js';

let open = null;

/** Retry the installer once when the user comes back from the "install unknown apps" setting. */
async function installOnResume(setMsg) {
  try {
    const { App } = await import('@capacitor/app');
    const h = await App.addListener('resume', async () => {
      h.remove();
      try {
        const r = await installDownloaded();
        setMsg(r === 'permission' ? 'لم يُسمح بالتثبيت بعد. فعّل «السماح من هذا المصدر» ثم ارجع.' : 'اتبع خطوات المثبّت لإكمال التحديث.');
      } catch (e) { setMsg(updateErrorText(e)); }
    });
  } catch (e) { /* ignore */ }
}

export function showUpdateSheet(info, { auto = false } = {}) {
  if (open) return open;
  const mb = info.apk && info.apk.size ? ` (${N((info.apk.size / 1048576).toFixed(1))} ميغابايت)` : '';
  const sh = sheet(`<h3>تحديث جديد متاح ✨</h3>
    <p>الإصدار <b dir="ltr">${esc(info.version)}</b> جاهز${isNative() ? mb : ''}. إصدارك الحالي <span dir="ltr">${esc(CURRENT)}</span>.</p>
    <p class="muted small">${isNative() ? 'يُنزَّل التحديث داخل التطبيق ثم يفتح مثبّت أندرويد. تقدّمك ومحفوظاتك تبقى كما هي.' : 'سيُعاد تحميل الصفحة على الإصدار الجديد.'}</p>
    <div class="progress mt" id="up-bar" hidden><i style="width:0%"></i></div>
    <p class="muted small mt" id="up-msg" aria-live="polite"></p>
    <button class="btn block mt" id="up-go">تحديث الآن</button>
    <button class="btn ghost block mt" id="up-later">${auto ? 'ليس الآن' : 'إغلاق'}</button>`, { onClose: () => { open = null; } });
  open = sh;
  const q = s => sh.querySelector(s);
  const setMsg = t => { q('#up-msg').textContent = t; };
  const go = q('#up-go');
  q('#up-later').onclick = () => { if (auto) skipVersion(info.version); sh.close(); };
  go.onclick = async () => {
    go.disabled = true;
    go.textContent = isNative() ? 'جارٍ التنزيل…' : 'جارٍ التحديث…';
    const bar = q('#up-bar');
    if (isNative()) bar.hidden = false;
    try {
      const r = await applyUpdate(info, f => {
        bar.firstElementChild.style.width = Math.round(f * 100) + '%';
        setMsg(`تم تنزيل ${N(Math.round(f * 100))}٪`);
      });
      if (r === 'installing') { setMsg('اضغط «تحديث» في نافذة أندرويد لإكمال التثبيت.'); go.textContent = 'فتح المثبّت مرة أخرى'; }
      else if (r === 'permission') {
        setMsg('اسمح لتطبيق نور بتثبيت التحديثات من الإعدادات التي فُتحت، ثم ارجع وسيكمل التثبيت.');
        go.textContent = 'متابعة التثبيت';
        installOnResume(setMsg);
      } else if (r === 'browser') { setMsg('فُتحت صفحة التحميل. نزّل الملف وثبّته، وبعدها يصبح التحديث من داخل التطبيق.'); go.textContent = 'تحديث الآن'; }
      if (r !== 'reloading') {
        go.disabled = false;
        // the APK is already downloaded: a second tap only reopens the installer
        if (r === 'installing' || r === 'permission') go.onclick = async () => {
          try { const x = await installDownloaded(); if (x === 'permission') setMsg('فعّل «السماح من هذا المصدر» ثم ارجع.'); } catch (e) { setMsg(updateErrorText(e)); }
        };
      }
    } catch (e) {
      bar.hidden = true;
      setMsg(updateErrorText(e));
      go.disabled = false;
      go.textContent = 'إعادة المحاولة';
    }
  };
  return sh;
}

/** Settings button: check now and report. */
export async function manualCheck(statusEl) {
  const set = t => { if (statusEl) statusEl.textContent = t; };
  set('جارٍ التحقق…');
  try {
    const info = await checkUpdate({ force: true });
    if (info.available) { set(`يتوفر الإصدار ${info.version}`); showUpdateSheet(info); }
    else set('أنت على آخر إصدار ✓');
  } catch (e) { set('تعذّر التحقق، تحقق من الإنترنت'); toast('تعذّر التحقق من التحديثات'); }
}

/** App start (Android): quiet check, prompt once per version unless the user asked "not now" for it. */
export function autoCheckUpdate(delay = 5000) {
  if (!isNative()) return;
  setTimeout(async () => {
    let info;
    try { info = await checkUpdate(); } catch (e) { return; /* offline: try next launch */ }
    if (!info.available || skippedVersion() === info.version) return;
    // never stack on another sheet (welcome, sign-in...): wait until the screen is free, for up to 10 minutes
    for (let i = 0; i < 120 && document.querySelector('.sheet-wrap.open'); i++) await new Promise(r => setTimeout(r, 5000));
    if (!document.querySelector('.sheet-wrap.open')) showUpdateSheet(info, { auto: true });
  }, delay);
}
