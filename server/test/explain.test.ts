import { test } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { loadConfig } from '../src/config.js';
import { inputChars, type ChatMessage } from '../src/chat.js';
import type { ExplainDeps } from '../src/explain.js';
import { startRelay, type Relay } from '../src/index.js';
import { isoDay, MemoryUsageStore } from '../src/usage.js';
import { testEnv, ttsTestEnv } from './env.js';
import {
  answer,
  connectExplain,
  delta,
  fakeChat,
  fakeStt,
  fakeTts,
  manualTimers,
  type Client,
  type Event,
  type FakeChat,
  type FakeStt,
  type FakeTts,
  type Handler,
  type TtsHandler,
} from './explain-fakes.js';

const KEY = 'explain-test-key-not-real';
const SAY1 = 'Paani garam hokar upar uthta hai.';
const SAY2 = 'Upar jaakar woh thanda hota hai.';
const LINE1 = JSON.stringify({ say: SAY1, draw: [{ t: 'text', id: 'sea', x: 40, y: 480, text: 'Sea' }, { t: 'image' }] });
const LINE2 = JSON.stringify({ say: SAY2, draw: [{ t: 'highlight', ref: 'sea' }] });
const CONTEXT_TEXT = 'The water cycle starts at the sea.';
const QUESTION = 'Why does vapour rise at all?';

