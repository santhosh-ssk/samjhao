import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Segmenter } from '../src/segmenter.js';

test('emits up to the last end mark followed by more text, once piece is >= 20 chars', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'This is a full sentence. And the'), ['This is a full sentence.']);
  // already emitted part is not repeated
  assert.deepEqual(s.onPartial(0, 'This is a full sentence. And then the next one. Then'), ['And then the next one.']);
});

test('does not emit a short piece or a mark with nothing after it', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'Hi there. Next'), []);
  assert.deepEqual(s.onPartial(0, 'This is a full sentence.'), []);
  assert.deepEqual(s.onPartial(0, 'This is a full sentence.  '), []);
});

test('handles the Devanagari danda', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'यह एक पूरा वाक्य है। अगला'), ['यह एक पूरा वाक्य है।']);
});

test('final emits remainder ending with an end mark', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, '  Hello there my friend!  '), ['Hello there my friend!']);
});

test('final with empty remainder emits nothing', () => {
  const s = new Segmenter();
  s.onPartial(0, 'This is a full sentence. And');
  assert.deepEqual(s.onFinal(0, 'This is a full sentence.   '), []);
});

test('final repeat of the last emitted tail is dropped', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, 'We went to the market today.'), ['We went to the market today.']);
  assert.deepEqual(s.onFinal(1, 'market today.'), []);
});

test('final without end mark is carried, flush returns and clears it', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, 'and to feel like you'), []);
  assert.deepEqual(s.flush(), ['and to feel like you']);
  assert.deepEqual(s.flush(), []);
});

test('carried fragment is prepended to the next emitted piece', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, '...and to feel like you'), []);
  assert.deepEqual(s.onPartial(1, 'Know what it means. Next sentence'), ['...and to feel like you Know what it means.']);
  assert.deepEqual(s.flush(), []);
});

test('a revision that removes everything after the prefix emits nothing', () => {
  const s = new Segmenter();
  s.onPartial(0, 'This is a full sentence. And the');
  assert.deepEqual(s.onPartial(0, 'Short'), []);
  assert.deepEqual(s.onFinal(0, 'Short'), []);
});

test('a revised word and punctuation inside the prefix do not repeat or split words', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'But something resolves these as representing the same idea. While at'), [
    'But something resolves these as representing the same idea.',
  ]);
  assert.deepEqual(s.onFinal(0, 'But something resolves these as representing the same idea, while at the same time recognizing.'), [
    'while at the same time recognizing.',
  ]);
});

test('a revised last word of the prefix is not repeated', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'Other images as their own distinct idea. But if'), ['Other images as their own distinct idea.']);
  assert.deepEqual(s.onPartial(0, 'Other images as their own distinct ideas. But if I told you, hey, sit down. And'), [
    'But if I told you, hey, sit down.',
  ]);
});

test('a revision that inserts punctuation into the prefix is aligned by words', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'First part of the sentence is here. Second'), ['First part of the sentence is here.']);
  assert.deepEqual(s.onFinal(0, 'First part of the sentence, is here. Second part ends now.'), ['Second part ends now.']);
});

test('a 30-character final without an end mark is carried, then joined to the next sentence', () => {
  const s = new Segmenter();
  const frag = 'and then we walked to the shop';
  assert.equal(frag.length, 30);
  assert.deepEqual(s.onFinal(0, frag), []);
  assert.deepEqual(s.onFinal(1, 'It was closed.'), [`${frag} It was closed.`]);
});

test('a 60-character final without an end mark is emitted at once', () => {
  const s = new Segmenter();
  const text = 'and then we walked to the shop and found that it was closed!'.replace('!', 'd');
  assert.equal(text.length, 60);
  assert.deepEqual(s.onFinal(0, text), [text]);
  assert.equal(s.hasCarry(), false);
});

test('a long partial with a comma at 150 is cut at the comma and not re-emitted', () => {
  const s = new Segmenter();
  const head = 'a'.repeat(149);
  const text = `${head}, ${'word '.repeat(30)}`.trimEnd();
  assert.ok(text.length > 240 && text.indexOf(', ') === 149);
  assert.deepEqual(s.onPartial(0, text), [`${head},`]);
  assert.deepEqual(s.onPartial(0, `${text} ${'more '.repeat(10)}`), []);
});

