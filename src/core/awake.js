// Keeps the screen on while the user recites (Screen Wake Lock API; Android WebView and modern browsers).
// The system drops the lock whenever the page is hidden, so it is taken again when the page comes back.
// Never throws: where the API is missing or refused, recitation simply runs without it.

/** createAwake({ nav, doc }) -> { on(), off(), dispose(), active() }. nav/doc are injectable for tests. */
export function createAwake({ nav = globalThis.navigator, doc = globalThis.document } = {}) {
  let want = false, lock = null, dead = false, pending = null;

  const take = async () => {
    if (!want || dead || lock || pending || !nav || !nav.wakeLock || (doc && doc.visibilityState === 'hidden')) return;
    pending = (async () => {
      try {
        const l = await nav.wakeLock.request('screen');
        if (!want || dead) { try { await l.release(); } catch (e) { /* ignore */ } return; }
        lock = l;
        if (l.addEventListener) l.addEventListener('release', () => { if (lock === l) lock = null; });
      } catch (e) { lock = null; }
    })();
    try { await pending; } finally { pending = null; }
  };
  const drop = async () => {
    const l = lock; lock = null;
    if (l) { try { await l.release(); } catch (e) { /* ignore */ } }
  };
  const onVis = () => { if (doc && doc.visibilityState === 'visible') take(); };
  if (doc && doc.addEventListener) doc.addEventListener('visibilitychange', onVis);

  return {
    on() { want = true; return take(); },
    off() { want = false; return drop(); },
    dispose() { dead = true; want = false; if (doc && doc.removeEventListener) doc.removeEventListener('visibilitychange', onVis); return drop(); },
    active: () => !!lock
  };
}
