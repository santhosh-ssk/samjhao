import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.js';
import { startRelay } from '../src/index.js';
import { MemoryUsageStore } from '../src/usage.js';
import { testEnv, ttsTestEnv } from './env.js';

type Msg = Record<string, unknown>;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

// ---- TTS_SPEAKERS parsing ----

const withSpeakers = (list: string, extra: Record<string, string> = {}): Record<string, string> =>
  testEnv({ ...ttsTestEnv, TTS_SPEAKERS: list, ...extra });

test('TTS_SPEAKERS: id=Label pairs, a bare id is its own label, the default is added in front', () => {
  const c = loadConfig(withSpeakers('aa=Alpha One,bb,cc=Gamma (new)-2'));
  assert.deepEqual(c.ttsSpeakers, [
    { id: 'speaker-test', label: 'speaker-test' },
    { id: 'aa', label: 'Alpha One' },
    { id: 'bb', label: 'bb' },
    { id: 'cc', label: 'Gamma (new)-2' },
  ]);
  assert.equal(c.ttsSpeaker, 'speaker-test');
});

test('TTS_SPEAKERS: a default already in the list keeps its place; unset gives just the default', () => {
  const c = loadConfig(withSpeakers('aa=Alpha,speaker-test=Test'));
  assert.deepEqual(c.ttsSpeakers.map((s) => s.id), ['aa', 'speaker-test']);
  assert.deepEqual(loadConfig(testEnv(ttsTestEnv)).ttsSpeakers, [{ id: 'speaker-test', label: 'speaker-test' }]);
  assert.deepEqual(loadConfig(testEnv()).ttsSpeakers, []);
});

test('TTS_SPEAKERS: an invalid entry fails start-up naming the variable', () => {
  const bad = [
    'aa=Alpha,,bb', // empty entry
    'a b=Alpha', // id with a space
    'aa=Al/pha', // label character
    `aa=${'x'.repeat(41)}`, // label too long
    'aa=', // empty label
    'aa=One,aa=Two', // duplicate id
    `${'x'.repeat(65)}=Long`, // id too long
  ];
  for (const list of bad) assert.throws(() => loadConfig(withSpeakers(list)), /TTS_SPEAKERS/, list);
  assert.throws(() => loadConfig(testEnv({ ...ttsTestEnv, TTS_SPEAKER: 'bad id' })), /TTS_SPEAKER/);
  assert.throws(() => loadConfig(testEnv({ TTS_SPEAKERS: 'a b=x' })), /TTS_SPEAKERS/, 'checked with voice off too');
  assert.deepEqual(loadConfig(testEnv({ TTS_SPEAKERS: 'aa=Alpha' })).ttsSpeakers, []);
});

test('TTS_SPEAKERS: at most 30 entries, the added default included', () => {
  const make = (n: number): string => Array.from({ length: n }, (_, i) => `p${i}`).join(',');
  assert.equal(loadConfig(withSpeakers(make(29))).ttsSpeakers.length, 30);
  assert.throws(() => loadConfig(withSpeakers(make(30))), /TTS_SPEAKERS/);
  assert.equal(loadConfig(withSpeakers(`speaker-test,${make(29)}`)).ttsSpeakers.length, 30);
  assert.throws(() => loadConfig(withSpeakers(`speaker-test,${make(30)}`)), /TTS_SPEAKERS/);
});

// ---- relay ----

async function fakeStt(): Promise<{ url: string; close(): void }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ event: 'session.begin', request_id: 'r', config: {} }));
    let sent = false;
    ws.on('message', (_d, isBinary) => {
      if (!isBinary || sent) return;
      sent = true;
      ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: 0, text: 'Sentence number 0 is here.', language: 'en-IN' }));
    });
  });
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/stt`, close: () => wss.close() };
}

/** Answers translate and both speech endpoints; records every speech body. */
async function fakeSarvam(): Promise<{ base: string; bodies: Array<Record<string, unknown>>; close(): void }> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/translate') return void res.end(JSON.stringify({ translated_text: `HI(${String(body['input'])})` }));
      bodies.push(body);
      res.end(JSON.stringify({ request_id: 'r', audios: ['QUJDRA=='] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, close: () => server.close() };
}

interface Run {
  msgs: Msg[];
  ws: WebSocket;
  logs: Array<Record<string, unknown>>;
  closed: Promise<number>;
  stop(): Promise<void>;
}

async function run(query: string, env: Record<string, string>, sarvam: { base: string }): Promise<Run> {
  const stt = await fakeStt();
  const config = loadConfig(
    testEnv({
      SARVAM_API_KEY: 'test-key-not-real',
      SARVAM_STT_URL: stt.url,
      SARVAM_TRANSLATE_URL: `${sarvam.base}/translate`,
      TTS_URL: `${sarvam.base}/tts`,
      TTS_STREAM_URL: `${sarvam.base}/tts-stream`,
      AUTH_DISABLED: '1',
      PORT: '0',
      ...env,
    }),
  );
  const logs: Array<Record<string, unknown>> = [];
  const relay = await startRelay({
    config,
    store: new MemoryUsageStore(),
    timers: { authTimeoutMs: 500, meterIntervalMs: 60_000, limitCheckIntervalMs: 20, carryFlushMs: 60_000 },
    log: (event, f) => logs.push({ event, ...f }),
  });
  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/live?${query}`);
  const msgs: Msg[] = [];
  ws.on('message', (d, isBinary) => {
    if (!isBinary) msgs.push(JSON.parse(d.toString()) as Msg);
  });
  const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
  const stop = async (): Promise<void> => {
    ws.close();
    await pause(50);
    await relay.close();
    stt.close();
  };
  cleanups.push(stop);
  await new Promise<void>((r) => ws.once('open', () => r()));
  ws.send(JSON.stringify({ type: 'auth', devUser: 'voice' }));
  return { msgs, ws, logs, closed, stop };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await pause(20);
  }
  assert.fail(`${what} not reached`);
}

