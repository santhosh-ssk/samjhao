import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.js';
import { startRelay } from '../src/index.js';
import { learnCharsPerSec, parseClientStats, speechPace } from '../src/session.js';
import { MemoryUsageStore } from '../src/usage.js';
import { testEnv, ttsTestEnv } from './env.js';

const KEY = 'test-key-not-real';
type Msg = Record<string, unknown>;

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Everything a test opened; closed after the file even when a test failed, so a failure cannot hang the run. */
const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const c of cleanups.splice(0)) {
    try {
      await c();
    } catch {
      // already closed
    }
  }
});

async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await pause(20);
  }
  assert.fail(`${what} not reached`);
}

interface Utterance {
  lang?: string;
  partials?: string[];
  final: string;
}

/** Speech-to-text fake: the first audio frame is answered with every utterance's partials and final. */
async function fakeStt(utterances: Utterance[]): Promise<{ url: string; close(): void }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => {
    let sent = false;
    ws.on('message', (_d, isBinary) => {
      if (!isBinary || sent) return;
      sent = true;
      utterances.forEach((u, i) => {
        const language = u.lang ?? 'en-IN';
        for (const text of u.partials ?? [u.final.split(' ')[0]!]) {
          ws.send(JSON.stringify({ event: 'transcript.partial', utterance_idx: i, text, language }));
        }
        ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: i, text: u.final, language }));
      });
    });
  });
  const close = (): void => wss.close();
  cleanups.push(close);
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/stt`, close };
}

interface Speech {
  url: string;
  bodies: Array<Record<string, unknown>>;
}

/** Stream endpoint fake: answers each text with `bytesFor(text)` bytes of PCM, after `hold(text)` resolves. */
async function fakeSpeech(bytesFor: (text: string) => number, hold?: (text: string) => Promise<void>): Promise<Speech> {
  const fake: Speech = { url: '', bodies: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      fake.bodies.push(body);
      const text = String(body['text']);
      void (hold ? hold(text) : Promise.resolve()).then(() => {
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.end(Buffer.alloc(bytesFor(text), 1));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stream`;
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return fake;
}

/** Translate fake: `HI(<input>)`. */
async function fakeTranslate(): Promise<string> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as { input: string };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ translated_text: `HI(${body.input})` }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/translate`;
}

interface Run {
  ws: WebSocket;
  /** Text messages, and `{type:'_frame', id}` for binary frames, in arrival order. */
  events: Msg[];
  logs: Array<Record<string, unknown>>;
  waitFor(p: (m: Msg) => boolean, what?: string): Promise<Msg>;
  stop(): Promise<void>;
}

async function run(opts: {
  utterances: Utterance[];
  speech?: Speech;
  query: string;
  env?: Record<string, string>;
}): Promise<Run> {
  const stt = await fakeStt(opts.utterances);
  const config = loadConfig(
    testEnv({
      ...ttsTestEnv,
      SARVAM_API_KEY: KEY,
      SARVAM_STT_URL: stt.url,
      SARVAM_TRANSLATE_URL: await fakeTranslate(),
      TTS_URL: 'http://127.0.0.1:1/rest',
      TTS_STREAM_URL: opts.speech?.url ?? 'http://127.0.0.1:1/stream',
      AUTH_DISABLED: '1',
      PORT: '0',
      ...(opts.env ?? {}),
    }),
  );
  const logs: Array<Record<string, unknown>> = [];
  const relay = await startRelay({
    config,
    store: new MemoryUsageStore(),
    timers: { authTimeoutMs: 500, meterIntervalMs: 60_000, limitCheckIntervalMs: 20, carryFlushMs: 60_000 },
    log: (event, f) => logs.push({ event, ...f }),
  });
  cleanups.push(() => relay.close());
  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/live?${opts.query}`);
  const events: Msg[] = [];
  ws.on('message', (d: Buffer, isBinary) => {
    events.push(isBinary ? { type: '_frame', id: d.readUInt32BE(0) } : (JSON.parse(d.toString()) as Msg));
  });
  const waitFor = async (p: (m: Msg) => boolean, what = 'message'): Promise<Msg> => {
    let hit: Msg | undefined;
    await until(() => (hit = events.find(p)) !== undefined, what);
    return hit!;
  };
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'auth', devUser: 'fit' }));
  await waitFor((m) => m['type'] === 'ready', 'ready');
  ws.send(Buffer.alloc(3200), { binary: true });
  return {
    ws,
    events,
    logs,
    waitFor,
    async stop() {
      if (ws.readyState === WebSocket.OPEN) ws.close();
      await until(() => relay.limits.activeCount === 0, 'session closed');
      await relay.close();
    },
  };
}

const sentence = (i: number): string => `Sentence number ${i} is here.`;
const sessionEnd = (r: Run): Record<string, unknown> => r.logs.find((l) => l['event'] === 'session_end')!;