test('a long partial without a comma is cut at a word boundary within 240 characters', () => {
  const s = new Segmenter();
  const text = 'wordy '.repeat(50).trim();
  assert.equal(text.length, 299);
  const out = s.onPartial(0, text);
  assert.equal(out.length, 1);
  assert.ok(out[0]!.length <= 240 && out[0]!.endsWith('wordy'));
  assert.deepEqual(s.onPartial(0, text), []);
});

test('hasCarry follows the carried fragment', () => {
  const s = new Segmenter();
  assert.equal(s.hasCarry(), false);
  s.onFinal(0, 'and to feel like you');
  assert.equal(s.hasCarry(), true);
  s.flush();
  assert.equal(s.hasCarry(), false);
  s.onFinal(1, 'and to feel like you');
  s.onFinal(2, 'Know what it means.');
  assert.equal(s.hasCarry(), false);
});

// ---- round 3: clause cuts, short sentences, the wait limit ----

/** A segmenter on a clock moved by hand. */
function clocked(opts: { clauseMinChars?: number; maxWaitMs?: number } = {}): { s: Segmenter; clock: { t: number } } {
  const clock = { t: 0 };
  return { s: new Segmenter({ ...opts, now: () => clock.t }), clock };
}

// A live test's partials (English lecture; the fourth is the third continued, shown elided in the timeline).
const P1 = 'This';
const P2 = 'This is a three. It sloppily written';
const P3 =
  'This is a three. It sloppily written and rendered at an extremely low resolution of twenty eight by twenty eight pixels, but your brain has no trouble';
const P4 = `${P3} recognizing it as a three. And I want you`;

test('live fixture: a short sentence goes out with the next clause, the rest at the next full stop', () => {
  const { s, clock } = clocked();
  assert.deepEqual(s.partialPieces(0, P1), []);
  clock.t = 2_600;
  assert.deepEqual(s.partialPieces(0, P2), [], '"This is a three." is short and nothing follows it yet');
  clock.t = 7_000;
  assert.deepEqual(s.partialPieces(0, P3), [
    {
      text: 'This is a three. It sloppily written and rendered at an extremely low resolution of twenty eight by twenty eight pixels,',
      part: 'clause',
    },
  ]);
  clock.t = 10_200;
  assert.deepEqual(s.partialPieces(0, P4), [
    { text: 'but your brain has no trouble recognizing it as a three.', part: 'sentence' },
  ]);
  assert.equal(s.hasPending(), true, '"And I want you" is still pending');
});

test('live fixture with clause cutting off waits for the full stop, as in round 2', () => {
  const { s } = clocked({ clauseMinChars: 0 });
  for (const p of [P1, P2, P3]) assert.deepEqual(s.onPartial(0, p), []);
  assert.deepEqual(s.onPartial(0, P4), [
    'This is a three. It sloppily written and rendered at an extremely low resolution of twenty eight by twenty eight pixels, but your brain has no trouble recognizing it as a three.',
  ]);
});

test('a clause shorter than the minimum, or of fewer than 4 words, is not cut', () => {
  const { s } = clocked();
  assert.deepEqual(s.onPartial(0, 'Yes, I think we can start the lecture now and'), []);
  const { s: s2 } = clocked();
  assert.deepEqual(s2.onPartial(0, `${'a'.repeat(50)}, and then more`), [], 'one word before the comma');
  const { s: s3 } = clocked({ clauseMinChars: 60 });
  assert.deepEqual(s3.onPartial(0, 'We looked at the data from every region of the country, and then we'), []);
});

test('a comma inside a number or with no word after it is not a cut', () => {
  const { s } = clocked();
  assert.deepEqual(s.onPartial(0, 'In the last financial year the company sold about 1,000 units and'), []);
  const { s: s2 } = clocked();
  const head = 'In the last financial year the company sold many units overall,';
  assert.deepEqual(s2.onPartial(0, head), []);
  assert.deepEqual(s2.onPartial(0, `${head}  `), []);
  assert.deepEqual(s2.onPartial(0, `${head} but`), [head]);
});

