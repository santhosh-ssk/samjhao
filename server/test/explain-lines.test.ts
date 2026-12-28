import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_SAY, MAX_STEPS, StepParser, parseLine, stripMarkup } from '../src/explain-lines.js';
import { MAX_CONVERSATION_CHARS, buildConversation, contextMessage, systemPrompt } from '../src/explain-prompt.js';
import { parseClientMessage } from '../src/explain.js';

test('lines: a line split across chunks becomes one step when its newline arrives', () => {
  const p = new StepParser();
  assert.deepEqual(p.push('{"say":"Water '), []);
  assert.deepEqual(p.push('rises.","draw":[{"t":"cle'), []);
  const out = p.push('ar"}]}\n{"say":"Then');
  assert.deepEqual(out, [{ say: 'Water rises.', draws: [{ t: 'clear' }] }]);
  assert.deepEqual(p.push(' clouds."}'), []);
  assert.deepEqual(p.end(), [{ say: 'Then clouds.', draws: [] }]);
});

test('lines: an invalid JSON line is spoken without drawing, markup stripped; empty lines and fences are skipped', () => {
  const p = new StepParser();
  const out = p.push('```json\n\n   \n**Here** is the <b>idea</b>.\n{"say":"ok","draw":[{"t":"bogus"}]}\n```\n');
  assert.deepEqual(out, [
    { say: 'Here is the idea .', draws: [] },
    { say: 'ok', draws: [] },
  ]);
  assert.deepEqual(parseLine('{"say":"","draw":[]}'), []);
  assert.deepEqual(parseLine('{"draw":[{"t":"clear"}]}'), [{ say: '', draws: [{ t: 'clear' }] }]);
  assert.deepEqual(parseLine('"just a string"'), [{ say: 'just a string', draws: [] }]);
  assert.deepEqual(parseLine('{"say":"broken",'), [{ say: 'broken', draws: [] }], 'JSON-looking: never spoken verbatim');
  assert.equal(stripMarkup('- # Title `code`'), 'Title code');
});

// ---- round 2 (F2): truncated or misformatted JSON is never spoken aloud ----

test('lines: a JSON-looking line that does not parse gives only its complete say, without drawings; else nothing', () => {
  // cut in the middle of `draw`: the say is complete, the drawing is lost
  const cut = '{"say":"Paani garam hota hai.","draw":[{"t":"text","x":40,"y":4';
  assert.deepEqual(parseLine(cut), [{ say: 'Paani garam hota hai.', draws: [] }]);
  // escapes in the recovered string are decoded
  assert.deepEqual(parseLine('{"say":"a \\"quoted\\" word","draw":[{'), [{ say: 'a "quoted" word', draws: [] }]);
  // the say itself is cut: nothing is spoken
  assert.deepEqual(parseLine('{"say":"Paani garam ho'), []);
  assert.deepEqual(parseLine('{"draw":[{"t":"text","x":4'), []);
  assert.deepEqual(parseLine('[{"t":"line","x1":0'), []);
  // contains "say" without starting with a brace
  assert.deepEqual(parseLine('Step 1: "say": "Upar uthta hai", "draw": ['), [{ say: 'Upar uthta hai', draws: [] }]);
  assert.deepEqual(parseLine('"say": "unclosed'), []);
  // text that does not look like JSON is still spoken
  assert.deepEqual(parseLine('Water rises, then it cools.'), [{ say: 'Water rises, then it cools.', draws: [] }]);
  assert.deepEqual(parseLine('42'), [{ say: '42', draws: [] }]);
});

test('lines: an array of step objects is those steps in order; lone brackets, braces and commas are skipped', () => {
  assert.deepEqual(parseLine('[{"say":"one"},{"say":"two","draw":[{"t":"clear"}]},7]'), [
    { say: 'one', draws: [] },
    { say: 'two', draws: [{ t: 'clear' }] },
  ]);
  for (const lone of ['{', '}', '[', ']', ',', '},', '],', ']}', '}]', '}],', ']},', '}}', '] }']) {
    assert.deepEqual(parseLine(lone), [], lone);
  }
  // steps wrapped in an object: the opening is joined, each step line ends it, the closing line is not spoken
  const w = new StepParser();
  assert.deepEqual(w.push('{"steps":[\n{"say":"one"},\n{"say":"two"}\n]}\n'), [
    { say: 'one', draws: [] },
    { say: 'two', draws: [] },
  ]);
  assert.deepEqual(w.end(), []);
  // one object per line inside an array: the brackets and trailing commas are dropped, the steps kept
  const p = new StepParser();
  const out = p.push('[\n{"say":"one"},\n,\n{"say":"two"}\n]\n');
  assert.deepEqual(out, [
    { say: 'one', draws: [] },
    { say: 'two', draws: [] },
  ]);
  assert.deepEqual(p.end(), []);
});

