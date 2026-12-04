// In-app updates.
//  - Android: the latest GitHub release is checked; its APK is downloaded inside the app (NoorUpdate native plugin),
//    checked (size, sha256, same package, newer versionCode) and handed to the system installer.
//    APKs older than this feature lack the plugin: the release page opens in the browser instead.
//  - Web (PWA): the service worker is updated and the page reloads on the new version.
import { isNative } from './platform.js';

export const REPO = 'mohammed0505432176/noor-quran';
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
export const CURRENT = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0';

const K_CHECK = 'noor-upd-check';   // { at, info } cached result of the last check
const K_SKIP = 'noor-upd-skip';     // version the user chose to skip in the automatic prompt
const CHECK_EVERY = 6 * 3600e3;

/** Numeric dotted-version compare: >0 when a is newer than b. Non-numeric parts count as 0. */
export function compareVersions(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** GitHub release JSON -> update info (pure, tested). */
export function parseRelease(rel, current = CURRENT) {
  if (!rel || typeof rel.tag_name !== 'string') return null;
  const version = rel.tag_name.replace(/^v/i, '');
  const a = (rel.assets || []).find(x => /\.apk$/i.test(x.name || '') && /^https:\/\/github\.com\//.test(x.browser_download_url || ''));
  const sha = a && typeof a.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(a.digest) ? a.digest.slice(7).toLowerCase() : '';
  return {
    version,
    available: compareVersions(version, current) > 0,
    notes: String(rel.body || '').slice(0, 4000),
    page: typeof rel.html_url === 'string' && rel.html_url.startsWith('https://github.com/') ? rel.html_url : RELEASES_PAGE,
    apk: a ? { url: a.browser_download_url, size: Number(a.size) || 0, sha256: sha } : null
  };
}

const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }
};

/** Latest release info. Cached for 6 hours unless force. Throws when offline / GitHub unreachable. */
export async function checkUpdate({ force = false } = {}) {
  const c = ls.get(K_CHECK);
  if (!force && c && c.info && Date.now() - c.at < CHECK_EVERY) return { ...c.info, available: compareVersions(c.info.version, CURRENT) > 0 };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(API, { headers: { Accept: 'application/vnd.github+json' }, signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const info = parseRelease(await r.json());
    if (!info) throw new Error('bad release');
    ls.set(K_CHECK, { at: Date.now(), info });
    return info;
  } finally { clearTimeout(t); }
}

let plugin = null;
async function nativePlugin() {
  if (plugin) return plugin;
  const { registerPlugin } = await import('@capacitor/core');
  const p = registerPlugin('NoorUpdate');
  await p.info();   // throws "not implemented" on APKs without the plugin
  return (plugin = p);
}

async function openPage(url) {
  try {
    if (isNative()) { const { Browser } = await import('@capacitor/browser'); await Browser.open({ url }); return; }
  } catch (e) { /* fall through */ }
  window.open(url, '_blank', 'noopener');
}

/**
 * Install the update. onProgress(fraction 0..1). Resolves to:
 *  'installing' (system installer opened), 'permission' (user must allow installs from this app, then tap again),
 *  'browser' (old APK: release page opened), 'reloading' (web).
 */
export async function applyUpdate(info, onProgress = () => {}) {
  if (!isNative()) {
    try { const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); } catch (e) { /* ignore */ }
    setTimeout(() => location.reload(), 300);
    return 'reloading';
  }
  let p;
  try { p = await nativePlugin(); } catch (e) { await openPage(info.page); return 'browser'; }
  if (!info.apk) { await openPage(info.page); return 'browser'; }
  const sub = await p.addListener('progress', ({ received, total }) => { if (total > 0) onProgress(Math.min(1, received / total)); });
  try {
    await p.download({ url: info.apk.url, size: info.apk.size, sha256: info.apk.sha256 });
  } finally { try { sub.remove(); } catch (e) { /* ignore */ } }
  onProgress(1);
  return installDownloaded();
}

/** Opens the installer for an already downloaded APK (after the user granted the install permission). */
export async function installDownloaded() {
  const p = await nativePlugin();
  const r = await p.install();
  return r && r.needsPermission ? 'permission' : 'installing';
}

/** Plain-language Arabic message for a failure from download/install. */
export function updateErrorText(e) {
  const m = String((e && e.message) || e || '');
  if (/checksum|incomplete|not a valid/i.test(m)) return 'الملف لم يكتمل أو تلف أثناء التنزيل، حاول مرة أخرى';
  if (/another app|not newer/i.test(m)) return 'هذا الإصدار مثبّت لديك بالفعل أو لا يناسب هذا التطبيق';
  if (/HTTP|host|redirect|timeout|resolve|connect|network|failed to fetch|abort/i.test(m)) return 'تعذّر الاتصال، تحقق من الإنترنت وحاول مرة أخرى';
  return 'تعذّر التحديث الآن، حاول لاحقاً';
}

export const skippedVersion = () => ls.get(K_SKIP);
export const skipVersion = v => ls.set(K_SKIP, v);
