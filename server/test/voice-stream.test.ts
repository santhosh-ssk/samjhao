import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.js';
import { startRelay } from '../src/index.js';
import { WavHeaderStrip, stripWavHeader, synthesizeStream } from '../src/sarvam.js';
import type { TimerApi } from '../src/sarvam.js';
import { paceFor, percentiles } from '../src/session.js';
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

async function until(cond: () => Promise<boolean> | boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await pause(20);
  }
  assert.fail(`${what} not reached`);
}

/** A clock moved by hand: timers fire only from `advance`. */
function manualTimers(): TimerApi & { advance(ms: number): void; pending(): number } {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    set(fn, ms) {
      const id = ++next;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clear(h) {
      timers.delete(h as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at > now || !timers.has(id)) continue;
        timers.delete(id);
        t.fn();
      }
    },
    pending: () => timers.size,
  };
}

/** Speech-to-text fake: the first audio frame is answered with a partial and a final per sentence. */
async function fakeStt(finals: string[]): Promise<{ url: string; queries: URLSearchParams[]; close(): void }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const queries: URLSearchParams[] = [];
  wss.on('connection', (ws, req) => {
    queries.push(new URL(req.url ?? '', 'http://x').searchParams);
    let sent = false;
    ws.on('message', (_d, isBinary) => {
      if (!isBinary || sent) return;
      sent = true;
      finals.forEach((text, i) => {
        ws.send(JSON.stringify({ event: 'transcript.partial', utterance_idx: i, text: text.split(' ')[0], language: 'en-IN' }));
        ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: i, text, language: 'en-IN' }));
      });
    });
  });
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/stt`, queries, close: () => wss.close() };
}

interface Writer {
  write(bytes: Buffer | number[]): void;
  end(): void;
  fail(status: number): void;
  /** Cuts the connection mid-response. */
  destroy(): void;
  /** Resolves when the relay closes the request (aborted or finished). */
  closed: Promise<void>;
}

type Script = (body: Record<string, unknown>, w: Writer) => Promise<void> | void;

interface FakeSpeech {
  streamUrl: string;
  restUrl: string;
  streamBodies: Array<Record<string, unknown>>;
  restBodies: Array<Record<string, unknown>>;
  aborted: number;
  close(): void;
}

/** One server for both endpoints: `/stream` runs the script (chunked PCM), `/rest` answers with `restAudio`. */
async function fakeSpeech(script: Script, restAudio: Buffer | null = null): Promise<FakeSpeech> {
  const fake: FakeSpeech = { streamUrl: '', restUrl: '', streamBodies: [], restBodies: [], aborted: 0, close: () => {} };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (req.url === '/rest') {
        fake.restBodies.push(body);
        if (restAudio === null) {
          res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":{"message":"no"}}');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ request_id: 'r', audios: [restAudio.toString('base64')] }));
        }
        return;
      }
      fake.streamBodies.push(body);
      let started = false;
      let finished = false;
      const closed = new Promise<void>((r) =>
        res.on('close', () => {
          if (!finished) fake.aborted++;
          r();
        }),
      );
      const head = (): void => {
        if (started) return;
        started = true;
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.flushHeaders();
      };
      const w: Writer = {
        write(bytes) {
          head();
          res.write(Buffer.from(bytes));
        },
        end() {
          head();
          finished = true;
          res.end();
        },
        fail(status) {
          finished = true;
          res.writeHead(status, { 'Content-Type': 'application/json' }).end('{"error":{"message":"no","code":"x"}}');
        },
        destroy() {
          finished = true;
          res.destroy();
        },
        closed,
      };
      void Promise.resolve(script(body, w)).catch(() => undefined);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.streamUrl = `${base}/stream`;
  fake.restUrl = `${base}/rest`;
  let closed = false;
  fake.close = () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    server.close();
  };
  cleanups.push(fake.close);
  return fake;
}

interface Frame {
  type: '_frame';
  id: number;
  pcm: Buffer;
}

interface Client {
  ws: WebSocket;
  /** Text messages and binary frames, in arrival order. */
  events: Array<Msg | Frame>;
  msgs(): Msg[];
  frames(id?: number): Frame[];
  waitFor(p: (m: Msg) => boolean, what?: string): Promise<Msg>;
}

function connect(port: number, query: string): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live?${query}`);
  const events: Array<Msg | Frame> = [];
  ws.on('message', (d: Buffer, isBinary) => {
    if (isBinary) events.push({ type: '_frame', id: d.readUInt32BE(0), pcm: d.subarray(4) });
    else events.push(JSON.parse(d.toString()) as Msg);
  });
  const msgs = (): Msg[] => events.filter((e) => e.type !== '_frame') as Msg[];
  return {
    ws,
    events,
    msgs,
    frames: (id) => events.filter((e): e is Frame => e.type === '_frame' && (id === undefined || e.id === id)),
    async waitFor(p, what = 'message') {
      let hit: Msg | undefined;
      await until(() => (hit = msgs().find(p)) !== undefined, what);
      return hit!;
    },
  };
}