test('lines: pretty-printed objects are joined while their braces are open and parsed whole', () => {
  const p = new StepParser();
  const pretty = JSON.stringify({ say: 'Upar thanda hota hai.', draw: [{ t: 'circle', cx: 10, cy: 10, r: 5 }] }, null, 2);
  assert.ok(pretty.split('\n').length > 5);
  const out = p.push(`${pretty}\n`);
  assert.deepEqual(out, [{ say: 'Upar thanda hota hai.', draws: [{ t: 'circle', color: 'white', sw: 3, cx: 10, cy: 10, r: 5 }] }]);
  // pretty-printed array of objects, streamed in small pieces
  const q = new StepParser();
  const text = `${JSON.stringify([{ say: 'a' }, { say: 'b', draw: [{ t: 'clear' }] }], null, 2)}\n`;
  const got = [];
  for (let i = 0; i < text.length; i += 3) got.push(...q.push(text.slice(i, i + 3)));
  got.push(...q.end());
  assert.deepEqual(got, [
    { say: 'a', draws: [] },
    { say: 'b', draws: [{ t: 'clear' }] },
  ]);
});

test('lines: joined lines that never balance get the salvage rule, never verbatim speech', () => {
  // the object never closes before the answer ends
  const p = new StepParser();
  assert.deepEqual(p.push('{\n  "say": "Bhaap banti hai.",\n  "draw": [\n    {"t": "text", "x": 4'), []);
  assert.deepEqual(p.end(), [{ say: 'Bhaap banti hai.', draws: [] }]);
  // over 2,000 characters without balancing: given up, and neither it nor its remaining key lines are spoken
  const q = new StepParser();
  const out = q.push(`{\n${'"k": 1,\n'.repeat(300)}}\n`);
  assert.deepEqual(out, []);
  assert.deepEqual(q.push('After it.\n'), [{ say: 'After it.', draws: [] }], 'plain text after the given-up object is spoken');
  // a whole step on its own line ends an object that never closed
  const r = new StepParser();
  assert.deepEqual(r.push('{"say":"first","draw":[\n{"say":"second"}\n'), [
    { say: 'first', draws: [] },
    { say: 'second', draws: [] },
  ]);
});

test('lines: an answer cut at its token limit does not speak its unfinished last line', () => {
  const p = new StepParser();
  assert.deepEqual(p.push('{"say":"one"}\nThe water rises and th'), [{ say: 'one', draws: [] }]);
  assert.deepEqual(p.end(true), [], 'plain unfinished text is dropped');
  const q = new StepParser();
  q.push('{"say":"one"}\n{"say":"Two is complete.","draw":[{"t":"te');
  assert.deepEqual(q.end(true), [{ say: 'Two is complete.', draws: [] }], 'a complete say is recovered, never the raw line');
  const r = new StepParser();
  r.push('{"say":"one"}\n{"say":"cut in the mid');
  assert.deepEqual(r.end(true), []);
  // the same plain last line without truncation is spoken (the model finished it)
  const s = new StepParser();
  s.push('The end.');
  assert.deepEqual(s.end(), [{ say: 'The end.', draws: [] }]);
});

test('lines: at most 12 steps per answer', () => {
  const p = new StepParser();
  const text = Array.from({ length: 15 }, (_, i) => `{"say":"step ${i}"}\n`).join('');
  const out = p.push(text);
  assert.equal(out.length, MAX_STEPS);
  assert.equal(out[11]?.say, 'step 11');
  assert.ok(p.full);
  assert.deepEqual(p.push('{"say":"more"}\n'), []);
  assert.deepEqual(p.end(), []);
});

test('lines: say is cut to 220 characters at a word boundary', () => {
  const long = 'word '.repeat(100);
  const [s] = parseLine(JSON.stringify({ say: long }));
  assert.ok(s && s.say.length <= MAX_SAY && s.say.length > 200);
  assert.ok(s && s.say.endsWith('word'));
  const [plain] = parseLine('x'.repeat(500));
  assert.equal(plain?.say.length, MAX_SAY);
});

