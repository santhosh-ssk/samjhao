import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RelayFinal } from '../src/messages.js';
import { SubtitleState, errorMessage, liveStatus } from '../src/subtitles.js';

function clock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1_000;
  return { now: () => t, advance: (ms) => (t += ms) };
}

function final(id: number, source: string, translated: string | null, error?: 'translate_failed'): RelayFinal {
  return {
    type: 'final',
    id,
    source: { text: source, lang: 'en-IN' },
    translated: translated === null ? null : { text: translated, lang: 'hi-IN' },
    translateMs: 5,
    ...(error ? { error } : {}),
  };
}

test('translated final: main is the translation, original above it', () => {
  const s = new SubtitleState(clock());
  s.onFinal(final(0, 'Hello there.', 'नमस्ते।'));
  assert.deepEqual(s.view(), { main: 'नमस्ते।', original: 'Hello there.', notTranslated: false, partial: null });
});

test('null translation shows the source as the main line, no original', () => {
  const s = new SubtitleState(clock());
  s.onFinal(final(0, 'Hello there.', null));
  assert.deepEqual(s.view(), { main: 'Hello there.', original: null, notTranslated: false, partial: null });
});

test('translate_failed shows the source with the not-translated mark', () => {
  const s = new SubtitleState(clock());
  s.onFinal(final(0, 'Hello there.', null, 'translate_failed'));
  assert.deepEqual(s.view(), { main: 'Hello there.', original: null, notTranslated: true, partial: null });
});

test('partial is shown live, without the sentence already shown as a final', () => {
  const s = new SubtitleState(clock());
  s.onPartial('This is the first one. And then');
  assert.equal(s.view().partial, 'This is the first one. And then');
  assert.equal(s.view().main, null);
  s.onFinal(final(0, 'This is the first one.', 'पहला।'));
  assert.equal(s.view().partial, 'And then');
  s.onPartial('This is the first one.');
  assert.equal(s.view().partial, null);
});

test('a long partial shows its tail from a word boundary', () => {
  const s = new SubtitleState({ ...clock(), partialChars: 20 });
  s.onPartial('one two three four five six seven eight nine ten');
  const p = s.view().partial as string;
  assert.ok(p.startsWith('…'));
  assert.ok(p.endsWith('nine ten'));
  assert.ok(p.length <= 21);
});

test('the next final replaces the line', () => {
  const s = new SubtitleState(clock());
  s.onFinal(final(0, 'One.', 'एक।'));
  s.onFinal(final(1, 'Two.', 'दो।'));
  assert.equal(s.view().main, 'दो।');
});

test('out-of-order finals are shown in id order', () => {
  const c = clock();
  const s = new SubtitleState(c);
  s.onFinal(final(1, 'Two.', 'दो।'));
  assert.equal(s.view().main, null, 'id 1 waits for id 0');
  c.advance(100);
  s.onFinal(final(0, 'One.', 'एक।'));
  assert.equal(s.view().main, 'दो।', 'both released, the later one shows');
  s.onFinal(final(0, 'One again.', 'फिर।'));
  assert.equal(s.view().main, 'दो।', 'an old id never replaces a newer line');
});

test('a gap that never fills is skipped after gapMs', () => {
  const c = clock();
  const s = new SubtitleState({ ...c, gapMs: 2_000 });
  s.onFinal(final(0, 'One.', 'एक।'));
  s.onFinal(final(2, 'Three.', 'तीन।'));
  assert.equal(s.view().main, 'एक।');
  assert.equal(s.nextChangeAt(), c.now() + 2_000);
  c.advance(2_000);
  assert.equal(s.view().main, 'तीन।');
});

test('a line expires 8 seconds after the last speech; partials keep it alive', () => {
  const c = clock();
  const s = new SubtitleState(c);
  s.onFinal(final(0, 'One.', 'एक।'));
  c.advance(5_000);
  s.onPartial('One. Two');
  c.advance(7_999);
  assert.equal(s.view().main, 'एक।');
  assert.equal(s.nextChangeAt(), c.now() + 1);
  c.advance(1);
  assert.deepEqual(s.view(), { main: null, original: null, notTranslated: false, partial: null });
  assert.equal(s.nextChangeAt(), null, 'nothing left to expire: no timer while silent');
  c.advance(60_000);
  assert.equal(s.nextChangeAt(), null);
});

test('the partial is aligned to the shown final by words, not characters', () => {
  const s = new SubtitleState(clock());
  // the speech service revised "Its" -> "It's" and the punctuation after the final was cut
  s.onFinal(final(0, "Its a fine day today.", 'आज अच्छा दिन है।'));
  s.onPartial("It's a fine day today, and the sun is out");
  assert.equal(s.view().partial, 'and the sun is out');
  s.onPartial("It's a fine day today.");
  assert.equal(s.view().partial, null);
  s.onPartial('Something new entirely');
  assert.equal(s.view().partial, 'Something new entirely');
});

test('reset starts ids at 0 again for a new connection', () => {
  const s = new SubtitleState(clock());
  s.onFinal(final(0, 'One.', 'एक।'));
  s.onFinal(final(1, 'Two.', 'दो।'));
  s.reset();
  assert.equal(s.view().main, null);
  s.onFinal(final(0, 'New.', 'नया।'));
  assert.equal(s.view().main, 'नया।');
});

test('error codes map to plain messages', () => {
  const codes = [
    'quota', 'budget_daily', 'budget_total', 'busy', 'session_limit',
    'auth_unavailable', 'stt_unavailable', 'bad_target',
  ];
  const seen = new Set<string>();
  for (const code of codes) {
    const m = errorMessage(code);
    assert.ok(!m.startsWith('Something went wrong'), `${code} has its own message`);
    seen.add(m);
  }
  assert.equal(seen.size, codes.length, 'messages are distinct');
  assert.equal(errorMessage('quota'), 'Free minutes used up');
  assert.equal(errorMessage('relay_unreachable'), 'Relay not reachable — is it running?');
  assert.equal(errorMessage('weird_code'), 'Something went wrong (weird_code)');
  assert.equal(errorMessage('toString'), 'Something went wrong (toString)');
  assert.equal(errorMessage(null), 'Something went wrong (unknown)');
});

test('bad_source has its own message', () => {
  assert.equal(errorMessage('bad_source'), "That spoken language isn't supported. Try Auto-detect.");
});

test('live status line: auto detected, auto pending, fixed source, unknown code', () => {
  assert.equal(liveStatus('auto', 'ta-IN', 'en-IN'), 'Live · English (detected) → Tamil');
  assert.equal(liveStatus('auto', 'ta-IN', null), 'Live · Auto-detect → Tamil');
  assert.equal(liveStatus('hi-IN', 'ta-IN', 'en-IN'), 'Live · Hindi → Tamil');
  assert.equal(liveStatus('auto', 'ta-IN', 'xx-YY'), 'Live · xx-YY (detected) → Tamil');
});
