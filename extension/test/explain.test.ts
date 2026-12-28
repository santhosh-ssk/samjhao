import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BoardPlan, CHALK, FADE_MS, HIGHLIGHT_MS, MAX_ELEMENTS, commandSpecs, type ElementFrame } from '../src/board-plan.js';
import { validateDraw, type DrawCommand } from '../src/draw.js';
import { ECHO_WINDOW_MS, EchoGuard, isUserSpeech, words } from '../src/echo.js';
import { CONTEXT_MAX_SENTENCES, NO_CONTEXT_TEXT, buildContext, capLatest } from '../src/explain-context.js';
import {
  MIC_LOST_TEXT,
  MIC_UNAVAILABLE,
  askMessage,
  contextMessage,
  endedText,
  explainUrl,
  parseExplainEvent,
} from '../src/explain-messages.js';
import { contextSource, type SourceInput } from '../src/explain-source.js';
import { CancelToken, undoStart } from '../src/explain-start.js';
import { StepStarts, type StepStartHooks } from '../src/step-starts.js';
import { EXPLAIN_SCHEDULER_CAPS, StreamScheduler } from '../src/stream-player.js';
import { acceptMessage } from '../src/guard.js';
import type { SentenceRow } from '../src/history.js';
import { parseContentVideoReply } from '../src/messages.js';

const cmd = (raw: Record<string, unknown>): DrawCommand => {
  const c = validateDraw(raw);
  assert.ok(c, JSON.stringify(raw));
  return c;
};

// ---- board plan: commands → element specs ----