interface Rig {
  relay: Relay;
  stt: FakeStt;
  chat: FakeChat;
  tts: FakeTts;
  store: MemoryUsageStore;
  logs: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

const fastTimers = { authTimeoutMs: 200, meterIntervalMs: 60_000, limitCheckIntervalMs: 60_000 };

async function rig(
  chatHandlers: Handler[],
  opts: { env?: Record<string, string>; tts?: TtsHandler; explain?: Partial<Omit<ExplainDeps, 'config' | 'limits' | 'log'>> } = {},
): Promise<Rig> {
  const stt = await fakeStt();
  const chat = await fakeChat(chatHandlers);
  const tts = await fakeTts(opts.tts);
  const store = new MemoryUsageStore();
  const logs: Array<Record<string, unknown>> = [];
  const config = loadConfig(
    testEnv({
      ...ttsTestEnv,
      SARVAM_API_KEY: KEY,
      SARVAM_STT_URL: stt.url,
      EXPLAIN_MODEL: 'explain-test',
      EXPLAIN_CHAT_URL: chat.url,
      TTS_STREAM_URL: tts.url,
      AUTH_DISABLED: '1',
      PORT: '0',
      ...opts.env,
    }),
  );
  const relay = await startRelay({
    config,
    store,
    log: (event, fields) => logs.push({ event, ...fields }),
    explain: { timers: fastTimers, ...opts.explain },
  });
  return {
    relay,
    stt,
    chat,
    tts,
    store,
    logs,
    async close() {
      await relay.close();
      stt.close();
      chat.close();
      tts.close();
    },
  };
}

async function start(r: Rig, query = 'lang=hi-IN', user = 'learner'): Promise<Client> {
  const c = await connectExplain(r.relay.port, query);
  c.send({ type: 'auth', devUser: user });
  await c.waitFor((m) => m['type'] === 'ready' || m['type'] === 'error');
  return c;
}

async function until(cond: () => boolean | Promise<boolean>, what = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`${what} not reached`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const types = (events: Event[]): string[] =>
  events.map((e) => (e.bin !== undefined ? `bin${e.bin}` : e['type'] === 'step' || e['type'] === 'audio_start' || e['type'] === 'audio_end' ? `${e['type']}${e['id']}` : String(e['type'])));

/** No log line holds the key, any transcript, question or answer text. */
function assertCleanLogs(logs: Array<Record<string, unknown>>): void {
  const all = JSON.stringify(logs);
  for (const secret of [KEY, SAY1, SAY2, CONTEXT_TEXT, QUESTION, 'Paani', 'heard words']) {
    assert.ok(!all.includes(secret), `a log line contains ${secret}`);
  }
}

test('explain: ready, heard, context, begin → steps spoken in order, turn_end done; metering and logs', async () => {
  const r = await rig([answer([LINE1, LINE2], [5000, 400])]);
  const c = await start(r);
  const ready = c.events.find((e) => e['type'] === 'ready') as Event;
  assert.deepEqual(ready, { type: 'ready', userId: 'dev:learner', remainingSeconds: 600, voice: true, maxMinutes: 10 });

  // microphone audio goes to speech-to-text; what it hears comes back as `heard`
  c.ws.send(Buffer.alloc(3200), { binary: true });
  c.ws.send(Buffer.alloc(3200), { binary: true });
  await until(() => r.stt.frames.length === 2, 'frames forwarded');
  r.stt.sockets[0]?.send(JSON.stringify({ event: 'transcript.partial', utterance_idx: 0, text: 'heard words so', language: 'en-IN' }));
  r.stt.sockets[0]?.send(JSON.stringify({ event: 'transcript.final', utterance_idx: 0, text: 'heard words so far', language: 'en-IN' }));
  await c.waitFor((m) => m['type'] === 'heard' && m['final'] === true);
  assert.deepEqual(c.events.filter((e) => e['type'] === 'heard'), [
    { type: 'heard', text: 'heard words so', final: false },
    { type: 'heard', text: 'heard words so far', final: true },
  ]);

  c.send({ type: 'context', videoSec: 75, sentences: [{ sec: 70, text: CONTEXT_TEXT }] });
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end');

  const flow = types(c.events.filter((e) => e['type'] !== 'heard' && e['type'] !== 'ready'));
  assert.equal(flow[0], 'turn_start');
  assert.equal(flow[flow.length - 1], 'turn_end');
  for (const id of [1, 2]) {
    const s = flow.indexOf(`step${id}`);
    const a = flow.indexOf(`audio_start${id}`);
    const e = flow.indexOf(`audio_end${id}`);
    const bins = flow.map((t, i) => (t === `bin${id}` ? i : -1)).filter((i) => i >= 0);
    assert.ok(s >= 0 && s < a && a < e, `order for ${id}: ${flow.join(' ')}`);
    assert.ok(bins.length > 0 && bins.every((i) => i > a && i < e), `frames of ${id} inside its start and end`);
  }
  assert.ok(flow.indexOf('step1') < flow.indexOf('step2'));
  const step1 = c.events.find((e) => e['type'] === 'step' && e['id'] === 1) as Event;
  assert.deepEqual(step1, {
    type: 'step',
    turn: 1,
    id: 1,
    say: SAY1,
    draws: [{ t: 'text', id: 'sea', color: 'white', sw: 3, x: 40, y: 480, text: 'Sea', size: 20 }],
    estMs: Math.round((SAY1.length / 14) * 1000),
  });
  assert.deepEqual(c.events.find((e) => e['type'] === 'turn_end'), { type: 'turn_end', turn: 1, reason: 'done' });
  assert.deepEqual(c.events.find((e) => e['type'] === 'audio_start'), { type: 'audio_start', id: 1, sampleRate: 24000 });

  // the chat request: the model from the environment, the transcript, never the link or title
  const body = r.chat.bodies[0] as { model: string; messages: ChatMessage[]; stream: boolean };
  assert.equal(body.model, 'explain-test');
  assert.equal(body.stream, true);
  assert.equal(r.chat.headers[0]?.['api-subscription-key'], KEY);
  assert.match(body.messages[0]?.content ?? '', /Speak in Hindi/);
  assert.match(body.messages[1]?.content ?? '', /\[1:10\] The water cycle starts at the sea\.\n?/);
  assert.match(body.messages[body.messages.length - 1]?.content ?? '', /paused the video at 1:15/);
  // speech: one request per step, in the call's language and persona
  assert.deepEqual(r.tts.bodies.map((b) => [b['text'], b['language_code'], b['speaker'], b['model']]), [
    [SAY1, 'hi-IN', 'speaker-test', 'tts-test'],
    [SAY2, 'hi-IN', 'speaker-test', 'tts-test'],
  ]);

  // a follow-up question goes with the earlier turn in the conversation
  c.send({ type: 'ask', text: QUESTION });
  await c.waitFor((m) => m['type'] === 'turn_end' && m['turn'] === 2);
  const second = r.chat.bodies[1] as { messages: ChatMessage[] };
  assert.equal(second.messages[second.messages.length - 1]?.content, QUESTION);
  assert.ok(second.messages.some((m) => m.role === 'assistant' && m.content.includes(SAY1)));

  c.ws.close();
  await until(() => r.logs.some((l) => l['event'] === 'explain_end'), 'explain_end');
  const used = await r.store.getUser('dev:learner');
  const est1 = Math.ceil(inputChars(body.messages) / 3);
  const est2 = Math.ceil(inputChars(second.messages) / 3);
  // input: the estimate at send, topped up to the reported 5,000 tokens (each turn)
  assert.ok(est1 < 5000 && est2 < 5000);
  assert.equal(used.llmInTokens, 10_000);
  assert.equal(used.llmOutTokens, 800);
  assert.equal(used.ttsChars, 2 * (SAY1.length + SAY2.length));
  assert.ok(Math.abs(used.sttSeconds - 0.2) < 1e-9);
  const end = r.logs.find((l) => l['event'] === 'explain_end') as Record<string, unknown>;
  assert.equal(end['turns'], 2);
  assert.equal(end['steps'], 4);
  assert.equal(end['llmInTokens'], 10_000);
  assert.ok(typeof end['firstStepP50Ms'] === 'number' && typeof end['firstStepP95Ms'] === 'number');
  assertCleanLogs(r.logs);
  await until(() => r.relay.limits.activeCount === 0, 'slot released');
  await r.close();
});

test('explain: token metering by hand (estimate at send, top-up only upward) and the rupee figure', async () => {
  // voice off (gu-IN is not in TTS_LANGS), so only the chat is paid for
  const chat: NonNullable<ExplainDeps['chat']> = async (_m, o) => {
    o.onAttempt?.(300); // 100 tokens estimated when sent
    o.onContent('{"say":"ab"}\n'); // 13 characters: 5 tokens
    o.onUsage?.({ promptTokens: 150, completionTokens: 4 }); // in +50; out stays 5 (never subtracted)
    return { usage: { promptTokens: 150, completionTokens: 4 } };
  };
  const r = await rig([], { explain: { chat } });
  const c = await start(r, 'lang=gu-IN', 'hand');
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end');
  c.ws.close();
  await until(() => r.logs.some((l) => l['event'] === 'explain_end'), 'explain_end');
  const used = await r.store.getUser('dev:hand');
  assert.equal(used.llmInTokens, 150);
  assert.equal(used.llmOutTokens, 5);
  // 150 × ₹10 / 1M + 5 × ₹25 / 1M = ₹0.0015 + ₹0.000125 = ₹0.001625
  assert.ok(Math.abs(used.inr - 0.001625) < 1e-12, String(used.inr));
  await r.close();
});

test('explain: a usage chunk below the estimate subtracts nothing', async () => {
  const r = await rig([answer(['{"say":"hello there"}'], [1, 1])]);
  const c = await start(r, 'lang=gu-IN', 'low');
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end');
  c.ws.close();
  await until(() => r.logs.some((l) => l['event'] === 'explain_end'), 'explain_end');
  const used = await r.store.getUser('dev:low');
  const est = Math.ceil(inputChars((r.chat.bodies[0] as { messages: ChatMessage[] }).messages) / 3);
  assert.equal(used.llmInTokens, est);
  assert.equal(used.llmOutTokens, Math.ceil('{"say":"hello there"}\n'.length / 3));
  await r.close();
});

test('explain: voice off: ready.voice false, steps carry estMs, no audio message or frame, no speech request', async () => {
  const r = await rig([answer([LINE1, LINE2])]);
  const c = await start(r, 'lang=gu-IN');
  assert.equal(c.events[0]?.['voice'], false);
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end');
  assert.deepEqual(types(c.events), ['ready', 'turn_start', 'step1', 'step2', 'turn_end']);
  assert.equal(c.events[2]?.['estMs'], Math.round((SAY1.length / 14) * 1000));
  assert.equal(r.tts.bodies.length, 0);
  await r.close();
});

test('explain: stop aborts the chat and every speech request at once; no later frame or step of that turn', async () => {
  let chatClosed = false;
  const held: http.ServerResponse[] = [];
  const chatHandler: Handler = (req, res) => {
    res.writeHead(200);
    res.write(delta(`${LINE1}\n`));
    req.socket.on('close', () => (chatClosed = true));
    held.push(res);
  };
  const tts: TtsHandler = (res) => {
    res.writeHead(200);
    res.write(Buffer.alloc(2400, 1));
    held.push(res);
  };
  const r = await rig([chatHandler], { tts });
  const c = await start(r);
  c.send({ type: 'begin' });
  await c.waitFor((m) => m.bin === 1);
  c.send({ type: 'stop' });
  await c.waitFor((m) => m['type'] === 'turn_end');
  const at = c.events.length;
  assert.deepEqual(c.events[at - 1], { type: 'turn_end', turn: 1, reason: 'interrupted' });
  await until(() => chatClosed && r.tts.closed === 1, 'upstream requests aborted');
  // anything the upstream servers still try to send goes nowhere
  for (const h of held) {
    try {
      h.write(delta(`${LINE2}\n`));
    } catch {
      /* already closed */
    }
  }
  await sleep(100);
  assert.deepEqual(c.events.slice(at), []);
  // the speech characters sent stay metered
  c.ws.close();
  await until(() => r.logs.some((l) => l['event'] === 'explain_end'), 'explain_end');
  assert.equal((await r.store.getUser('dev:learner')).ttsChars, SAY1.length);
  assertCleanLogs(r.logs);
  await r.close();
});

test('explain: a new ask while an answer runs interrupts it first, then answers', async () => {
  const held: http.ServerResponse[] = [];
  const hold: Handler = (_req, res) => {
    res.writeHead(200);
    res.write(delta('{"say":"first'));
    held.push(res);
  };
  const r = await rig([hold, answer([LINE2])]);
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_start');
  await until(() => r.chat.bodies.length === 1, 'first request');
  c.send({ type: 'ask', text: QUESTION });
  await c.waitFor((m) => m['type'] === 'turn_end' && m['turn'] === 2);
  assert.deepEqual(types(c.events), ['ready', 'turn_start', 'turn_end', 'turn_start', 'step1', 'turn_end']);
  assert.equal(c.events[2]?.['reason'], 'interrupted');
  assert.equal(c.events[4]?.['turn'], 2);
  held.forEach((h) => h.destroy());
  await r.close();
});

test('explain: refusal at the user allowance, the daily and the total budget before a turn', async () => {
  const cases: Array<[string, (s: MemoryUsageStore, user: string) => Promise<void>]> = [
    ['quota', (s, user) => s.add(user, isoDay(new Date()), { ...zero, sttSeconds: 600 })],
    ['budget_daily', (s) => s.add('dev:someone', isoDay(new Date()), { ...zero, inr: 200 })],
    ['budget_total', (s) => s.add('dev:someone', '2000-01-01', { ...zero, inr: 800 })],
  ];
  for (const [code, spend] of cases) {
    const r = await rig([answer([LINE1])]);
    const c = await start(r, 'lang=gu-IN', 'spender');
    await spend(r.store, 'dev:spender');
    c.send({ type: 'begin' });
    const err = await c.waitFor((m) => m['type'] === 'error');
    assert.equal(err['code'], code);
    // the call's last usage follows the error, as on /live
    assert.deepEqual(types(c.events).filter((t) => t !== 'usage'), ['ready', 'turn_end', 'error']);
    assert.deepEqual(c.events[1], { type: 'turn_end', turn: 1, reason: 'limit' });
    assert.equal(r.chat.bodies.length, 0, 'no chat request after a refusal');
    await until(() => r.relay.limits.activeCount === 0, 'slot released');
    await r.close();
  }
});

const zero = { sttSeconds: 0, translateChars: 0, ttsChars: 0, llmInTokens: 0, llmOutTokens: 0, inr: 0 };

test('explain: the call ends with limit at EXPLAIN_MAX_TURNS', async () => {
  const r = await rig([answer([LINE1])], { env: { EXPLAIN_MAX_TURNS: '2' } });
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end' && m['turn'] === 1);
  c.send({ type: 'ask', text: QUESTION });
  await c.waitFor((m) => m['type'] === 'turn_end' && m['turn'] === 2);
  c.send({ type: 'ask', text: 'and then?' });
  assert.equal((await c.waitFor((m) => m['type'] === 'error'))['code'], 'limit');
  assert.equal(r.chat.bodies.length, 2);
  await r.close();
});

test('explain: the call ends with limit at EXPLAIN_MAX_MINUTES, cutting a running answer', async () => {
  let clock = Date.parse('2026-12-26T10:00:00Z');
  let chatClosed = false;
  const hold: Handler = (req, res) => {
    res.writeHead(200);
    res.write(delta(`${LINE1}\n`));
    req.socket.on('close', () => (chatClosed = true));
  };
  const r = await rig([hold], {
    env: { EXPLAIN_MAX_MINUTES: '1' },
    explain: { now: () => new Date(clock), timers: { ...fastTimers, limitCheckIntervalMs: 20 } },
  });
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'step');
  clock += 60_000;
  const err = await c.waitFor((m) => m['type'] === 'error');
  assert.equal(err['code'], 'limit');
  assert.deepEqual(types(c.events).filter((t) => t !== 'usage'), ['ready', 'turn_start', 'step1', 'turn_end', 'error']);
  assert.equal(c.events[3]?.['reason'], 'limit');
  await until(() => chatClosed, 'chat request aborted');
  await r.close();
});

test('explain: feature off with an empty EXPLAIN_MODEL; bad_lang; bad_speaker', async () => {
  const off = await rig([], { env: { EXPLAIN_MODEL: '' } });
  const c0 = await connectExplain(off.relay.port, 'lang=hi-IN');
  assert.equal((await c0.waitFor((m) => m['type'] === 'error'))['code'], 'explain_unavailable');
  await off.close();

  const r = await rig([]);
  for (const [query, code] of [
    ['lang=xx-IN', 'bad_lang'],
    ['', 'bad_lang'],
    ['lang=ur-IN', 'bad_lang'], // a known code, but neither in TTS_LANGS nor the translate list
    ['lang=hi-IN&speaker=nobody', 'bad_speaker'],
  ] as const) {
    const c = await connectExplain(r.relay.port, query);
    assert.equal((await c.waitFor((m) => m['type'] === 'error'))['code'], code, query);
  }
  const ok = await start(r, 'lang=hi-IN&speaker=speaker-test');
  assert.equal(ok.events[0]?.['type'], 'ready');
  assert.equal(r.relay.limits.activeCount, 1, 'a call holds one slot');
  ok.ws.close();
  await until(() => r.relay.limits.activeCount === 0, 'slot released');
  await r.close();
});

test('explain: bad and oversize client messages are ignored; binary before auth is bad_auth', async () => {
  const r = await rig([answer([LINE1])]);
  const pre = await connectExplain(r.relay.port, 'lang=gu-IN');
  pre.ws.send(Buffer.alloc(10), { binary: true });
  assert.equal((await pre.waitFor((m) => m['type'] === 'error'))['code'], 'bad_auth');

  const c = await start(r, 'lang=gu-IN');
  c.ws.send('not json');
  c.send({ type: 'ask', text: 'x'.repeat(501) });
  c.send({ type: 'ask', text: 42 });
  c.send({ type: 'url', url: 'https://example.com/watch' });
  c.send({ type: 'begin', pad: 'x'.repeat(5000) });
  c.send({ type: 'context', sentences: 'nope' });
  c.ws.send(Buffer.alloc(16_001), { binary: true });
  await sleep(80);
  assert.deepEqual(types(c.events), ['ready']);
  assert.equal(r.chat.bodies.length, 0);
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end');
  assert.equal(r.stt.frames.length, 0, 'an oversize frame is not forwarded');
  await r.close();
});

test('explain: 20 s without a first byte, or 45 s in total, end the turn with error and the call goes on', async () => {
  const timers = manualTimers();
  const held: http.ServerResponse[] = [];
  const silent: Handler = (_req, res) => {
    res.writeHead(200);
    res.flushHeaders();
    held.push(res);
  };
  const slow: Handler = (_req, res) => {
    res.writeHead(200);
    res.write(delta(`${LINE1}\n`));
    held.push(res);
  };
  const r = await rig([silent, slow, answer([LINE2])], { explain: { callTimers: timers.api } });
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  await until(() => r.chat.bodies.length === 1, 'first request');
  await sleep(20);
  timers.fire(20_000);
  await c.waitFor((m) => m['type'] === 'turn_end' && m['turn'] === 1);
  assert.equal(c.events.find((e) => e['type'] === 'turn_end')?.['reason'], 'error');
  assert.equal(r.chat.bodies.length, 1, 'no retry after a timeout');

  c.send({ type: 'ask', text: QUESTION });
  await c.waitFor((m) => m['type'] === 'step' && m['turn'] === 2);
  timers.fire(45_000);
  const end2 = await c.waitFor((m) => m['type'] === 'turn_end' && m['turn'] === 2);
  assert.equal(end2['reason'], 'error');

  c.send({ type: 'ask', text: 'again' });
  assert.equal((await c.waitFor((m) => m['type'] === 'turn_end' && m['turn'] === 3))['reason'], 'done');
  const failed = r.logs.filter((l) => l['event'] === 'chat_failed');
  assert.deepEqual(failed.map((l) => l['code']), ['timeout', 'timeout']);
  held.forEach((h) => h.destroy());
  assertCleanLogs(r.logs);
  await r.close();
});

test('explain: the 12th step aborts the chat request (nothing more is paid for); the turn still ends done', async () => {
  let chatClosed = false;
  const chatty: Handler = (req, res) => {
    res.writeHead(200);
    res.write(Array.from({ length: 14 }, (_, i) => delta(`{"say":"line ${i}"}\n`)).join(''));
    req.socket.on('close', () => (chatClosed = true));
  };
  const r = await rig([chatty]);
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  const end = await c.waitFor((m) => m['type'] === 'turn_end');
  assert.equal(end['reason'], 'done');
  assert.equal(c.events.filter((e) => e['type'] === 'step').length, 12);
  await until(() => chatClosed, 'chat request aborted');
  assert.equal(r.logs.filter((l) => l['event'] === 'chat_failed').length, 0);
  await r.close();
});

test('explain: a microphone frame past the user allowance ends the call with quota', async () => {
  const r = await rig([], { env: { USER_FREE_MINUTES: '0.034' } }); // 2.04 s
  const c = await start(r, 'lang=gu-IN');
  c.ws.send(Buffer.alloc(16_000), { binary: true });
  await until(() => r.stt.frames.length === 1, 'first frame forwarded');
  for (let i = 0; i < 5; i++) c.ws.send(Buffer.alloc(16_000), { binary: true });
  assert.equal((await c.waitFor((m) => m['type'] === 'error'))['code'], 'quota');
  await sleep(50);
  assert.ok(r.stt.frames.reduce((a, b) => a + b, 0) <= 64_000, 'never more than the allowance forwarded');
  await r.close();
});

test('explain: an answer cut at max_tokens (finish_reason length) does not speak its unfinished last line', async () => {
  const chat: NonNullable<ExplainDeps['chat']> = async (_m, o) => {
    o.onAttempt?.(30);
    o.onContent('{"say":"Pehla kadam."}\n{"say":"Doosra kadam.","draw":[{"t":"text","x":4');
    o.onContent('0,"y":');
    return { usage: null, finishReason: 'length' };
  };
  const r = await rig([], { explain: { chat } });
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end');
  // the cut line gives its complete say without the drawing; its raw text is never a step
  assert.deepEqual(
    c.events.filter((e) => e['type'] === 'step').map((e) => [e['say'], e['draws']]),
    [['Pehla kadam.', []], ['Doosra kadam.', []]],
  );
  assert.equal(c.events.find((e) => e['type'] === 'turn_end')?.['reason'], 'done');

  const plainCut: NonNullable<ExplainDeps['chat']> = async (_m, o) => {
    o.onContent('{"say":"Pehla kadam."}\nAur phir paani');
    return { usage: null, finishReason: 'length' };
  };
  const r2 = await rig([], { explain: { chat: plainCut } });
  const c2 = await start(r2, 'lang=gu-IN');
  c2.send({ type: 'begin' });
  await c2.waitFor((m) => m['type'] === 'turn_end');
  assert.deepEqual(c2.events.filter((e) => e['type'] === 'step').map((e) => e['say']), ['Pehla kadam.']);
  await r.close();
  await r2.close();
});

test('explain: once speech-to-text may not be opened again, mic_unavailable is sent once and the call goes on', async () => {
  const r = await rig([answer([LINE1])]);
  const c = await start(r, 'lang=gu-IN');
  // the speech service closes every socket: the relay opens at most five
  for (let n = 1; n <= 5; n++) {
    c.ws.send(Buffer.alloc(320), { binary: true });
    await until(() => r.stt.sockets.length === n, `socket ${n}`);
    await until(() => r.stt.frames.length === n, `frame ${n} forwarded`);
    r.stt.sockets[n - 1]?.close();
    await sleep(30);
  }
  assert.ok(!c.events.some((e) => e['type'] === 'error'));
  c.ws.send(Buffer.alloc(320), { binary: true });
  c.ws.send(Buffer.alloc(320), { binary: true });
  const err = await c.waitFor((m) => m['type'] === 'error');
  assert.equal(err['code'], 'mic_unavailable');
  await sleep(50);
  assert.equal(c.events.filter((e) => e['type'] === 'error').length, 1, 'sent once');
  assert.equal(r.stt.sockets.length, 5, 'no sixth socket');
  // the call is still open: a typed question is answered
  c.send({ type: 'ask', text: QUESTION });
  assert.equal((await c.waitFor((m) => m['type'] === 'turn_end'))['reason'], 'done');
  assert.ok(r.logs.some((l) => l['event'] === 'stt_unavailable'));
  assertCleanLogs(r.logs);
  await r.close();
});

test('explain: an error object inside a 200 chat stream ends the turn with error, not done', async () => {
  const failing: Handler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`${delta(`${LINE1}\n`)}data: ${JSON.stringify({ error: { message: 'overloaded', code: 500 } })}\n\ndata: [DONE]\n\n`);
  };
  const r = await rig([failing]);
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  const end = await c.waitFor((m) => m['type'] === 'turn_end');
  assert.equal(end['reason'], 'error');
  assert.deepEqual(r.logs.filter((l) => l['event'] === 'chat_failed').map((l) => l['code']), ['upstream']);
  assert.ok(!JSON.stringify(r.logs).includes('overloaded'), 'the upstream message is not logged');
  await r.close();
});

