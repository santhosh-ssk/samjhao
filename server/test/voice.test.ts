import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.js';
import { startRelay } from '../src/index.js';
import { costInr, MemoryUsageStore } from '../src/usage.js';
import { testEnv, ttsTestEnv } from './env.js';

const KEY = 'test-key-not-real';
const AUDIO = 'QUJDRA==';
type Msg = Record<string, unknown>;

/** A speech-to-text fake that answers the first audio frame with one final per given text. */
async function fakeStt(finals: Array<{ text: string; lang: string }>): Promise<{ url: string; close(): void }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ event: 'session.begin', request_id: 'r', config: {} }));
    let sent = false;
    ws.on('message', (_d, isBinary) => {
      if (!isBinary || sent) return;
      sent = true;
      finals.forEach((f, i) =>
        ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: i, text: f.text, language: f.lang })),
      );
    });
  });
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/stt`, close: () => wss.close() };
}

interface FakeTts {
  url: string;
  bodies: Array<Record<string, unknown>>;
  /** Responds to every request held back by `plan` and lets later ones through at once. */
  release(): void;
  close(): void;
}

type Plan = (body: Record<string, unknown>, nth: number) => { status?: number; delay?: number; hold?: boolean };

async function fakeTts(plan: Plan = () => ({})): Promise<FakeTts> {
  const bodies: Array<Record<string, unknown>> = [];
  const perText = new Map<string, number>();
  const held: Array<() => void> = [];
  let released = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      const text = String(body['text']);
      const nth = (perText.get(text) ?? 0) + 1;
      perText.set(text, nth);
      const p = plan(body, nth);
      const reply = (): void => {
        const status = p.status ?? 200;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(status === 200 ? JSON.stringify({ request_id: 'r', audios: [AUDIO] }) : '{"error":{"message":"no"}}');
      };
      if (p.hold && !released) held.push(reply);
      else setTimeout(reply, p.delay ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/text-to-speech`,
    bodies,
    release() {
      released = true;
      held.splice(0).forEach((f) => f());
    },
    close: () => server.close(),
  };
}

async function fakeTranslate(): Promise<{ url: string; calls: number[]; close(): void }> {
  const calls: number[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      calls.push(1);
      const body = JSON.parse(raw) as { input: string };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ translated_text: `HI(${body.input})` }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/translate`,
    calls,
    close: () => server.close(),
  };
}

function connect(port: number, query: string): { ws: WebSocket; msgs: Msg[]; waitFor(p: (m: Msg) => boolean): Promise<Msg> } {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live?${query}`);
  const msgs: Msg[] = [];
  const waiters: Array<{ p: (m: Msg) => boolean; r: (m: Msg) => void }> = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as Msg;
    msgs.push(m);
    for (const w of [...waiters]) {
      if (w.p(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.r(m);
      }
    }
  });
  const waitFor = (p: (m: Msg) => boolean): Promise<Msg> => {
    const hit = msgs.find(p);
    return hit ? Promise.resolve(hit) : new Promise((r) => waiters.push({ p, r }));
  };
  return { ws, msgs, waitFor };
}

const open = (ws: WebSocket): Promise<void> => new Promise((r) => ws.once('open', () => r()));
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await pause(25);
  }
  assert.fail('condition not reached');
}

const fastTimers = { authTimeoutMs: 500, meterIntervalMs: 60_000, limitCheckIntervalMs: 20, carryFlushMs: 60_000 };
const sentence = (i: number): { text: string; lang: string } => ({ text: `Sentence number ${i} is here.`, lang: 'en-IN' });
const LEN = 'Sentence number 0 is here.'.length;