test('board: every drawing command becomes element specs with plain attribute values', () => {
  const line = commandSpecs(cmd({ t: 'line', id: 'l', x1: 0, y1: 0, x2: 30, y2: 40, color: 'yellow', sw: 4 }));
  assert.deepEqual(line, [
    { tag: 'line', ref: 'l', attrs: { x1: '0', y1: '0', x2: '30', y2: '40', stroke: CHALK.yellow, 'stroke-width': '4', fill: 'none' }, length: 50 },
  ]);
  const arrow = commandSpecs(cmd({ t: 'arrow', x1: 0, y1: 0, x2: 100, y2: 0 }));
  assert.equal(arrow[0]?.tag, 'path');
  assert.match(arrow[0]?.attrs['d'] ?? '', /^M 0 0 L 100 0 M [\d.]+ [\d.-]+ L 100 0 L [\d.]+ [\d.-]+$/);
  assert.equal(arrow[0]?.length, 100 + 28);
  const rect = commandSpecs(cmd({ t: 'rect', x: 10, y: 10, w: 50, h: 20 }));
  assert.deepEqual([rect[0]?.tag, rect[0]?.attrs['width'], rect[0]?.attrs['height'], rect[0]?.length], ['rect', '50', '20', 140]);
  const circle = commandSpecs(cmd({ t: 'circle', cx: 50, cy: 50, r: 10 }));
  assert.ok(Math.abs((circle[0]?.length ?? 0) - 2 * Math.PI * 10) < 1e-9);
  const ellipse = commandSpecs(cmd({ t: 'ellipse', cx: 50, cy: 50, rx: 10, ry: 10 }));
  assert.ok(Math.abs((ellipse[0]?.length ?? 0) - 2 * Math.PI * 10) < 1e-9, 'a round ellipse is a circle');
  const path = commandSpecs(cmd({ t: 'path', d: 'M 1 1 L 5 5' }));
  assert.deepEqual([path[0]?.tag, path[0]?.attrs['d'], path[0]?.length], ['path', 'M 1 1 L 5 5', null]);
  const text = commandSpecs(cmd({ t: 'text', x: 5, y: 30, text: '<b>hi</b>', size: 24, color: 'green' }));
  assert.deepEqual(text, [
    { tag: 'text', ref: null, attrs: { x: '5', y: '30', 'font-size': '24', fill: CHALK.green, stroke: 'none', 'text-anchor': 'start' }, text: '<b>hi</b>', length: null },
  ]);
  const brace = commandSpecs(cmd({ t: 'brace', id: 'b', x1: 100, y1: 100, x2: 300, y2: 100, label: 'mass' }));
  assert.deepEqual(brace.map((s) => [s.tag, s.ref, s.text]), [['path', 'b', undefined], ['text', 'b', 'mass']]);
  assert.match(brace[0]?.attrs['d'] ?? '', /^M 100 100 C .* M .* C .* 300 100$/);
  for (const c of [{ t: 'clear' }, { t: 'highlight', ref: 'b' }, { t: 'erase', ref: 'b' }]) assert.deepEqual(commandSpecs(cmd(c)), []);
  // no attribute name an element could act on, and no value outside numbers, path data and fixed words
  for (const s of [...line, ...arrow, ...rect, ...circle, ...ellipse, ...path, ...text, ...brace]) {
    for (const [k, v] of Object.entries(s.attrs)) {
      assert.ok(!/^on|href|style/i.test(k), k);
      assert.match(v, /^[\w #.,-]*$/, `${k}=${v}`);
    }
  }
});

// ---- board plan: timing ----

const step = (id: number, draws: Record<string, unknown>[], estMs = 1000, say = `say ${id}`) => ({
  id,
  say,
  draws: draws.map(cmd),
  estMs,
});
const T = (x: number, y = 10, id?: string): Record<string, unknown> => ({ t: 'text', x, y, text: 'abcd', ...(id ? { id } : {}) });
const progress = (fs: ElementFrame[]): number[] => fs.map((f) => Math.round(f.progress * 100) / 100);

test('board: without voice, a step is shown at once and its commands revealed one after another across estMs', () => {
  const p = new BoardPlan(false);
  p.addStep(step(1, [T(1), T(2)], 1000));
  assert.deepEqual(progress(p.frame(0)), [0]);
  assert.equal(p.currentSay(), 'say 1');
  assert.deepEqual(progress(p.frame(250)), [0.5]);
  assert.deepEqual(progress(p.frame(500)), [1, 0]);
  assert.deepEqual(progress(p.frame(750)), [1, 0.5]);
  p.addStep(step(2, [T(3)], 400));
  assert.deepEqual(progress(p.frame(999)), [1, 1], 'the next step waits for the first one’s time');
  assert.deepEqual(progress(p.frame(1000)), [1, 1, 0]);
  assert.equal(p.currentSay(), 'say 2');
  assert.deepEqual(progress(p.frame(1200)), [1, 1, 0.5]);
  assert.ok(p.busy());
  p.frame(1400);
  assert.ok(!p.busy());
});

test('board: with voice, a step starts with its audio; the real length shortens the reveal; an early end completes it', () => {
  const p = new BoardPlan(true);
  p.addStep(step(1, [T(1), T(2)], 2000));
  assert.deepEqual(p.frame(0), [], 'nothing before the audio starts');
  p.audioStart(1, 100);
  assert.deepEqual(progress(p.frame(100)), [0]);
  p.audioLength(1, 1000); // shorter than estMs: over 1 s
  assert.deepEqual(progress(p.frame(350)), [0.5]);
  assert.deepEqual(progress(p.frame(600)), [1, 0]);
  p.audioEnd(1, 700); // audio ended early: all of it at once
  assert.deepEqual(progress(p.frame(700)), [1, 1]);
  assert.ok(!p.busy());

  // a longer real length does not stretch the reveal past estMs
  const q = new BoardPlan(true);
  q.addStep(step(5, [T(1), T(2)], 1000));
  q.audioStart(5, 0);
  q.audioLength(5, 5000);
  assert.deepEqual(progress(q.frame(500)), [1, 0]);
});

test('board: with voice, a step whose speech failed is shown on its own clock in its turn; a later audio start completes earlier steps', () => {
  const p = new BoardPlan(true);
  p.addStep(step(1, [T(1)], 500));
  p.addStep(step(2, [T(2)], 500));
  p.addStep(step(3, [T(3)], 500));
  p.audioEnd(1, 0); // failed before playing
  assert.deepEqual(progress(p.frame(0)), [0]);
  assert.deepEqual(progress(p.frame(500)), [1], 'step 2 waits for its audio');
  p.audioStart(3, 600); // step 2 never played: completed at once, then step 3
  assert.deepEqual(progress(p.frame(600)), [1, 1, 0]);
  assert.equal(p.currentSay(), 'say 3');
  // a step with nothing to say gets no audio: it never waits for one
  const q = new BoardPlan(true);
  q.addStep(step(9, [T(1)], 0, ''));
  assert.deepEqual(progress(q.frame(0)), [1]);
});

test('board: interrupt completes the step being drawn and discards the later ones', () => {
  const p = new BoardPlan(false);
  p.addStep(step(1, [T(1), T(2)], 1000));
  p.addStep(step(2, [T(3)], 1000));
  p.frame(0);
  p.interrupt(100);
  assert.deepEqual(progress(p.frame(100)), [1, 1]);
  assert.deepEqual(progress(p.frame(5000)), [1, 1], 'step 2 never shows');
  assert.ok(!p.busy());
});

test('board: highlight pulses for 1.2 s, erase fades the element out, clear wipes the board, an id drawn again replaces', () => {
  const p = new BoardPlan(false);
  p.addStep(step(1, [T(1, 10, 'a'), T(2, 10, 'b')], 0));
  assert.equal(p.frame(0).length, 2);
  p.addStep(step(2, [{ t: 'highlight', ref: 'a' }, { t: 'erase', ref: 'b' }], 0));
  const f = p.frame(10);
  assert.equal(f[0]?.highlight, 0);
  assert.equal(f[1]?.fade, 1);
  const g = p.frame(10 + FADE_MS / 2);
  assert.ok((g[0]?.highlight ?? 0) > 0);
  assert.ok(Math.abs((g[1]?.fade ?? 0) - 0.5) < 1e-9);
  const h = p.frame(10 + HIGHLIGHT_MS);
  assert.equal(h.length, 1, 'the erased element is gone');
  assert.equal(h[0]?.highlight, null);
  p.addStep(step(3, [T(9, 50, 'a')], 0));
  const r = p.frame(2000);
  assert.equal(r.length, 1);
  assert.equal(r[0]?.spec.attrs['x'], '9', 'drawing id a again replaced the old a');
  p.addStep(step(4, [{ t: 'clear' }, T(7)], 0));
  const c = p.frame(3000);
  assert.deepEqual(c.map((e) => e.spec.attrs['x']), ['7']);
  p.clearBoard();
  assert.deepEqual(p.frame(3001), []);
});

test('board: at most 150 elements, the oldest removed first', () => {
  const p = new BoardPlan(false);
  for (let i = 0; i < 40; i++) p.addStep(step(i + 1, [T(i), T(i), T(i), T(i)], 0));
  let frames: ElementFrame[] = [];
  for (let t = 0; t < 50; t++) frames = p.frame(t);
  assert.equal(frames.length, MAX_ELEMENTS);
  // 160 drawn: the 10 oldest (steps 1 and 2, and half of step 3) went first
  assert.equal(frames[0]?.spec.attrs['x'], '2');
  assert.equal(frames[MAX_ELEMENTS - 1]?.spec.attrs['x'], '39');
});

// ---- board starts with the audio, not with its scheduling (round 2, F5) ----

/** Hand-moved clocks: wall ms and the audio clock move together; timers fire in time order. */
function handClock(): { clock: { ms: number; audio: number }; hooks: Pick<StepStartHooks, 'audioNow' | 'setTimer' | 'clearTimer'>; advance(ms: number): void } {
  const clock = { ms: 0, audio: 10 };
  let timers: Array<{ at: number; fn: () => void }> = [];
  return {
    clock,
    hooks: {
      audioNow: () => clock.audio,
      setTimer: (fn, ms) => {
        const t = { at: clock.ms + ms, fn };
        timers.push(t);
        return t;
      },
      clearTimer: (h) => (timers = timers.filter((t) => t !== h)),
    },
    advance(to) {
      for (;;) {
        const due = timers.filter((t) => t.at <= to).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        clock.ms = Math.max(clock.ms, due.at);
        clock.audio = 10 + clock.ms / 1000;
        due.fn();
      }
      clock.ms = to;
      clock.audio = 10 + to / 1000;
    },
  };
}

test('board timing: a step starts when its audio plays (op.at), and the step before is completed only then', () => {
  const h = handClock();
  const plan = new BoardPlan(true);
  const starts = new StepStarts({ ...h.hooks, start: (id) => plan.audioStart(id, h.clock.ms) });
  const firstChunk = new Set<number>();
  const s = new StreamScheduler({
    audioNow: () => h.clock.audio,
    nowMs: () => h.clock.ms,
    play: (op) => {
      if (firstChunk.has(op.id)) return;
      firstChunk.add(op.id);
      starts.scheduled(op.id, op.at);
    },
  }, EXPLAIN_SCHEDULER_CAPS);
  plan.addStep(step(1, [T(1), T(2)], 3000));
  plan.addStep(step(2, [T(3)], 1000));
  s.start(1, 8000);
  s.chunk(1, new Float32Array(3 * 8000)); // 3 s, scheduled after the 0.12 s lead
  s.end(1);
  s.start(2, 8000);
  s.chunk(2, new Float32Array(8000));
  s.end(2);
  assert.equal(plan.currentSay(), '', 'scheduled is not playing');
  h.advance(120);
  assert.equal(plan.currentSay(), 'say 1');
  // under 2 s left of step 1: step 2 is handed to the audio clock, to play at 13.12 s
  h.advance(1_200);
  s.tick();
  assert.ok(starts.waiting(2));
  assert.equal(plan.currentSay(), 'say 1', 'the caption stays with the speech that is playing');
  assert.deepEqual(progress(plan.frame(1_200)), [0.72], 'step 1 still being drawn');
  h.advance(3_119);
  assert.equal(plan.currentSay(), 'say 1');
  assert.ok(plan.frame(3_119)[1]!.progress < 1, 'step 1 not completed early');
  h.advance(3_120);
  assert.equal(plan.currentSay(), 'say 2');
  assert.deepEqual(progress(plan.frame(3_120)), [1, 1, 0], 'step 1 completed exactly when step 2 starts');
});

test('board timing: audio already due starts at once; a late timer runs before the step ends; stop clears', () => {
  const h = handClock();
  const started: number[] = [];
  const starts = new StepStarts({ ...h.hooks, start: (id) => started.push(id) });
  starts.scheduled(1, 9.5); // in the past
  assert.deepEqual(started, [1]);
  starts.scheduled(2, 11);
  starts.scheduled(2, 11); // once
  starts.ended(2); // ended before its timer fired: started first
  assert.deepEqual(started, [1, 2]);
  h.advance(5_000);
  assert.deepEqual(started, [1, 2], 'not started twice');
  starts.scheduled(3, 20); // the audio clock is at 15 s now
  assert.ok(starts.waiting(3));
  starts.clear();
  starts.ended(3);
  h.advance(10_000);
  assert.deepEqual(started, [1, 2], 'a stop cancels pending starts');
});

// ---- echo rule ----

test('echo: heard text counts as the user only with 2 words not spoken by the agent in the last 8 s', () => {
  assert.deepEqual(words('Hello, World! नमस्ते दुनिया 42'), ['hello', 'world', 'नमस्ते', 'दुनिया', '42']);
  const recent = new Set(words('Water rises and forms clouds.'));
  assert.equal(isUserSpeech('water, rises!', recent), false);
  assert.equal(isUserSpeech('water rises why', recent), false, 'one new word is not enough');
  assert.equal(isUserSpeech('but why does it', recent), true);
  const g = new EchoGuard();
  g.started(1, 'Paani garam hota hai');
  assert.equal(g.isUser('paani garam', 0), false);
  g.ended(1, 1000);
  assert.equal(g.isUser('Paani GARAM hota', 1000 + ECHO_WINDOW_MS), false, 'still within 8 s of the end');
  assert.equal(g.isUser('paani garam', 1001 + ECHO_WINDOW_MS), true, 'forgotten after 8 s');
  g.started(2, 'still playing');
  assert.equal(g.isUser('still playing', 1_000_000), false, 'a step still playing never expires');
});

// ---- context builder ----

const row = (videoSec: number | null, source: string, seq = 0, targetLang = 'hi-IN'): SentenceRow => ({
  videoKey: 'k',
  seq,
  videoSec,
  videoEndSec: videoSec,
  wallTime: 0,
  sourceLang: 'en-IN',
  source,
  targetLang,
  translated: null,
});
const entry = (id: number, source: string) => ({ epoch: 1, id, source, translated: `T(${source})` });

test('context: stored sentences from 120 s before to 5 s after the pause, source text, once per spoken sentence', () => {
  const stored = [
    row(10, 'too early', 1),
    row(200, 'in window', 2),
    row(200, 'in window', 3, 'ta-IN'), // the same sentence stored for another subtitle language
    row(304, 'just after', 4),
    row(306, 'too late', 5),
    row(null, 'no time', 6),
    row(185, 'first', 7),
  ];
  const c = buildContext(300, stored, [entry(1, 'session line')]);
  assert.deepEqual(c, {
    videoSec: 300,
    source: 'stored',
    sentences: [
      { sec: 185, text: 'first' },
      { sec: 200, text: 'in window' },
      { sec: 304, text: 'just after' },
    ],
  });
});

test('context: falls back to the session transcript, then to nothing; the latest kept within the caps', () => {
  const s = buildContext(300, [row(10, 'far away')], [entry(1, 'one'), entry(2, ' two ')]);
  assert.deepEqual(s, { videoSec: 300, source: 'session', sentences: [{ sec: null, text: 'one' }, { sec: null, text: 'two' }] });
  assert.deepEqual(buildContext(null, null, [entry(1, 'x')])?.source, 'session');
  assert.equal(buildContext(300, null, []), null);
  assert.equal(buildContext(300, [], [entry(1, '   ')]), null);
  assert.equal(NO_CONTEXT_TEXT, 'Play the video with Samjhao on first, then pause and ask.');
  // without a known time, the latest stored sentences
  assert.equal(buildContext(null, [row(5, 'a'), row(900, 'b')], [])?.sentences.length, 2);
  const many = Array.from({ length: 300 }, (_, i) => ({ sec: i, text: `s${i}` }));
  const kept = capLatest(many);
  assert.equal(kept.length, CONTEXT_MAX_SENTENCES);
  assert.equal(kept[kept.length - 1]?.text, 's299');
  const big = capLatest(Array.from({ length: 10 }, (_, i) => ({ sec: i, text: 'x'.repeat(1000) })), 3500);
  assert.deepEqual(big.map((x) => x.sec), [7, 8, 9]);
});

// ---- which transcript, for the tab asked about now (round 2, F4) ----

const VID_A = 'https://www.youtube.com/watch?v=AAAAAAAAAAA';
const VID_B = 'https://www.youtube.com/watch?v=BBBBBBBBBBB';
const src = (
  over: Partial<Omit<SourceInput, 'session'>> & { session?: Partial<SourceInput['session']> },
): ReturnType<typeof contextSource> =>
  contextSource({
    tabId: 1,
    tabUrl: VID_A,
    incognito: false,
    sessionKey: 'youtube:AAAAAAAAAAA',
    ...over,
    session: { tabId: 1, active: true, linesTabId: 1, ...over.session },
  });

test('source: live on the tab asked about: its stored key and its lines, even when the link is not visible', () => {
  assert.deepEqual(src({}), { key: 'youtube:AAAAAAAAAAA', sessionLines: true });
  assert.deepEqual(src({ tabUrl: undefined }), { key: 'youtube:AAAAAAAAAAA', sessionLines: true });
});

test('source: after a stop, another video in the same tab gets nothing of the old one', () => {
  const stopped = { active: false };
  assert.deepEqual(src({ session: stopped, tabUrl: VID_B }), { key: 'youtube:BBBBBBBBBBB', sessionLines: false });
  assert.deepEqual(src({ session: stopped, tabUrl: undefined }), { key: null, sessionLines: false }, 'link not visible: nothing');
  // the same video after the stop (the link still gives the key): both
  assert.deepEqual(src({ session: stopped, tabUrl: `${VID_A}&t=42s` }), { key: 'youtube:AAAAAAAAAAA', sessionLines: true });
  // with Remember off the session has no key: its lines cannot be tied to the video once stopped
  assert.deepEqual(src({ session: stopped, sessionKey: null }), { key: 'youtube:AAAAAAAAAAA', sessionLines: false });
});

test('source: a request from tab B while the session belongs to tab A gives nothing of A', () => {
  const onA = { tabId: 1, active: true, linesTabId: 1 };
  assert.deepEqual(src({ tabId: 2, tabUrl: undefined, session: onA }), { key: null, sessionLines: false });
  // tab B showing the very same video: its own stored history by its link, never A's transcript lines
  assert.deepEqual(src({ tabId: 2, tabUrl: VID_A, session: onA }), { key: 'youtube:AAAAAAAAAAA', sessionLines: false });
  // a failed start on B moved the session's tab to B, but the lines were heard in A
  assert.deepEqual(src({ tabId: 2, tabUrl: undefined, session: { tabId: 2, active: false, linesTabId: 1 } }), {
    key: null,
    sessionLines: false,
  });
});

test('source: incognito session lines only for their own tab, and never a stored key', () => {
  const inc = { incognito: true, sessionKey: null, tabUrl: VID_A };
  assert.deepEqual(src({ ...inc, session: { tabId: 5, active: true, linesTabId: 5 }, tabId: 5 }), { key: null, sessionLines: true });
  assert.deepEqual(src({ ...inc, session: { tabId: 5, active: true, linesTabId: 5 }, tabId: 6 }), { key: null, sessionLines: false });
  assert.deepEqual(src({ tabId: 6, session: { tabId: 5, active: true, linesTabId: 5 }, sessionKey: null }), {
    key: 'youtube:AAAAAAAAAAA',
    sessionLines: false,
  });
  // once stopped, an incognito session's lines cannot be tied to the video any more
  assert.deepEqual(src({ ...inc, session: { tabId: 5, active: false, linesTabId: 5 }, tabId: 5 }), { key: null, sessionLines: false });
});

test('source: with nothing that qualifies the context is null (Start stays disabled with the usual line)', () => {
  const s = src({ tabId: 2, tabUrl: undefined });
  assert.equal(buildContext(75, null, s.sessionLines ? [entry(1, 'line of tab 1')] : []), null);
});

// ---- a start cancelled before the call exists (round 2, F3) ----

test('start: a cancel token is set once and stays set', () => {
  const t = new CancelToken();
  assert.equal(t.cancelled, false);
  t.cancel();
  t.cancel();
  assert.equal(t.cancelled, true);
});

test('start: what a cancelled (or context-less) start undoes, by how far it got', () => {
  // left during the microphone prompt: the microphone is released, the video was never paused
  assert.deepEqual(undoStart({ mic: true, paused: null }), { stopMic: true, playVideo: false });
  // left while the service worker paused a playing video: it plays again
  assert.deepEqual(undoStart({ mic: true, paused: { ok: true, wasPaused: false } }), { stopMic: true, playVideo: true });
  // the video was already paused by the user: it stays paused
  assert.deepEqual(undoStart({ mic: false, paused: { ok: true, wasPaused: true } }), { stopMic: false, playVideo: false });
  // no video was found: nothing to play
  assert.deepEqual(undoStart({ mic: false, paused: { ok: false, wasPaused: false } }), { stopMic: false, playVideo: false });
});

test('start: a start checks its token after every await and undoes what it did', async () => {
  // the start path of explain-tab.ts, with its awaits as hand-resolved promises
  const log: string[] = [];
  async function startLike(token: CancelToken, mic: Promise<boolean>, pause: Promise<{ ok: boolean; wasPaused: boolean }>): Promise<string> {
    const gotMic = await mic;
    const undo = (paused: { ok: boolean; wasPaused: boolean } | null): string => {
      const u = undoStart({ mic: gotMic, paused });
      if (u.stopMic) log.push('stopMic');
      if (u.playVideo) log.push('play');
      return 'ready';
    };
    if (token.cancelled) return undo(null);
    log.push('pause');
    const reply = await pause;
    if (token.cancelled) return undo(reply);
    log.push('call');
    return 'call';
  }
  let resolveMic!: (v: boolean) => void;
  const t1 = new CancelToken();
  const p1 = startLike(t1, new Promise((r) => (resolveMic = r)), Promise.resolve({ ok: true, wasPaused: false }));
  t1.cancel(); // the tab is left while the prompt is open
  resolveMic(true);
  assert.equal(await p1, 'ready');
  assert.deepEqual(log, ['stopMic'], 'never paused, no call');

  log.length = 0;
  let resolvePause!: (v: { ok: boolean; wasPaused: boolean }) => void;
  const t2 = new CancelToken();
  const p2 = startLike(t2, Promise.resolve(true), new Promise((r) => (resolvePause = r)));
  await new Promise((r) => setImmediate(r));
  t2.cancel(); // the side view closes while the service worker pauses
  resolvePause({ ok: true, wasPaused: false });
  assert.equal(await p2, 'ready');
  assert.deepEqual(log, ['pause', 'stopMic', 'play'], 'paused, then played again; no call');
});

// ---- relay messages (D4) ----

test('messages: every relay message of the call is parsed; malformed ones give null', () => {
  assert.deepEqual(parseExplainEvent('{"type":"ready","userId":"dev:a","remainingSeconds":600,"voice":true,"maxMinutes":10}'), {
    type: 'ready', remainingSeconds: 600, voice: true, maxMinutes: 10,
  });
  assert.equal(parseExplainEvent('{"type":"ready"}'), null);
  assert.deepEqual(parseExplainEvent('{"type":"heard","text":"  why  is ","final":true}'), { type: 'heard', text: 'why is', final: true });
  assert.deepEqual(parseExplainEvent('{"type":"heard","text":"so"}'), { type: 'heard', text: 'so', final: false });
  assert.deepEqual(parseExplainEvent('{"type":"turn_start","turn":2}'), { type: 'turn_start', turn: 2 });
  assert.equal(parseExplainEvent('{"type":"turn_start","turn":-1}'), null);
  const s = parseExplainEvent(JSON.stringify({
    type: 'step', turn: 1, id: 3, say: 'x'.repeat(300), estMs: 1e9,
    draws: [{ t: 'text', x: 1, y: 1, text: 'ok' }, { t: 'image', href: 'javascript:alert(1)' }, { t: 'path', d: 'M 0 0 "><script>' }],
  }));
  assert.ok(s && s.type === 'step');
  assert.equal(s.say.length, 220);
  assert.equal(s.estMs, 60_000);
  assert.deepEqual(s.draws.map((d) => d.t), ['text'], 'the drawing rule runs again in the extension');
  assert.equal(parseExplainEvent('{"type":"step","turn":1,"id":1.5,"say":"a"}'), null);
  assert.deepEqual(parseExplainEvent('{"type":"audio_start","id":3,"sampleRate":24000}'), { type: 'audio_start', id: 3, sampleRate: 24000 });
  assert.deepEqual(parseExplainEvent('{"type":"audio_end","id":3}'), { type: 'audio_end', id: 3 });
  assert.deepEqual(parseExplainEvent('{"type":"audio_end","id":3,"error":"tts_failed"}'), { type: 'audio_end', id: 3, error: 'tts_failed' });
  assert.deepEqual(parseExplainEvent('{"type":"audio_end","id":3,"error":"<b>"}'), { type: 'audio_end', id: 3 });
  for (const reason of ['done', 'interrupted', 'error', 'limit']) {
    assert.deepEqual(parseExplainEvent(JSON.stringify({ type: 'turn_end', turn: 1, reason })), { type: 'turn_end', turn: 1, reason });
  }
  assert.equal(parseExplainEvent('{"type":"turn_end","turn":1,"reason":"later"}'), null);
  assert.deepEqual(parseExplainEvent('{"type":"usage","usedSeconds":3,"remainingSeconds":597,"sessionInr":0.1}'), { type: 'usage', remainingSeconds: 597 });
  assert.deepEqual(parseExplainEvent('{"type":"error","code":"limit"}'), { type: 'error', code: 'limit' });
  // round 2 (F6): the one error that leaves the call open, and the line shown with the text box
  assert.deepEqual(parseExplainEvent('{"type":"error","code":"mic_unavailable"}'), { type: 'error', code: MIC_UNAVAILABLE });
  assert.equal(MIC_LOST_TEXT, "I can't hear the microphone any more — type your question.");
  assert.equal(parseExplainEvent('{"type":"error","code":"<script>"}'), null);
  assert.equal(parseExplainEvent('nope'), null);
  assert.equal(parseExplainEvent('{"type":"partial","text":"x"}'), null);
});

test('messages: what the side view sends; ended lines in plain words', () => {
  assert.equal(explainUrl('ws://localhost:8787', 'hi-IN', ''), 'ws://localhost:8787/explain?lang=hi-IN');
  assert.equal(explainUrl('wss://r.example', 'ta-IN', 'priya'), 'wss://r.example/explain?lang=ta-IN&speaker=priya');
  assert.equal(askMessage('   '), null);
  assert.equal(JSON.parse(askMessage('y'.repeat(600)) ?? '{}').text.length, 500);
  assert.deepEqual(JSON.parse(contextMessage(75, [{ sec: 70, text: 'a' }])), { type: 'context', videoSec: 75, sentences: [{ sec: 70, text: 'a' }] });
  assert.match(endedText('limit'), /limit/);
  assert.match(endedText('quota'), /free minutes/);
  assert.equal(endedText(null), 'Ended.');
  assert.match(endedText('something_new'), /went wrong/);
});

test('videoControl: only the side view may send it; a content script reply is checked', () => {
  const ID = 'abcdefghijklmnopabcdefghijklmnop';
  const page = { id: ID, url: `chrome-extension://${ID}/sidepanel.html` };
  const content = { id: ID, url: 'https://example.com/', tab: {}, frameId: 0, documentLifecycle: 'active' };
  const offscreen = { id: ID, url: `chrome-extension://${ID}/offscreen.html` };
  assert.equal(acceptMessage('videoControl', page, ID), true);
  assert.equal(acceptMessage('videoControl', content, ID), false);
  assert.equal(acceptMessage('videoControl', offscreen, ID), false);
  assert.deepEqual(parseContentVideoReply({ ok: true, currentTime: 75.5, paused: false }), { ok: true, videoSec: 75.5, wasPaused: false });
  assert.deepEqual(parseContentVideoReply({ ok: true, currentTime: -3, paused: true }), { ok: true, videoSec: null, wasPaused: true });
  assert.deepEqual(parseContentVideoReply({ ok: true, currentTime: 'x' }), { ok: true, videoSec: null, wasPaused: false });
  assert.deepEqual(parseContentVideoReply(null), { ok: false, videoSec: null, wasPaused: false });
});