test('the last clause mark is used; semicolons, colons and dashes are clause marks', () => {
  const { s } = clocked();
  assert.deepEqual(
    s.onPartial(0, 'We looked at the data from every region, every district and every town; then we compared'),
    ['We looked at the data from every region, every district and every town;'],
  );
  const { s: s2 } = clocked();
  assert.deepEqual(s2.onPartial(0, 'There is only one thing to remember about this proof: the bound'), [
    'There is only one thing to remember about this proof:',
  ]);
  const { s: s3 } = clocked();
  const dash = 'The idea is simple enough to state in a single line — but hard';
  assert.deepEqual(s3.onPartial(0, dash), ['The idea is simple enough to state in a single line —']);
  assert.deepEqual(s3.onPartial(0, `${dash} to prove in general. And`), ['but hard to prove in general.']);
  const { s: s4 } = clocked();
  assert.deepEqual(s4.onPartial(0, 'The idea is simple enough to state in a single line - but hard'), [
    'The idea is simple enough to state in a single line -',
  ]);
  assert.deepEqual(s4.onPartial(0, 'The idea is simple enough to state in a single line - but hard to see in general. So'), [
    'but hard to see in general.',
  ]);
});

test('revised earlier words do not repeat or lose text across a clause cut', () => {
  const { s } = clocked();
  assert.deepEqual(s.onPartial(0, 'We looked at the data from every region of the country, and then we'), [
    'We looked at the data from every region of the country,',
  ]);
  // words inside the emitted clause revised, and its comma dropped
  assert.deepEqual(s.onPartial(0, 'We looked at data from every region in the country and then we compared'), []);
  assert.deepEqual(
    s.onPartial(0, 'We looked at data from every region in the country and then we compared it with last year. Next'),
    ['and then we compared it with last year.'],
  );
  assert.deepEqual(
    s.onFinal(0, 'We looked at data from every region in the country and then we compared it with last year. Next one.'),
    ['Next one.'],
  );
});

test('the wait limit cuts words pending too long, leaving the newest 2', () => {
  const { s, clock } = clocked();
  const text = 'one two three four five six seven eight nine';
  assert.deepEqual(s.partialPieces(0, text), []);
  clock.t = 6_000;
  assert.deepEqual(s.tickPieces(), [], 'not longer than 6 s yet');
  clock.t = 6_001;
  assert.deepEqual(s.tickPieces(), [{ text: 'one two three four five six seven', part: 'clause' }]);
  assert.equal(s.hasPending(), true);
  // the newest words were revised: nothing lost or repeated
  assert.deepEqual(s.onPartial(0, 'one two three four five six seven eighth nine ten'), []);
  assert.deepEqual(s.onFinal(0, 'one two three four five six seven eighth nine ten.'), ['eighth nine ten.']);
  assert.deepEqual(s.tickPieces(), [], 'nothing pending after the final');
});

test('the wait limit needs 8 pending words, restarts after a cut, and is off at 0', () => {
  const { s, clock } = clocked();
  assert.deepEqual(s.onPartial(0, 'one two three four five six seven'), []);
  clock.t = 60_000;
  assert.deepEqual(s.tickPieces(), [], 'only 7 words');
  assert.deepEqual(s.onPartial(0, 'one two three four five six seven eight'), ['one two three four five six']);
  assert.deepEqual(s.onPartial(0, 'one two three four five six seven eight a b c d e f g h'), [], 'the clock restarted');
  clock.t = 66_001;
  assert.deepEqual(s.onPartial(0, 'one two three four five six seven eight a b c d e f g h'), [
    'seven eight a b c d e f',
  ]);
  const { s: off, clock: c2 } = clocked({ maxWaitMs: 0 });
  off.onPartial(0, 'one two three four five six seven eight nine');
  c2.t = 60_000;
  assert.deepEqual(off.tickPieces(), []);
  assert.deepEqual(off.onPartial(0, 'one two three four five six seven eight nine'), []);
});