const sentence = (i: number): string => `Sentence number ${i} is here.`;
const LEN = sentence(0).length;
const fastTimers = { authTimeoutMs: 500, meterIntervalMs: 60_000, limitCheckIntervalMs: 20, carryFlushMs: 60_000 };

interface Run {
  c: Client;
  store: MemoryUsageStore;
  logs: Array<Record<string, unknown>>;
  sttQueries: URLSearchParams[];
  stop(): Promise<void>;
}

async function run(opts: {
  finals: string[];
  speech: FakeSpeech;
  query?: string;
  env?: Record<string, string>;
  ttsTimers?: TimerApi;
  timers?: Record<string, number>;
}): Promise<Run> {
  const stt = await fakeStt(opts.finals);
  const config = loadConfig(
    testEnv({
      ...ttsTestEnv,
      SARVAM_API_KEY: KEY,
      SARVAM_STT_URL: stt.url,
      SARVAM_TRANSLATE_URL: 'http://127.0.0.1:1/translate',
      TTS_URL: opts.speech.restUrl,
      TTS_STREAM_URL: opts.speech.streamUrl,
      AUTH_DISABLED: '1',
      PORT: '0',
      // short test sentences then never need a faster voice, so only the backlog moves the pace (fit tested apart)
      TTS_CHARS_PER_SEC: '40',
      ...(opts.env ?? {}),
    }),
  );
  const store = new MemoryUsageStore();
  const logs: Array<Record<string, unknown>> = [];
  const relay = await startRelay({
    config,
    store,
    timers: { ...fastTimers, ...(opts.timers ?? {}) },
    ...(opts.ttsTimers ? { ttsTimers: opts.ttsTimers } : {}),
    log: (event, f) => logs.push({ event, ...f }),
  });
  cleanups.push(stt.close, () => relay.close());
  // target en-IN speaks the source text, so no translate service is needed
  const c = connect(relay.port, opts.query ?? 'target=en-IN&source=en-IN&voice=1');
  await new Promise((r) => c.ws.once('open', r));
  c.ws.send(JSON.stringify({ type: 'auth', devUser: 'stream' }));
  await c.waitFor((m) => m['type'] === 'ready', 'ready');
  c.ws.send(Buffer.alloc(3200), { binary: true });
  return {
    c,
    store,
    logs,
    sttQueries: stt.queries,
    async stop() {
      if (c.ws.readyState === WebSocket.OPEN) c.ws.close();
      await until(() => relay.limits.activeCount === 0, 'session closed');
      await relay.close();
      stt.close();
    },
  };
}

const bytes = (n: number, from = 1): number[] => Array.from({ length: n }, (_, i) => (from + i) % 256);
const ttsChars = async (r: Run): Promise<number> => (await r.store.getUser('dev:stream')).ttsChars;