test('client messages: type-checked and capped; unknown or oversize ones give null', () => {
  assert.deepEqual(parseClientMessage('{"type":"begin"}', 6000), { type: 'begin' });
  assert.deepEqual(parseClientMessage('{"type":"stop"}', 6000), { type: 'stop' });
  assert.deepEqual(parseClientMessage('{"type":"ask","text":"  why?  "}', 6000), { type: 'ask', text: 'why?' });
  assert.equal(parseClientMessage(JSON.stringify({ type: 'ask', text: 'x'.repeat(501) }), 6000), null);
  assert.equal(parseClientMessage('{"type":"ask","text":""}', 6000), null);
  assert.equal(parseClientMessage('{"type":"ask","text":5}', 6000), null);
  assert.equal(parseClientMessage('{"type":"url","url":"https://x"}', 6000), null);
  assert.equal(parseClientMessage('not json', 6000), null);
  assert.equal(parseClientMessage('[1,2]', 6000), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'begin', pad: 'x'.repeat(5000) }), 6000), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'context', sentences: [], pad: 'x'.repeat(70_000) }), 6000), null);
  assert.equal(parseClientMessage('{"type":"context","videoSec":-1,"sentences":[]}', 6000), null);
  assert.equal(parseClientMessage('{"type":"context","videoSec":5}', 6000), null);
});

test('client messages: context keeps the latest 200 sentences within the character cap', () => {
  const sentences = Array.from({ length: 250 }, (_, i) => ({ sec: i, text: `s${i}` }));
  const c = parseClientMessage(JSON.stringify({ type: 'context', videoSec: 250, sentences }), 6000);
  assert.ok(c && c.type === 'context');
  assert.equal(c.context.sentences.length, 200);
  assert.equal(c.context.sentences[0]?.text, 's50');
  assert.equal(c.context.videoSec, 250);

  const big = Array.from({ length: 10 }, (_, i) => ({ sec: i, text: `${i}`.repeat(100) }));
  const capped = parseClientMessage(JSON.stringify({ type: 'context', videoSec: null, sentences: big }), 350);
  assert.ok(capped && capped.type === 'context');
  assert.deepEqual(capped.context.sentences.map((s) => s.sec), [7, 8, 9]);
  assert.equal(capped.context.videoSec, null);

  const mixed = parseClientMessage(
    JSON.stringify({ type: 'context', sentences: [{ sec: 'x', text: 'a' }, { text: 7 }, { text: ' b ' }, { sec: 3, text: 'c' }] }),
    6000,
  );
  assert.deepEqual(mixed && mixed.type === 'context' ? mixed.context.sentences : null, [
    { sec: null, text: 'b' },
    { sec: 3, text: 'c' },
  ]);
  const one = parseClientMessage(JSON.stringify({ type: 'context', sentences: [{ sec: 1, text: 'z'.repeat(900) }] }), 100);
  assert.equal(one && one.type === 'context' ? one.context.sentences[0]?.text.length : 0, 100);
});

test('prompt: names the language, teaches the format and the drawing rules', () => {
  const p = systemPrompt('ta-IN');
  assert.match(p, /Speak in Tamil/);
  assert.match(p, /technical terms in English/);
  assert.match(p, /one object per line/);
  assert.match(p, /480 wide and 540 high/);
  assert.match(p, /start with clear only when changing topic/);
  assert.equal(contextMessage(null), 'No transcript of the video is available.');
  assert.match(contextMessage({ videoSec: 75, sentences: [{ sec: 61, text: 'hello' }] }), /paused at 1:15\.\n\[1:01\] hello/);
});

test('conversation: trimmed from the oldest turns to stay under 24,000 characters', () => {
  const ctx = { videoSec: 10, sentences: [{ sec: 1, text: 'c'.repeat(6000) }] };
  const turns = Array.from({ length: 10 }, (_, i) => ({ user: `q${i}`, assistant: `${i}`.repeat(2000) }));
  const msgs = buildConversation('hi-IN', ctx, turns, 'now?');
  const size = msgs.reduce((n, m) => n + m.content.length, 0);
  assert.ok(size < MAX_CONVERSATION_CHARS, String(size));
  assert.equal(msgs[0]?.role, 'system');
  assert.equal(msgs[msgs.length - 1]?.content, 'now?');
  assert.ok(!msgs.some((m) => m.content === 'q0'), 'the oldest turn goes first');
  assert.ok(msgs.some((m) => m.content === 'q9'), 'the newest turn stays');
});

test('the relay and the extension share one drawing rule (the two files are the same)', () => {
  const server = readFileSync(new URL('../../src/draw.ts', import.meta.url), 'utf8');
  const extension = readFileSync(new URL('../../../extension/src/draw.ts', import.meta.url), 'utf8');
  assert.equal(server, extension);
  const sTest = readFileSync(new URL('../../test/draw.test.ts', import.meta.url), 'utf8');
  const eTest = readFileSync(new URL('../../../extension/test/draw.test.ts', import.meta.url), 'utf8');
  assert.equal(sTest, eTest);
});