test('the last cut word revised shorter or replaced: the next word is not lost', () => {
  const { s, clock } = clocked();
  s.onPartial(0, 'so we go to the market and buy some fish');
  clock.t = 6_001;
  assert.deepEqual(s.tickPieces(), [{ text: 'so we go to the market and buy', part: 'clause' }]);
  assert.deepEqual(s.onPartial(0, 'so we go to the market and by some fresh fish'), []);
  assert.deepEqual(s.onFinal(0, 'so we go to the market and by some fresh fish.'), ['some fresh fish.']);

  const { s: s2, clock: c2 } = clocked();
  s2.onPartial(0, 'so we go to the market and buy some fish');
  c2.t = 6_001;
  s2.tickPieces();
  // a different word in its place may be new speech: kept rather than lost
  assert.deepEqual(s2.onFinal(0, 'so we go to the market and get some fresh fish.'), ['get some fresh fish.']);
});

test('a revised dash after a dash cut loses no word', () => {
  const { s } = clocked();
  assert.deepEqual(s.onPartial(0, 'The idea is simple enough to state in a single line - but hard'), [
    'The idea is simple enough to state in a single line -',
  ]);
  assert.deepEqual(s.onPartial(0, 'The idea is simple enough to state in a single line, but hard to see in general. So'), [
    'but hard to see in general.',
  ]);
});

test('a new utterance restarts the wait clock', () => {
  const { s, clock } = clocked();
  s.onPartial(0, 'one two three');
  clock.t = 10_000;
  assert.deepEqual(s.onPartial(1, 'a b c d e f g h i'), [], 'pending since this partial, not the old one');
});

test('parts: a boundary or the end of an utterance is a sentence; a clause or long-tail cut is a clause', () => {
  const { s } = clocked();
  assert.deepEqual(s.partialPieces(0, 'This is a full sentence. And the'), [
    { text: 'This is a full sentence.', part: 'sentence' },
  ]);
  assert.deepEqual(s.finalPieces(0, 'This is a full sentence. And the rest of it goes on without a stop'), [
    { text: 'And the rest of it goes on without a stop', part: 'sentence' },
  ]);
  s.finalPieces(1, 'and to feel like you');
  assert.deepEqual(s.flushPieces(), [{ text: 'and to feel like you', part: 'sentence' }]);
  const long = 'wordy '.repeat(50).trim();
  assert.equal(s.partialPieces(2, long)[0]?.part, 'clause');
});

test('SEGMENT_CLAUSE_MIN_CHARS=0 reproduces round 2 on the round 2 fixtures', () => {
  type Step = ['p' | 'f', number, string, string[]] | ['flush', string[]];
  const head = 'a'.repeat(149);
  const comma = `${head}, ${'word '.repeat(30)}`.trimEnd();
  const fixtures: Step[][] = [
    [
      ['p', 0, 'This is a full sentence. And the', ['This is a full sentence.']],
      ['p', 0, 'This is a full sentence. And then the next one. Then', ['And then the next one.']],
    ],
    [
      ['p', 0, 'Hi there. Next', []],
      ['p', 0, 'This is a full sentence.', []],
      ['p', 0, 'This is a full sentence.  ', []],
    ],
    [['p', 0, 'यह एक पूरा वाक्य है। अगला', ['यह एक पूरा वाक्य है।']]],
    [['f', 0, '  Hello there my friend!  ', ['Hello there my friend!']]],
    [
      ['p', 0, 'This is a full sentence. And', ['This is a full sentence.']],
      ['f', 0, 'This is a full sentence.   ', []],
    ],
    [
      ['f', 0, 'We went to the market today.', ['We went to the market today.']],
      ['f', 1, 'market today.', []],
    ],
    [['f', 0, 'and to feel like you', []], ['flush', ['and to feel like you']], ['flush', []]],
    [
      ['f', 0, '...and to feel like you', []],
      ['p', 1, 'Know what it means. Next sentence', ['...and to feel like you Know what it means.']],
      ['flush', []],
    ],
    [
      ['p', 0, 'This is a full sentence. And the', ['This is a full sentence.']],
      ['p', 0, 'Short', []],
      ['f', 0, 'Short', []],
    ],
    [
      [
        'p',
        0,
        'But something resolves these as representing the same idea. While at',
        ['But something resolves these as representing the same idea.'],
      ],
      [
        'f',
        0,
        'But something resolves these as representing the same idea, while at the same time recognizing.',
        ['while at the same time recognizing.'],
      ],
    ],
    [
      ['p', 0, 'Other images as their own distinct idea. But if', ['Other images as their own distinct idea.']],
      [
        'p',
        0,
        'Other images as their own distinct ideas. But if I told you, hey, sit down. And',
        ['But if I told you, hey, sit down.'],
      ],
    ],
    [
      ['p', 0, 'First part of the sentence is here. Second', ['First part of the sentence is here.']],
      ['f', 0, 'First part of the sentence, is here. Second part ends now.', ['Second part ends now.']],
    ],
    [
      ['f', 0, 'and then we walked to the shop', []],
      ['f', 1, 'It was closed.', ['and then we walked to the shop It was closed.']],
    ],
    [
      ['p', 0, comma, [`${head},`]],
      ['p', 0, `${comma} ${'more '.repeat(10)}`, []],
    ],
  ];
  for (const steps of fixtures) {
    const { s } = clocked({ clauseMinChars: 0 });
    for (const step of steps) {
      if (step[0] === 'flush') assert.deepEqual(s.flush(), step[1]);
      else if (step[0] === 'p') assert.deepEqual(s.onPartial(step[1], step[2]), step[3], step[2]);
      else assert.deepEqual(s.onFinal(step[1], step[2]), step[3], step[2]);
    }
  }
  const { s } = clocked({ clauseMinChars: 0 });
  const out = s.onPartial(0, 'wordy '.repeat(50).trim());
  assert.ok(out.length === 1 && out[0]!.length <= 240 && out[0]!.endsWith('wordy'));
});

