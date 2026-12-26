import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RelayFinal } from '../src/messages.js';
import {
  TRANSCRIPT_CAP,
  addFinal,
  atBottom,
  clearEntries,
  emptyTranscript,
  onReady,
  parseTranscript,
  transcriptText,
} from '../src/transcript.js';

const final = (id: number, source: string, translated: string | null = null): RelayFinal => ({
  type: 'final',
  id,
  source: { text: source, lang: 'en-IN' },
  translated: translated === null ? null : { text: translated, lang: 'hi-IN' },
  translateMs: 0,
});

test('finals are kept in id order, even when they arrive out of order', () => {
  let t = emptyTranscript();
  for (const f of [final(1, 'b', 'B'), final(0, 'a', 'A'), final(2, 'c', 'C')]) t = addFinal(t, f);
  assert.deepEqual(
    t.entries.map((e) => e.id),
    [0, 1, 2],
  );
  assert.deepEqual(t.entries[0], { epoch: 0, id: 0, source: 'a', translated: 'A' });
});

test('a repeated id is ignored; a sentence without translation keeps only its original', () => {
  let t = addFinal(emptyTranscript(), final(0, 'a', 'A'));
  t = addFinal(t, final(0, 'again', 'AGAIN'));
  assert.equal(t.entries.length, 1);
  t = addFinal(t, final(1, 'plain'));
  assert.equal(t.entries[1]?.translated, null);
});

test('a new relay connection restarts ids at 0 but sorts after the earlier ones', () => {
  let t = onReady(emptyTranscript());
  t = addFinal(addFinal(t, final(0, 'a')), final(1, 'b'));
  t = onReady(t);
  t = addFinal(t, final(0, 'c'));
  assert.deepEqual(
    t.entries.map((e) => e.source),
    ['a', 'b', 'c'],
  );
});

test('the list is capped at 500 and the oldest are dropped', () => {
  let t = emptyTranscript();
  for (let i = 0; i < TRANSCRIPT_CAP + 20; i++) t = addFinal(t, final(i, `s${i}`));
  assert.equal(t.entries.length, TRANSCRIPT_CAP);
  assert.equal(t.entries[0]?.id, 20);
  assert.equal(t.entries.at(-1)?.id, TRANSCRIPT_CAP + 19);
});

test('clearing empties the list and a new session starts from nothing', () => {
  const t = onReady(addFinal(emptyTranscript(), final(0, 'a')));
  assert.deepEqual(clearEntries(t).entries, []);
  assert.equal(clearEntries(t).epoch, t.epoch, 'later finals of the same connection still sort after');
  assert.deepEqual(emptyTranscript(), { epoch: 0, entries: [] });
});

test('plain-text export: the translated line, or the original when there is none', () => {
  let t = emptyTranscript();
  t = addFinal(t, final(0, 'Hello there.', 'नमस्ते।'));
  t = addFinal(t, final(1, 'Same language line.'));
  assert.equal(transcriptText(t), 'नमस्ते।\nSame language line.');
  assert.equal(transcriptText(emptyTranscript()), '');
});

test('parseTranscript keeps valid entries and drops malformed ones', () => {
  assert.deepEqual(parseTranscript(undefined), emptyTranscript());
  assert.deepEqual(parseTranscript('x'), emptyTranscript());
  assert.deepEqual(parseTranscript({ epoch: 'a', entries: [] }), emptyTranscript());
  const t = parseTranscript({
    epoch: 2,
    entries: [
      { epoch: 1, id: 0, source: 'a', translated: null, extra: 1 },
      { epoch: 1, id: 1, source: 5, translated: null },
      { epoch: 1, id: 2, source: 'c', translated: 7 },
      null,
      { epoch: 2, id: 0, source: 'd', translated: 'D' },
    ],
  });
  assert.deepEqual(t, {
    epoch: 2,
    entries: [
      { epoch: 1, id: 0, source: 'a', translated: null },
      { epoch: 2, id: 0, source: 'd', translated: 'D' },
    ],
  });
});

test('atBottom: follow the newest line until the user scrolls up', () => {
  assert.equal(atBottom(500, 300, 800), true);
  assert.equal(atBottom(495, 300, 800), true, 'a few pixels short still counts');
  assert.equal(atBottom(200, 300, 800), false);
  assert.equal(atBottom(0, 0, 0), true, 'hidden list');
});
