import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, parseRelease } from '../src/core/update.js';

test('compareVersions orders dotted numeric versions', () => {
  assert.equal(compareVersions('2.1.53', '2.1.52'), 1);
  assert.equal(compareVersions('v2.1.52', '2.1.52'), 0);
  assert.equal(compareVersions('2.1.9', '2.1.10'), -1);
  assert.equal(compareVersions('2.2', '2.1.99'), 1);
  assert.equal(compareVersions('3.0.0', '2.9'), 1);
  assert.equal(compareVersions('', '2.1.1'), -1);
});

const rel = (over = {}) => ({
  tag_name: 'v2.1.60',
  html_url: 'https://github.com/mohammed0505432176/noor-quran/releases/tag/v2.1.60',
  body: 'notes',
  assets: [
    { name: 'Noor-Quran-2.1.60.apk', size: 21000000, digest: 'sha256:' + 'ab'.repeat(32),
      browser_download_url: 'https://github.com/mohammed0505432176/noor-quran/releases/download/v2.1.60/Noor-Quran-2.1.60.apk' }
  ],
  ...over
});

test('parseRelease finds the APK, digest and availability', () => {
  const i = parseRelease(rel(), '2.1.52');
  assert.equal(i.version, '2.1.60');
  assert.equal(i.available, true);
  assert.equal(i.apk.size, 21000000);
  assert.equal(i.apk.sha256, 'ab'.repeat(32));
  assert.match(i.apk.url, /^https:\/\/github\.com\//);
  assert.equal(parseRelease(rel(), '2.1.60').available, false);
  assert.equal(parseRelease(rel(), '2.1.61').available, false);
});

test('parseRelease rejects foreign download hosts and bad input', () => {
  const r = rel({ assets: [{ name: 'x.apk', size: 1, browser_download_url: 'https://evil.example/x.apk' }] });
  assert.equal(parseRelease(r, '1').apk, null);
  assert.equal(parseRelease({}, '1'), null);
  assert.equal(parseRelease(rel({ assets: [{ ...rel().assets[0], digest: 'md5:zz' }] }), '1').apk.sha256, '');
  assert.match(parseRelease(rel({ html_url: 'javascript:alert(1)' }), '1').page, /^https:\/\/github\.com\//);
});