test('explain: a turn that ends done with zero steps is reported as error', async () => {
  const r = await rig([answer(['```json', '```', '{"say":""}'])]);
  const c = await start(r, 'lang=gu-IN');
  c.send({ type: 'begin' });
  const end = await c.waitFor((m) => m['type'] === 'turn_end');
  assert.equal(end['reason'], 'error');
  assert.equal(c.events.filter((e) => e['type'] === 'step').length, 0);
  // the call goes on
  assert.ok(!c.events.some((e) => e['type'] === 'error'));
  await r.close();
});

test('explain: a failed speech request sends audio_end with an error and the answer goes on', async () => {
  const tts: TtsHandler = (res, _body, n) => {
    if (n <= 2) {
      res.writeHead(500); // the stream and its whole-clip fallback both fail
      res.end();
      return;
    }
    res.writeHead(200);
    res.end(Buffer.alloc(2400));
  };
  const r = await rig([answer([LINE1, LINE2])], { tts, env: { TTS_URL: 'http://127.0.0.1:9/never' } });
  const c = await start(r);
  c.send({ type: 'begin' });
  await c.waitFor((m) => m['type'] === 'turn_end');
  const ends = c.events.filter((e) => e['type'] === 'audio_end');
  assert.equal(ends.length, 2);
  assert.ok(ends.some((e) => e['error'] === 'tts_failed'));
  assert.equal(c.events.find((e) => e['type'] === 'turn_end')?.['reason'], 'done');
  await r.close();
});
