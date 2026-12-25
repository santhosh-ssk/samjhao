import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LANGUAGES, isLanguage, languageLabel } from '../src/languages.js';

// The relay's 23 targets, as documented in README.md.
const RELAY_TARGETS = (
  'as-IN bn-IN brx-IN doi-IN en-IN gu-IN hi-IN kn-IN kok-IN ks-IN mai-IN ml-IN mni-IN mr-IN ne-IN od-IN pa-IN ' +
  'sa-IN sat-IN sd-IN ta-IN te-IN ur-IN'
).split(' ');

test('every language code is one of the relay targets, and all 23 are offered once', () => {
  const codes = LANGUAGES.map((l) => l.code);
  for (const c of codes) assert.ok(RELAY_TARGETS.includes(c), c);
  assert.equal(new Set(codes).size, codes.length);
  assert.deepEqual([...codes].sort(), [...RELAY_TARGETS].sort());
});

test("matches the relay's own list in server/src/languages.ts", () => {
  // compiled tests run from extension/dist-test/test
  const src = readFileSync(new URL('../../../server/src/languages.ts', import.meta.url), 'utf8');
  const block = /ALL_LANGS[^[]*\[([^\]]*)\]/.exec(src);
  assert.ok(block, 'ALL_LANGS found');
  const server = [...(block[1] as string).matchAll(/'([a-z]+-IN)'/g)].map((m) => m[1]);
  assert.deepEqual([...LANGUAGES.map((l) => l.code)].sort(), server.sort());
});

test('names are present in English and native script', () => {
  for (const l of LANGUAGES) {
    assert.ok(l.english.length > 0 && l.native.length > 0, l.code);
    assert.ok(languageLabel(l).includes(l.english));
  }
  assert.ok(isLanguage('ta-IN'));
  assert.ok(!isLanguage('or-IN'));
});