test('streamed speech: chunks are forwarded before the response ends, with the id header and even lengths', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const speech = await fakeSpeech(async (_b, w) => {
    w.write(bytes(100));
    await gate; // the response stays open until the client has seen audio
    w.write(bytes(3, 101));
    await pause(30);
    w.write(bytes(5, 104));
    await pause(30);
    w.write(bytes(1, 109));
    await pause(30);
    w.end();
  });
  const r = await run({ finals: [sentence(0)], speech });
  const ready = r.c.msgs().find((m) => m['type'] === 'ready')!;
  assert.equal(ready['voice'], true);
  assert.equal(ready['voiceStream'], true);
  await until(() => r.c.frames(0).length > 0, 'first frame');
  assert.equal(r.c.msgs().some((m) => m['type'] === 'audio_end'), false, 'audio arrives while the response is open');
  release();
  await r.c.waitFor((m) => m['type'] === 'audio_end' && m['id'] === 0, 'audio_end');

  const frames = r.c.frames(0);
  for (const f of frames) assert.equal(f.pcm.length % 2, 0, 'even PCM length');
  // 109 bytes arrived; the odd last byte is carried over and, with no frame after it, dropped
  assert.deepEqual([...Buffer.concat(frames.map((f) => f.pcm))], bytes(108));
  const seq = r.c.events.map((e) => (e.type === '_frame' ? 'frame' : String(e.type)));
  assert.ok(seq.indexOf('final') < seq.indexOf('audio_start'));
  assert.ok(seq.indexOf('audio_start') < seq.indexOf('frame'));
  assert.ok(seq.lastIndexOf('frame') < seq.indexOf('audio_end'));
  assert.equal(seq.includes('audio'), false, 'no whole-clip message');
  const start = r.c.msgs().find((m) => m['type'] === 'audio_start')!;
  assert.deepEqual(start, { type: 'audio_start', id: 0, sampleRate: 24000 });

  // the request asks for raw PCM at the stream rate
  const body = speech.streamBodies[0]!;
  assert.equal(body['output_audio_codec'], 'linear16');
  assert.equal(body['speech_sample_rate'], 24000);
  assert.equal(body['text'], sentence(0));
  assert.equal(body['model'], 'tts-test');
  assert.equal(body['pace'], 1);

  // timing follows audio_end, with every relay field present and non-negative
  const timing = await r.c.waitFor((m) => m['type'] === 'timing', 'timing');
  assert.ok(seq.indexOf('audio_end') < r.c.events.indexOf(timing));
  for (const k of ['heardMs', 'translateMs', 'ttsFirstMs', 'ttsTotalMs']) {
    assert.equal(typeof timing[k], 'number', k);
    assert.ok((timing[k] as number) >= 0, k);
  }
  assert.ok((timing['ttsTotalMs'] as number) >= (timing['ttsFirstMs'] as number));

  await r.stop();
  assert.equal(await ttsChars(r), LEN);
  const end = r.logs.find((l) => l['event'] === 'session_end')!;
  for (const k of ['heardP50Ms', 'heardP95Ms', 'ttsFirstP50Ms', 'ttsTotalP95Ms']) assert.equal(typeof end[k], 'number', k);
  assert.equal(end['skipped'], 0);
  assert.equal(end['ttsFailed'], 0);
  assert.equal(end['upstream429'], 0);
  const logged = JSON.stringify(r.logs);
  assert.ok(!logged.includes('Sentence') && !logged.includes(KEY), 'logs hold no text or key');
  speech.close();
});

test('streamed speech: odd chunks of 3, 5 and 1 bytes give even frames carrying the odd byte over', async () => {
  const speech = await fakeSpeech(async (_b, w) => {
    for (const [n, from] of [[3, 1], [5, 4], [1, 9], [5, 10]] as const) {
      w.write(bytes(n, from));
      await pause(30);
    }
    w.end();
  });
  const r = await run({ finals: [sentence(0)], speech });
  await r.c.waitFor((m) => m['type'] === 'audio_end', 'audio_end');
  const frames = r.c.frames(0);
  assert.ok(frames.length >= 2);
  for (const f of frames) {
    assert.ok(f.pcm.length >= 2 && f.pcm.length % 2 === 0, `frame of ${f.pcm.length}`);
  }
  assert.deepEqual([...Buffer.concat(frames.map((f) => f.pcm))], bytes(14), 'no byte lost or reordered');
  await r.stop();
  speech.close();
});