test('finals carry part: clause at a clause mark, sentence at a full stop', async () => {
  const r = await run({
    utterances: [
      {
        partials: ['We looked at the data from every region of the country, and then we'],
        final: 'We looked at the data from every region of the country, and then we compared it with last year.',
      },
    ],
    query: 'target=en-IN&source=en-IN',
  });
  const f1 = await r.waitFor((m) => m['type'] === 'final' && m['id'] === 1, 'final 1');
  const f0 = r.events.find((m) => m['type'] === 'final' && m['id'] === 0)!;
  assert.equal(f0['part'], 'clause');
  assert.deepEqual(f0['source'], { text: 'We looked at the data from every region of the country,', lang: 'en-IN' });
  assert.equal(f1['part'], 'sentence');
  assert.deepEqual(f1['source'], { text: 'and then we compared it with last year.', lang: 'en-IN' });
  await r.stop();
});

test('SEGMENT_CLAUSE_MIN_CHARS=0: the same speech is one sentence', async () => {
  const r = await run({
    utterances: [
      {
        partials: ['We looked at the data from every region of the country, and then we'],
        final: 'We looked at the data from every region of the country, and then we compared it with last year.',
      },
    ],
    query: 'target=en-IN&source=en-IN',
    env: { SEGMENT_CLAUSE_MIN_CHARS: '0' },
  });
  const f0 = await r.waitFor((m) => m['type'] === 'final', 'final');
  assert.equal(f0['part'], 'sentence');
  await pause(100);
  assert.equal(r.events.filter((m) => m['type'] === 'final').length, 1);
  await r.stop();
});

test('pace fit: estimate over the speaker time, within TTS_PACE and TTS_PACE_MAX, backlog on top', () => {
  const at = (o: Partial<Parameters<typeof speechPace>[0]>): number =>
    speechPace({ base: 1, max: 1.5, chars: 215, sourceMs: 9_000, charsPerSec: 14, waiting: 0, ...o });
  assert.equal(at({}), 1.5, '15.4 s of voice for 9 s of speech, capped');
  assert.equal(at({ max: 2 }), 1.71, 'the uncapped fit');
  assert.equal(at({ chars: 26, sourceMs: 3_000 }), 1, 'short text: the base pace');
  assert.equal(at({ chars: 26, sourceMs: 3_000, base: 0.9 }), 0.9);
  assert.equal(at({ chars: 42, sourceMs: 0 }), 1.5, 'speaker time is at least 1.5 s');
  assert.equal(at({ chars: 31, sourceMs: 0 }), 1.48);
  // backlog factor on top of the fit, still capped
  assert.equal(at({ sourceMs: 20_000, waiting: 1 }), 1.1);
  assert.equal(at({ sourceMs: 20_000, waiting: 2 }), 1.2);
  assert.equal(at({ chars: 196, sourceMs: 10_000 }), 1.4);
  assert.equal(at({ chars: 196, sourceMs: 10_000, waiting: 1 }), 1.5);
});

test('chars per second: moving average from the audio length times the pace, kept within 5-40', () => {
  const rate = 24_000;
  const bytes = (seconds: number): number => seconds * rate * 2;
  assert.equal(learnCharsPerSec(14, 140, bytes(10), rate, 1), 14);
  assert.ok(Math.abs(learnCharsPerSec(20, 26, bytes(2.6), rate, 1) - 17) < 1e-9);
  // 10 s made at pace 1.5 would last 15 s at pace 1.0
  assert.ok(Math.abs(learnCharsPerSec(14, 210, bytes(10), rate, 1.5) - 14) < 1e-9);
  assert.equal(learnCharsPerSec(14, 26, 10, rate, 1), 40);
  assert.equal(learnCharsPerSec(14, 2_000, bytes(1), rate, 1), 40);
  assert.equal(learnCharsPerSec(6, 1, bytes(10), rate, 1), 5);
  assert.equal(learnCharsPerSec(14, 26, 0, rate, 1), 14, 'no audio: unchanged');
  assert.equal(learnCharsPerSec(14, 26, 1, rate, 1), 14, 'one byte is no sample');
});

test('streamed speech: pace learned from the audio, timing.pace and timing.audioMs', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const speech = await fakeSpeech(
    (text) => (text.includes('number 0') ? 124_800 : 4_800), // 2.6 s, then 0.1 s at 24 kHz
    (text) => (text.includes('number 1') ? gate : Promise.resolve()),
  );
  const r = await run({
    utterances: [0, 1, 2].map((i) => ({ final: sentence(i) })),
    speech,
    query: 'target=en-IN&source=en-IN&voice=1',
    env: { TTS_CHARS_PER_SEC: '20' },
  });
  const t0 = await r.waitFor((m) => m['type'] === 'timing' && m['id'] === 0, 'timing 0');
  assert.equal(t0['pace'], 1, '26 chars at 20/s is 1.3 s, under the 1.5 s floor: the base pace');
  assert.equal(t0['audioMs'], 2_600);
  // 26 chars in 2.6 s at pace 1 is 10/s: 0.7 * 20 + 0.3 * 10 = 17/s, so the next request is 26 / 17 / 1.5 s
  await r.waitFor((m) => m['type'] === 'timing' && m['id'] === 2, 'timing 2');
  const body2 = speech.bodies.find((b) => String(b['text']).includes('number 2'))!;
  assert.equal(body2['pace'], 1.02);
  release();
  const t1 = await r.waitFor((m) => m['type'] === 'timing' && m['id'] === 1, 'timing 1');
  assert.equal(t1['audioMs'], 100);
  assert.equal(typeof t1['pace'], 'number');
  await r.stop();
  const end = sessionEnd(r);
  assert.equal(end['clientReceived'], undefined, 'no client_stats, no client fields');
});

