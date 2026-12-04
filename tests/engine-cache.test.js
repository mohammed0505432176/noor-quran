import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedOk } from '../src/core/quran-engine.js';

function fakeCache(entries = {}) {
  const m = new Map(Object.entries(entries));
  return {
    match: async k => m.get(k),
    delete: async k => m.delete(k),
    put: async (k, r) => { m.set(k, r); },
    has: k => m.has(k),
    get: k => m.get(k)
  };
}
const bytes = n => new Uint8Array(n);

test('missing entry is not ok', async () => {
  assert.equal(await cachedOk(fakeCache(), 'm', 10), false);
});

test('entry with the right size header is ok without reading it', async () => {
  const c = fakeCache({ m: new Response(bytes(3), { headers: { 'X-Noor-Size': '10' } }) });
  assert.equal(await cachedOk(c, 'm', 10), true);
});

test('wrong size header deletes the entry', async () => {
  const c = fakeCache({ m: new Response(bytes(9), { headers: { 'X-Noor-Size': '9' } }) });
  assert.equal(await cachedOk(c, 'm', 10), false);
  assert.equal(c.has('m'), false);
});

test('old entry without header: truncated copy (98%) is deleted', async () => {
  const c = fakeCache({ m: new Response(bytes(98)) });
  assert.equal(await cachedOk(c, 'm', 100), false);
  assert.equal(c.has('m'), false);
});

test('old entry without header: complete copy is kept and stamped', async () => {
  const c = fakeCache({ m: new Response(bytes(100)) });
  assert.equal(await cachedOk(c, 'm', 100), true);
  assert.equal(c.get('m').headers.get('X-Noor-Size'), '100');
  assert.equal(await cachedOk(c, 'm', 100), true);
});