test('streamed speech: two overlapping sentences interleave and each gets exactly one audio_end', async () => {
  const live: { run?: Run } = {};
  const framesOf = (id: number): number => live.run?.c.frames(id).length ?? 0;
  const speech = await fakeSpeech(async (body, w) => {
    const mine = String(body['text']).includes('number 0') ? 0 : 1;
    const other = 1 - mine;
    // each write waits until the client has this sentence's previous frame, so no two chunks are read as one
    w.write(Buffer.alloc(100, mine + 1));
    await until(() => framesOf(mine) > 0 && framesOf(other) > 0, `first frames`);
    w.write(Buffer.alloc(100, mine + 1));
    await until(() => framesOf(mine) > 1 && framesOf(other) > 1, `second frames`);
    w.end();
  });
  const r = await run({ finals: [sentence(0), sentence(1)], speech });
  live.run = r;
  await r.c.waitFor((m) => m['type'] === 'timing' && m['id'] === 0, 'timing 0');
  await r.c.waitFor((m) => m['type'] === 'timing' && m['id'] === 1, 'timing 1');
  const ids = r.c.frames().map((f) => f.id);
  assert.deepEqual([...ids].sort(), [0, 0, 1, 1]);
  assert.ok(ids.indexOf(1) < ids.lastIndexOf(0), `frames interleave: ${ids.join(',')}`);
  for (const id of [0, 1]) {
    for (const f of r.c.frames(id)) assert.ok(f.pcm.every((b) => b === id + 1), 'each frame carries its own sentence');
    const ends = r.c.msgs().filter((m) => m['type'] === 'audio_end' && m['id'] === id);
    assert.equal(ends.length, 1);
    assert.equal(ends[0]!['error'], undefined);
    const endAt = r.c.events.indexOf(ends[0]!);
    const lastFrame = r.c.events.lastIndexOf(r.c.frames(id).at(-1)!);
    assert.ok(lastFrame < endAt, 'audio_end after the last frame of its sentence');
  }
  await r.stop();
  assert.equal(await ttsChars(r), 2 * LEN);
  speech.close();
});

test('streamed speech: a stall after bytes ends the sentence with tts_failed once the clock passes 8 s, no retry', async () => {
  const clock = manualTimers();
  const speech = await fakeSpeech(async (_b, w) => {
    w.write(bytes(100));
    await w.closed; // never another byte
  }, Buffer.from(bytes(10)));
  const r = await run({ finals: [sentence(0)], speech, ttsTimers: clock });
  await until(() => r.c.frames(0).length === 1, 'frame');
  clock.advance(7_999);
  await pause(100);
  assert.equal(r.c.msgs().some((m) => m['type'] === 'audio_end'), false, 'not yet at 7.999 s');
  clock.advance(1);
  const end = await r.c.waitFor((m) => m['type'] === 'audio_end', 'audio_end');
  assert.deepEqual(end, { type: 'audio_end', id: 0, error: 'tts_failed' });
  await until(() => speech.aborted === 1, 'upstream aborted');
  const timing = await r.c.waitFor((m) => m['type'] === 'timing', 'timing');
  assert.equal(typeof timing['ttsFirstMs'], 'number');
  assert.equal(speech.restBodies.length, 0, 'bytes were forwarded: no fallback');
  assert.equal(clock.pending(), 0, 'no timer left behind');
  await r.stop();
  assert.equal(await ttsChars(r), LEN);
  assert.equal(r.logs.find((l) => l['event'] === 'session_end')!['ttsFailed'], 1);
  speech.close();
});

test('streamed speech: a failure before the first byte falls back once to the whole-clip call, both metered', async () => {
  // a WAV header in front of the PCM is stripped
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40, 7), Buffer.from(bytes(10))]);
  const speech = await fakeSpeech((_b, w) => w.fail(429), wav);
  const r = await run({ finals: [sentence(0)], speech });
  const end = await r.c.waitFor((m) => m['type'] === 'audio_end', 'audio_end');
  assert.deepEqual(end, { type: 'audio_end', id: 0 });
  const seq = r.c.events.map((e) => (e.type === '_frame' ? 'frame' : String(e.type))).filter((t) => t.startsWith('audio') || t === 'frame');
  assert.deepEqual(seq, ['audio_start', 'frame', 'audio_end']);
  assert.deepEqual([...r.c.frames(0)[0]!.pcm], bytes(10));
  assert.equal(speech.streamBodies.length, 1);
  assert.equal(speech.restBodies.length, 1, 'one fallback, no retry');
  const rest = speech.restBodies[0]!;
  assert.equal(rest['output_audio_codec'], 'linear16');
  assert.equal(rest['speech_sample_rate'], 24000);
  assert.equal(rest['text'], sentence(0));
  await r.stop();
  assert.equal(await ttsChars(r), 2 * LEN, 'stream attempt and fallback both metered');
  assert.equal(r.logs.find((l) => l['event'] === 'session_end')!['upstream429'], 1);
  speech.close();
});