test('whole-clip mode: timing has the pace but no audioMs', async () => {
  const restServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ request_id: 'r', audios: [Buffer.alloc(10).toString('base64')] }));
    });
  });
  await new Promise<void>((r) => restServer.listen(0, '127.0.0.1', r));
  cleanups.push(() => restServer.close());
  const r = await run({
    utterances: [{ final: sentence(0) }],
    query: 'target=en-IN&source=en-IN&voice=1',
    env: { TTS_STREAMING: '0', TTS_URL: `http://127.0.0.1:${(restServer.address() as AddressInfo).port}/rest` },
  });
  const t0 = await r.waitFor((m) => m['type'] === 'timing' && m['id'] === 0, 'timing 0');
  assert.equal(t0['pace'], 1.24, '26 chars at 14/s over 1.5 s');
  assert.equal(t0['audioMs'], undefined);
  await r.stop();
});

test('a piece that is not voiced gets audio_end with error none, and the next one is voiced', async () => {
  const speech = await fakeSpeech(() => 100);
  const r = await run({
    utterances: [
      { lang: 'hi-IN', final: 'यह एक वाक्य है जो पहले से हिंदी में है।' },
      { lang: 'en-IN', final: sentence(1) },
    ],
    speech,
    query: 'target=hi-IN&source=auto&voice=1',
  });
  await r.waitFor((m) => m['type'] === 'timing' && m['id'] === 1, 'timing 1');
  const types = (id: number): string[] =>
    r.events.filter((m) => m['id'] === id).map((m) => `${String(m['type'])}${m['error'] ? `:${String(m['error'])}` : ''}`);
  assert.deepEqual(types(0), ['final', 'audio_end:none', 'timing']);
  assert.deepEqual(
    types(1).filter((t) => t !== '_frame'),
    ['final', 'audio_start', 'audio_end', 'timing'],
  );
  assert.equal(speech.bodies.length, 1);
  assert.equal(speech.bodies[0]!['text'], `HI(${sentence(1)})`);
  await r.stop();
});

test('client_stats: the last valid one is logged at session end; others are ignored and never close the session', async () => {
  const r = await run({ utterances: [], query: 'target=en-IN&source=en-IN' });
  const stats = (voice: unknown): string => JSON.stringify({ type: 'client_stats', voice });
  r.ws.send(stats({ received: 3, started: 2, finished: 2, dropped: 1, queuedMs: 3_200 }));
  r.ws.send(stats({ received: 'x', started: 2, finished: 2, dropped: 1, queuedMs: 3_200 }));
  r.ws.send(stats({ received: 9, started: 9, finished: 9, dropped: -1, queuedMs: 0 }));
  r.ws.send(stats(null));
  r.ws.send('not json');
  r.ws.send(JSON.stringify({ type: 'something_else' }));
  r.ws.send(`{"type":"client_stats","pad":"${'x'.repeat(3_000)}"}`);
  r.ws.send(Buffer.alloc(3200), { binary: true });
  await pause(100);
  assert.equal(r.ws.readyState, WebSocket.OPEN);
  assert.equal(r.events.some((m) => m['type'] === 'error'), false);
  const before = r.events.length;
  r.ws.send(stats({ received: 5, started: 4, finished: 3, dropped: 1.4, queuedMs: 1_250.6 }));
  await pause(50);
  assert.equal(r.events.length, before, 'nothing is sent back');
  await r.stop();
  const end = sessionEnd(r);
  assert.deepEqual(
    [end['clientReceived'], end['clientStarted'], end['clientFinished'], end['clientDropped'], end['clientQueuedMs']],
    [5, 4, 3, 1, 1_251],
  );
  for (const v of Object.values(end)) assert.ok(typeof v !== 'object');
});

test('parseClientStats: numbers only', () => {
  const ok = { received: 1, started: 1, finished: 0, dropped: 0, queuedMs: 0 };
  assert.deepEqual(parseClientStats({ type: 'client_stats', voice: ok }), ok);
  assert.equal(parseClientStats({ type: 'client_stats', voice: { ...ok, queuedMs: undefined } }), null);
  assert.equal(parseClientStats({ type: 'client_stats', voice: { ...ok, dropped: 2e9 } }), null);
  assert.equal(parseClientStats({ type: 'client_stats', voice: { ...ok, started: Number.NaN } }), null);
  assert.equal(parseClientStats({ type: 'client_stats', voice: [] }), null);
  assert.equal(parseClientStats({ type: 'other', voice: ok }), null);
  assert.equal(parseClientStats('client_stats'), null);
});