// ---- round 5: review fixes (no word spoken twice, no split Indic word) ----

test('R1: a carried word repeated at the start of the next utterance is said once', () => {
  const { s } = clocked();
  const f0 = 'Something resolves these as representing the same idea. But';
  assert.deepEqual(s.onPartial(0, f0), ['Something resolves these as representing the same idea.']);
  assert.deepEqual(s.onFinal(0, f0), [], '"But" is carried');
  const out = s.onPartial(1, 'But something in that crazy smart visual cortex resolves these. And');
  assert.deepEqual(out, ['But something in that crazy smart visual cortex resolves these.']);
  assert.equal(out[0]!.match(/\bbut\b/gi)?.length, 1);
});

test('R1: an overlap of up to 3 words is dropped from the carry, case and punctuation ignored', () => {
  const { s } = clocked();
  assert.deepEqual(s.onFinal(0, 'and then so we'), []);
  assert.deepEqual(s.onFinal(1, 'So, we went home.'), ['and then So, we went home.']);
});

test('R1: a carry that does not overlap is joined unchanged', () => {
  const { s } = clocked();
  assert.deepEqual(s.onFinal(0, 'and to feel like you'), []);
  assert.deepEqual(s.onFinal(1, 'Know what it means.'), ['and to feel like you Know what it means.']);
});

test('R2: a revised word before the last cut word does not repeat it in the next piece', () => {
  const { s, clock } = clocked();
  assert.deepEqual(s.partialPieces(0, 'Other images as their own distinct ideas but if I'), []);
  clock.t = 6_001;
  const first = s.tickPieces().map((p) => p.text);
  assert.deepEqual(first, ['Other images as their own distinct ideas but']);
  const final = 'Other images as their own distinct identities. But if I told you, hey, sit down.';
  const rest = s.onFinal(0, final);
  assert.deepEqual(rest, ['if I told you, hey, sit down.']);
  assert.ok(!/^but\b/i.test(rest[0]!), 'no piece starts with "But" after a piece ending in "but"');
  // every word of the final after the revised one is emitted exactly once
  const said = [...first, ...rest].join(' ').toLowerCase().match(/[a-z]+/g)!;
  for (const w of ['other', 'images', 'as', 'their', 'own', 'distinct', 'but', 'if', 'i', 'told', 'you', 'hey', 'sit', 'down']) {
    assert.equal(said.filter((x) => x === w).length, 1, w);
  }
});