test('streamed speech: a failed fallback ends with tts_failed after exactly two metered attempts', async () => {
  const speech = await fakeSpeech((_b, w) => w.fail(500), null);
  const r = await run({ finals: [sentence(0)], speech });
  const end = await r.c.waitFor((m) => m['type'] === 'audio_end', 'audio_end');
  assert.equal(end['error'], 'tts_failed');
  assert.equal(speech.streamBodies.length + speech.restBodies.length, 2);
  await r.stop();
  assert.equal(await ttsChars(r), 2 * LEN);
  speech.close();
});

test('streamed speech: a failure after bytes were forwarded is not retried', async () => {
  const speech = await fakeSpeech(async (_b, w) => {
    w.write(bytes(100));
    await pause(50);
    w.destroy();
  }, Buffer.from(bytes(10)));
  const r = await run({ finals: [sentence(0)], speech });
  const end = await r.c.waitFor((m) => m['type'] === 'audio_end', 'audio_end');
  assert.equal(end['error'], 'tts_failed');
  assert.equal(r.c.frames(0).length, 1);
  assert.equal(speech.restBodies.length, 0);
  assert.equal(speech.streamBodies.length, 1);
  await r.stop();
  assert.equal(await ttsChars(r), LEN);
  speech.close();
});

test('streamed speech: a client disconnect aborts every upstream request; sent ones stay metered', async () => {
  const speech = await fakeSpeech(async (_b, w) => {
    w.write(bytes(100));
    await w.closed;
  });
  const r = await run({ finals: [sentence(0), sentence(1), sentence(2)], speech });
  await until(() => r.c.frames(0).length > 0 && r.c.frames(1).length > 0, 'both streaming');
  await r.stop();
  await until(() => speech.aborted === 2, 'both upstream requests aborted');
  await pause(100);
  assert.equal(speech.streamBodies.length, 2, 'the waiting sentence is never requested');
  await until(async () => (await ttsChars(r)) === 2 * LEN, 'metered');
  speech.close();
});

test('streamed speech: pace follows the backlog, the oldest waiting is skipped beyond three', async () => {
  let open = false;
  const speech = await fakeSpeech(async (_b, w) => {
    await until(() => open, 'release');
    w.write(bytes(10));
    w.end();
  });
  const r = await run({ finals: [0, 1, 2, 3, 4, 5, 6].map(sentence), speech });
  await r.c.waitFor((m) => m['type'] === 'final' && m['id'] === 6, 'final 6');
  await until(() => speech.streamBodies.length === 2, 'two in flight');
  await pause(50);
  assert.equal(speech.streamBodies.length, 2);
  const skipped = r.c.msgs().filter((m) => m['type'] === 'audio_end' && m['error'] === 'skipped');
  assert.deepEqual(skipped.map((m) => m['id']), [2, 3]);
  open = true;
  for (const id of [0, 1, 4, 5, 6]) await r.c.waitFor((m) => m['type'] === 'audio_end' && m['id'] === id, `end ${id}`);
  // ids 0 and 1 went out with nothing waiting; then 4 with two waiting, 5 with one, 6 with none (in sentence order:
  // two requests leave together and may reach the fake server either way round)
  const paceOf = (id: number): unknown => speech.streamBodies.find((b) => b['text'] === sentence(id))?.['pace'];
  assert.deepEqual([0, 1, 4, 5, 6].map(paceOf), [1, 1, 1.2, 1.1, 1]);
  // skipped sentences get a timing without speech fields
  const t2 = await r.c.waitFor((m) => m['type'] === 'timing' && m['id'] === 2, 'timing 2');
  assert.equal(t2['ttsFirstMs'], undefined);
  await r.stop();
  assert.equal(await ttsChars(r), 5 * LEN);
  assert.equal(r.logs.find((l) => l['event'] === 'session_end')!['skipped'], 2);
  speech.close();
});

test('pace: TTS_PACE scaled by 1.1 and 1.2, capped at 2.0', () => {
  assert.equal(paceFor(1, 0), 1);
  assert.equal(paceFor(1, 1), 1.1);
  assert.equal(paceFor(1, 2), 1.2);
  assert.equal(paceFor(1, 5), 1.2);
  assert.equal(paceFor(0.8, 1), 0.88);
  assert.equal(paceFor(1.8, 2), 2);
  assert.equal(paceFor(2, 0), 2);
});

