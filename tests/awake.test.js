import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAwake } from '../src/core/awake.js';

function fakes() {
  const listeners = {};
  const doc = {
    visibilityState: 'visible',
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener: (t, f) => { listeners[t] = (listeners[t] || []).filter(x => x !== f); },
    fire(t) { (listeners[t] || []).forEach(f => f()); },
    listeners
  };
  let requests = 0, releases = 0;
  const nav = { wakeLock: { request: async () => { requests++; const ls = {}; return { released: false, addEventListener: (t, f) => { ls[t] = f; }, release: async () => { releases++; ls.release && ls.release(); } }; } } };
  return { doc, nav, counts: () => ({ requests, releases }) };
}

test('takes the lock on() and releases it off()', async () => {
  const { doc, nav, counts } = fakes();
  const a = createAwake({ nav, doc });
  await a.on();
  assert.equal(a.active(), true);
  await a.off();
  assert.equal(a.active(), false);
  assert.deepEqual(counts(), { requests: 1, releases: 1 });
});

test('re-takes the lock when the page becomes visible again, only while wanted', async () => {
  const { doc, nav, counts } = fakes();
  const a = createAwake({ nav, doc });
  await a.on();
  await a.off(); // system-like drop while hidden is simulated below
  await a.on();
  doc.visibilityState = 'hidden';
  // the system releases the lock when hidden
  await a.off(); await a.on(); // hidden: no new request
  assert.equal(counts().requests, 2);
  doc.visibilityState = 'visible';
  doc.fire('visibilitychange');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(a.active(), true);
  assert.equal(counts().requests, 3);
  await a.dispose();
  doc.fire('visibilitychange');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(a.active(), false);
  assert.equal(counts().requests, 3);
  assert.equal((doc.listeners.visibilitychange || []).length, 0);
});

test('missing or refused API never throws', async () => {
  const a = createAwake({ nav: {}, doc: { visibilityState: 'visible' } });
  await a.on(); await a.off(); await a.dispose();
  const b = createAwake({ nav: { wakeLock: { request: async () => { throw new Error('NotAllowed'); } } }, doc: { visibilityState: 'visible' } });
  await b.on();
  assert.equal(b.active(), false);
});