const LIST = 'aa=Alpha,bb=Beta';

for (const mode of ['0', '1']) {
  test(`a chosen persona reaches the speech endpoint (${mode === '1' ? 'stream' : 'whole clip'}), ready names it, speakerIndex is logged`, async () => {
    const sarvam = await fakeSarvam();
    cleanups.push(() => sarvam.close());
    const r = await run('target=hi-IN&source=en-IN&voice=1&speaker=bb', { ...withSpeakers(LIST), TTS_STREAMING: mode }, sarvam);
    await until(() => r.msgs.some((m) => m['type'] === 'ready'), 'ready');
    const ready = r.msgs.find((m) => m['type'] === 'ready')!;
    assert.deepEqual(ready['voices'], [
      { id: 'speaker-test', label: 'speaker-test' },
      { id: 'aa', label: 'Alpha' },
      { id: 'bb', label: 'Beta' },
    ]);
    assert.equal(ready['voiceId'], 'bb');
    r.ws.send(Buffer.alloc(3200), { binary: true });
    await until(() => sarvam.bodies.length > 0, 'speech request');
    assert.ok(sarvam.bodies.every((b) => b['speaker'] === 'bb'));
    const start = r.logs.find((l) => l['event'] === 'session_start')!;
    assert.equal(start['speakerIndex'], 2);
    assert.ok(!JSON.stringify(r.logs).includes('"bb"'), 'the id itself is not logged');
  });
}

test('without a speaker the default persona is used and named in ready', async () => {
  const sarvam = await fakeSarvam();
  cleanups.push(() => sarvam.close());
  const r = await run('target=hi-IN&source=en-IN&voice=1', { ...withSpeakers(LIST), TTS_STREAMING: '0' }, sarvam);
  await until(() => r.msgs.some((m) => m['type'] === 'ready'), 'ready');
  assert.equal(r.msgs.find((m) => m['type'] === 'ready')!['voiceId'], 'speaker-test');
  r.ws.send(Buffer.alloc(3200), { binary: true });
  await until(() => sarvam.bodies.length > 0, 'speech request');
  assert.equal(sarvam.bodies[0]!['speaker'], 'speaker-test');
  assert.equal(r.logs.find((l) => l['event'] === 'session_start')!['speakerIndex'], 0);
});

test('a speaker outside the list closes with bad_speaker and nothing is synthesised', async () => {
  const sarvam = await fakeSarvam();
  cleanups.push(() => sarvam.close());
  for (const bad of ['zz', 'AA', 'aa%20', '..%2F..', encodeURIComponent('aa,bb')]) {
    const r = await run(`target=hi-IN&source=en-IN&voice=1&speaker=${bad}`, withSpeakers(LIST), sarvam);
    await until(() => r.msgs.some((m) => m['type'] === 'error'), `error for ${bad}`);
    assert.equal(r.msgs.find((m) => m['type'] === 'error')!['code'], 'bad_speaker', bad);
    assert.ok(!r.msgs.some((m) => m['type'] === 'ready'), bad);
    await r.closed;
  }
  assert.equal(sarvam.bodies.length, 0);
});

test('nothing about voices in ready when voice is off', async () => {
  const sarvam = await fakeSarvam();
  cleanups.push(() => sarvam.close());
  for (const query of ['target=hi-IN&source=en-IN', 'target=hi-IN&source=en-IN&voice=1&speaker=aa&x=1']) {
    const env = query.includes('voice=1') ? { ...withSpeakers(LIST), TTS_LANGS: 'en-IN' } : withSpeakers(LIST);
    const r = await run(query, env, sarvam);
    await until(() => r.msgs.some((m) => m['type'] === 'ready'), 'ready');
    const ready = r.msgs.find((m) => m['type'] === 'ready')!;
    assert.equal(ready['voice'], false);
    assert.ok(!('voices' in ready) && !('voiceId' in ready));
    assert.ok(!('speakerIndex' in r.logs.find((l) => l['event'] === 'session_start')!));
  }
});