test('voice off: timing after each final without speech fields, and no audio message or binary frame', async () => {
  const speech = await fakeSpeech((_b, w) => {
    w.write(bytes(10));
    w.end();
  });
  const r = await run({ finals: [sentence(0), sentence(1)], speech, query: 'target=en-IN&source=en-IN' });
  const ready = r.c.msgs().find((m) => m['type'] === 'ready')!;
  assert.equal(ready['voice'], false);
  assert.equal(ready['voiceStream'], false);
  const t1 = await r.c.waitFor((m) => m['type'] === 'timing' && m['id'] === 1, 'timing 1');
  const fin = r.c.msgs().find((m) => m['type'] === 'final' && m['id'] === 1)!;
  assert.ok(r.c.events.indexOf(fin) < r.c.events.indexOf(t1));
  assert.deepEqual(Object.keys(t1).sort(), ['heardMs', 'id', 'translateMs', 'type']);
  await pause(150);
  assert.equal(r.c.frames().length, 0);
  assert.equal(r.c.msgs().some((m) => String(m['type']).startsWith('audio')), false);
  assert.equal(speech.streamBodies.length + speech.restBodies.length, 0);
  await r.stop();
  speech.close();
});

test('STT_SILENCE_MS is sent as silence_duration_ms only when set', async () => {
  const speech = await fakeSpeech((_b, w) => w.end());
  for (const [env, want] of [[{}, null], [{ STT_SILENCE_MS: '600' }, '600']] as const) {
    const r = await run({ finals: [], speech, query: 'target=en-IN&source=en-IN', env });
    assert.equal(r.sttQueries[0]!.get('silence_duration_ms'), want);
    await r.stop();
  }
  speech.close();
});

test('synthesizeStream: a stall before the first byte times out at 8 s without a fallback', async () => {
  const clock = manualTimers();
  const speech = await fakeSpeech(async (_b, w) => {
    await w.closed;
  }, Buffer.from(bytes(10)));
  const config = loadConfig(testEnv({ ...ttsTestEnv, TTS_URL: speech.restUrl, TTS_STREAM_URL: speech.streamUrl }));
  const attempts: number[] = [];
  const p = synthesizeStream(config, 'hello', 'en-IN', {
    pace: 1,
    signal: new AbortController().signal,
    onAttempt: (n) => attempts.push(n),
    onAudio: () => assert.fail('no audio expected'),
    timers: clock,
  });
  await until(() => speech.streamBodies.length === 1, 'request');
  clock.advance(8_000);
  await assert.rejects(p);
  assert.deepEqual(attempts, [5]);
  assert.equal(speech.restBodies.length, 0);
  assert.equal(clock.pending(), 0);
  speech.close();
});

test('WAV header: removed when present, even split across chunks; other bytes pass unchanged', () => {
  const header = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40, 1)]);
  const s = new WavHeaderStrip();
  assert.equal(s.push(header.subarray(0, 2)).length, 0);
  assert.equal(s.push(header.subarray(2, 30)).length, 0);
  assert.deepEqual([...s.push(Buffer.concat([header.subarray(30), Buffer.from([9, 8])]))], [9, 8]);
  assert.deepEqual([...s.push(Buffer.from([7]))], [7]);
  assert.equal(s.end().length, 0);

  const plain = new WavHeaderStrip();
  assert.equal(plain.push(Buffer.from([1, 2])).length, 0);
  assert.deepEqual([...plain.push(Buffer.from([3, 4, 5]))], [1, 2, 3, 4, 5]);
  const short = new WavHeaderStrip();
  short.push(Buffer.from([1, 2]));
  assert.deepEqual([...short.end()], [1, 2]);

  assert.deepEqual([...stripWavHeader(Buffer.concat([header, Buffer.from([5, 6])]))], [5, 6]);
  assert.deepEqual([...stripWavHeader(Buffer.from([5, 6]))], [5, 6]);
});

test('percentiles: nearest rank, nothing without samples', () => {
  assert.deepEqual(percentiles('x', []), {});
  assert.deepEqual(percentiles('x', [5]), { xP50Ms: 5, xP95Ms: 5 });
  const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(percentiles('heard', hundred), { heardP50Ms: 50, heardP95Ms: 95 });
});