test('R2: a carry repeating the last word of the previous piece is not said again', () => {
  const { s } = clocked();
  assert.deepEqual(s.onFinal(0, 'We looked at the data from every region but'), ['We looked at the data from every region but']);
  assert.deepEqual(s.onFinal(1, 'But'), []);
  assert.deepEqual(s.flush(), [], 'the lone repeated "But" is dropped');
});

test('R2: a genuine repeat is kept, inside one piece and after a full sentence', () => {
  const { s } = clocked();
  assert.deepEqual(s.onPartial(0, 'This is very very good. And'), ['This is very very good.']);
  const { s: s2 } = clocked();
  assert.deepEqual(s2.onPartial(0, 'I really do know all of that. That'), ['I really do know all of that.']);
  assert.deepEqual(s2.onPartial(0, 'I really do know all of that. That is why we went. So'), ['That is why we went.']);
  const { s: s3 } = clocked();
  assert.deepEqual(s3.onPartial(0, 'I think the film that we watched yesterday was very, very good indeed and'), [
    'I think the film that we watched yesterday was very,',
  ]);
  assert.deepEqual(s3.onFinal(0, 'I think the film that we watched yesterday was very, very good indeed and more.'), [
    'very good indeed and more.',
  ]);
});

test('R2: the last word alone aligns only near its old word position (a later copy is new speech)', () => {
  const { s, clock } = clocked();
  assert.deepEqual(s.partialPieces(0, 'So I am going to the big shop'), []);
  clock.t = 6_001;
  assert.deepEqual(s.tickPieces().map((p) => p.text), ['So I am going to the']);
  assert.deepEqual(s.onFinal(0, 'So I am going into a shop near the market.'), ['shop near the market.']);
});

const HINDI = 'हमें यह समझना चाहिए कि दिमाग़ कैसे चीज़ों को पहचानता है और फिर आगे बढ़ता';
const TAMIL = 'நாம் இந்த விஷயத்தை புரிந்து கொள்ள வேண்டும் என்று நான் நினைக்கிறேன் அதனால் தொடர்ந்து பார்ப்போம்';

for (const [lang, run] of [['Hindi', HINDI], ['Tamil', TAMIL]] as const) {
  test(`R3: the wait limit never splits a ${lang} word`, () => {
    const { s, clock } = clocked();
    const whole = new Set(run.split(' '));
    const ws = run.split(' ');
    const out: string[] = [];
    // the run grows a word at a time, a second apart, with no punctuation
    for (let n = 1; n <= ws.length; n++) {
      clock.t = n * 1_000;
      out.push(...s.onPartial(0, ws.slice(0, n).join(' ')));
      out.push(...s.tickPieces().map((p) => p.text));
    }
    out.push(...s.onFinal(0, run), ...s.flush());
    assert.ok(out.length >= 2, `the wait limit cut the run (${out.length} pieces)`);
    for (const piece of out) for (const w of piece.split(' ')) assert.ok(whole.has(w), `"${w}" is a whole word of the input`);
    assert.equal(out.join(' '), run, 'every word once, in order');
  });
}

test('R4: a shorter partial does not shrink the emitted prefix', () => {
  const { s } = clocked();
  const a = 'But something in that crazy smart visual cortex resolves these, as the';
  assert.deepEqual(s.onPartial(0, a), ['But something in that crazy smart visual cortex resolves these,']);
  assert.deepEqual(s.onPartial(0, 'But something in that crazy smart visual'), []);
  assert.deepEqual(s.onPartial(0, a), []);
  assert.deepEqual(s.onPartial(0, `${a} same idea every time. And`), ['as the same idea every time.']);
});

test('R5: a late partial for an utterance that already has its final is ignored', () => {
  const { s, clock } = clocked();
  assert.deepEqual(s.onPartial(0, 'This is a full sentence. And the rest'), ['This is a full sentence.']);
  assert.deepEqual(s.onFinal(0, 'This is a full sentence. And the rest of it.'), ['And the rest of it.']);
  assert.deepEqual(s.onPartial(0, 'This is a full sentence. And the rest of it. So'), []);
  assert.equal(s.hasPending(), false);
  clock.t = 60_000;
  assert.deepEqual(s.tickPieces(), []);
  assert.deepEqual(s.onPartial(1, 'A new utterance starts here. Then'), ['A new utterance starts here.']);
});