interface Run {
  c: ReturnType<typeof connect>;
  store: MemoryUsageStore;
  logs: Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

async function run(opts: {
  finals: Array<{ text: string; lang: string }>;
  query: string;
  env?: Record<string, string>;
  tts: FakeTts;
  translateUrl?: string;
}): Promise<Run> {
  const stt = await fakeStt(opts.finals);
  const config = loadConfig(
    testEnv({
      SARVAM_API_KEY: KEY,
      SARVAM_STT_URL: stt.url,
      SARVAM_TRANSLATE_URL: opts.translateUrl ?? 'http://127.0.0.1:1/translate',
      TTS_URL: opts.tts.url,
      AUTH_DISABLED: '1',
      PORT: '0',
      // round 1's whole-clip messages; streamed speech is tested in voice-stream.test.ts
      TTS_STREAMING: '0',
      ...(opts.env ?? ttsTestEnv),
    }),
  );
  const store = new MemoryUsageStore();
  const logs: Array<Record<string, unknown>> = [];
  const relay = await startRelay({ config, store, timers: fastTimers, log: (event, f) => logs.push({ event, ...f }) });
  const c = connect(relay.port, opts.query);
  await open(c.ws);
  c.ws.send(JSON.stringify({ type: 'auth', devUser: 'voice' }));
  await c.waitFor((m) => m['type'] === 'ready');
  c.ws.send(Buffer.alloc(3200), { binary: true });
  return {
    c,
    store,
    logs,
    async stop() {
      c.ws.close();
      await until(() => relay.limits.activeCount === 0);
      await relay.close();
      stt.close();
    },
  };
}

test('ready.voice follows the request, TTS_MODEL and TTS_LANGS; no speech is made when it is false', async () => {
  const cases: Array<{ name: string; query: string; env: Record<string, string>; voice: boolean }> = [
    { name: 'requested and allowed', query: 'target=hi-IN&source=en-IN&voice=1', env: ttsTestEnv, voice: true },
    { name: 'not requested', query: 'target=hi-IN&source=en-IN', env: ttsTestEnv, voice: false },
    { name: 'voice=0', query: 'target=hi-IN&source=en-IN&voice=0', env: ttsTestEnv, voice: false },
    { name: 'language not in TTS_LANGS', query: 'target=ur-IN&source=en-IN&voice=1', env: ttsTestEnv, voice: false },
    { name: 'TTS_MODEL unset', query: 'target=hi-IN&source=en-IN&voice=1', env: {}, voice: false },
    { name: 'TTS_MODEL empty', query: 'target=hi-IN&source=en-IN&voice=1', env: { TTS_MODEL: '' }, voice: false },
  ];
  for (const k of cases) {
    const tts = await fakeTts();
    const tr = await fakeTranslate();
    const r = await run({ finals: [sentence(0), sentence(1)], query: k.query, env: k.env, tts, translateUrl: tr.url });
    const ready = await r.c.waitFor((m) => m['type'] === 'ready');
    assert.equal(ready['voice'], k.voice, k.name);
    await r.c.waitFor((m) => m['type'] === 'final' && m['id'] === 1);
    await pause(k.voice ? 300 : 150);
    const audio = r.c.msgs.filter((m) => m['type'] === 'audio');
    if (k.voice) assert.equal(audio.length, 2, k.name);
    else {
      assert.equal(audio.length, 0, k.name);
      assert.equal(tts.bodies.length, 0, k.name);
    }
    await r.stop();
    tts.close();
    tr.close();
  }
});

test('audio follows its final, arrives in id order even when the first synthesis is slower, and is metered', async () => {
  const tts = await fakeTts((body) => ({ delay: String(body['text']).includes('number 0') ? 200 : 0 }));
  const tr = await fakeTranslate();
  const r = await run({
    finals: [sentence(0), sentence(1), sentence(2)],
    query: 'target=hi-IN&source=en-IN&voice=1',
    tts,
    translateUrl: tr.url,
  });
  await Promise.race([
    r.c.waitFor((m) => m['type'] === 'audio' && m['id'] === 2),
    pause(3000).then(() => assert.fail(`no audio 2: ${JSON.stringify(r.c.msgs)} ${JSON.stringify(tts.bodies)}`)),
  ]);
  const seq = r.c.msgs.filter((m) => m['type'] === 'final' || m['type'] === 'audio').map((m) => `${m['type']}${m['id']}`);
  assert.deepEqual(seq.filter((s) => s.startsWith('audio')), ['audio0', 'audio1', 'audio2']);
  for (const id of [0, 1, 2]) assert.ok(seq.indexOf(`final${id}`) < seq.indexOf(`audio${id}`), `final${id} first`);
  const a0 = r.c.msgs.find((m) => m['type'] === 'audio' && m['id'] === 0)!;
  assert.deepEqual(a0, { type: 'audio', id: 0, mime: 'audio/mpeg', data: AUDIO });
  // TTS_STREAMING=0: round 1's messages only (connect() would throw on a binary frame)
  assert.equal(r.c.msgs.find((m) => m['type'] === 'ready')!['voiceStream'], false);
  assert.equal(r.c.msgs.some((m) => String(m['type']).startsWith('audio_')), false);
  // each audio message is followed by that sentence's timing
  for (const id of [0, 1, 2]) {
    const ai = r.c.msgs.findIndex((m) => m['type'] === 'audio' && m['id'] === id);
    const ti = r.c.msgs.findIndex((m) => m['type'] === 'timing' && m['id'] === id);
    assert.ok(ai >= 0 && ti > ai, `timing${id} after audio${id}`);
  }

  // the speech is made from the translated text, in the target language
  const b = tts.bodies.find((x) => String(x['text']).includes('number 0'))!;
  assert.equal(b['text'], 'HI(Sentence number 0 is here.)');
  assert.equal(b['language_code'], 'hi-IN');
  assert.equal(b['model'], 'tts-test');
  assert.equal(b['speaker'], 'speaker-test');

  await r.stop();
  const hiLen = 'HI()'.length + LEN;
  await until(async () => (await r.store.getUser('dev:voice')).ttsChars === 3 * hiLen);
  const used = await r.store.getUser('dev:voice');
  assert.ok(Math.abs(used.inr - costInr(used.sttSeconds, used.translateChars, used.ttsChars, loadConfig(testEnv({ ...ttsTestEnv })))) < 1e-9);
  assert.ok(used.inr > (3 * hiLen * 3) / 1000 - 1e-9, 'rupees include speech');
  assert.deepEqual(await r.store.getTotal(), used);
  const end = r.logs.find((l) => l['event'] === 'session_end');
  assert.equal(end?.['ttsChars'], 3 * hiLen);
  const logged = JSON.stringify(r.logs);
  assert.ok(!logged.includes('Sentence') && !logged.includes(AUDIO) && !logged.includes(KEY), 'logs hold no text, audio or key');
  tts.close();
  tr.close();
});

test('target en-IN speaks the source text; a final in the target language gets no audio', async () => {
  const tts = await fakeTts();
  const tr = await fakeTranslate();
  const r = await run({
    finals: [sentence(0)],
    query: 'target=en-IN&source=en-IN&voice=1',
    tts,
    translateUrl: tr.url,
  });
  await r.c.waitFor((m) => m['type'] === 'audio' && m['id'] === 0);
  assert.equal(tts.bodies[0]!['text'], 'Sentence number 0 is here.');
  assert.equal(tts.bodies[0]!['language_code'], 'en-IN');
  assert.equal(tr.calls.length, 0);
  await r.stop();

  const tts2 = await fakeTts();
  const r2 = await run({
    finals: [{ text: 'यह एक वाक्य है जो पहले से हिंदी में है।', lang: 'hi-IN' }],
    query: 'target=hi-IN&source=hi-IN&voice=1',
    tts: tts2,
    translateUrl: tr.url,
  });
  const fin = await r2.c.waitFor((m) => m['type'] === 'final');
  assert.equal(fin['translated'], null);
  await pause(200);
  assert.equal(r2.c.msgs.filter((m) => m['type'] === 'audio').length, 0);
  assert.equal(tts2.bodies.length, 0);
  await r2.stop();
  tts.close();
  tts2.close();
  tr.close();
});

test('a failed synthesis is reported as tts_failed, a retried one is metered twice', async () => {
  const tts = await fakeTts((body, nth) => {
    const text = String(body['text']);
    if (text.includes('number 0')) return { status: nth === 1 ? 500 : 200 }; // retried once, then fine
    return { status: 400 };
  });
  const r = await run({
    finals: [sentence(0), sentence(1)],
    query: 'target=en-IN&source=en-IN&voice=1',
    tts,
  });
  const a0 = await r.c.waitFor((m) => m['type'] === 'audio' && m['id'] === 0);
  const a1 = await r.c.waitFor((m) => m['type'] === 'audio' && m['id'] === 1);
  assert.equal(a0['data'], AUDIO);
  assert.deepEqual(a1, { type: 'audio', id: 1, error: 'tts_failed' });
  assert.equal(r.c.msgs.filter((m) => m['type'] === 'audio').length, 2);
  await r.stop();
  await until(async () => (await r.store.getUser('dev:voice')).ttsChars === 3 * LEN);
  assert.equal(tts.bodies.length, 3);
  assert.ok(r.logs.some((l) => l['event'] === 'tts_failed'));
  tts.close();
});

test('a speech backlog drops the oldest waiting sentence as skipped; at most 2 requests run at once', async () => {
  let live = 0;
  let peak = 0;
  const tts = await fakeTts(() => {
    peak = Math.max(peak, ++live);
    return { hold: true };
  });
  const r = await run({
    finals: [0, 1, 2, 3, 4, 5, 6].map(sentence),
    query: 'target=en-IN&source=en-IN&voice=1',
    tts,
  });
  await r.c.waitFor((m) => m['type'] === 'final' && m['id'] === 6);
  await until(() => tts.bodies.length === 2);
  await pause(100);
  assert.equal(tts.bodies.length, 2, 'only two requests in flight');
  assert.equal(peak, 2);
  // ids 2 and 3 were pushed out of the backlog of three; they are reported once earlier audio is out
  tts.release();
  await r.c.waitFor((m) => m['type'] === 'audio' && m['id'] === 6);
  const audio = r.c.msgs.filter((m) => m['type'] === 'audio');
  assert.deepEqual(
    audio.map((m) => [m['id'], m['error'] ?? 'ok']),
    [[0, 'ok'], [1, 'ok'], [2, 'skipped'], [3, 'skipped'], [4, 'ok'], [5, 'ok'], [6, 'ok']],
  );
  assert.equal(tts.bodies.length, 5);
  await r.stop();
  await until(async () => (await r.store.getUser('dev:voice')).ttsChars === 5 * LEN);
  tts.close();
});

test('sentences still waiting for speech when the client leaves are abandoned and never requested', async () => {
  const tts = await fakeTts(() => ({ hold: true }));
  const r = await run({
    finals: [0, 1, 2, 3].map(sentence),
    query: 'target=en-IN&source=en-IN&voice=1',
    tts,
  });
  await r.c.waitFor((m) => m['type'] === 'final' && m['id'] === 3);
  await until(() => tts.bodies.length === 2);
  await r.stop(); // closes the client; ids 2 and 3 are still waiting
  tts.release();
  await pause(150);
  assert.equal(tts.bodies.length, 2);
  // the two requests already sent were metered, including after the final usage write
  await until(async () => (await r.store.getUser('dev:voice')).ttsChars === 2 * LEN);
  tts.close();
});
