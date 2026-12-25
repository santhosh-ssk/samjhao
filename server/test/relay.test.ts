import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.js';
import { startRelay } from '../src/index.js';
import { testEnv } from './env.js';
import { Session } from '../src/session.js';
import { Limits, MemoryUsageStore } from '../src/usage.js';

const KEY = 'test-key-not-real';

interface FakeStt {
  url: string;
  headers: http.IncomingHttpHeaders[];
  queries: URLSearchParams[];
  frames: number[];
  onFrames(n: number, fn: (ws: WebSocket) => void): void;
  close(): void;
}

async function fakeStt(): Promise<FakeStt> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const fake: FakeStt = {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/speech-to-text-realtime/ws`,
    headers: [],
    queries: [],
    frames: [],
    onFrames: () => {},
    close: () => wss.close(),
  };
  let trigger: { n: number; fn: (ws: WebSocket) => void } | undefined;
  fake.onFrames = (n, fn) => (trigger = { n, fn });
  wss.on('connection', (ws, req) => {
    fake.headers.push(req.headers);
    fake.queries.push(new URL(req.url ?? '', 'http://x').searchParams);
    ws.send(JSON.stringify({ event: 'session.begin', request_id: 'r', config: {} }));
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      fake.frames.push((data as Buffer).length);
      if (trigger && fake.frames.length === trigger.n) trigger.fn(ws);
    });
  });
  return fake;
}

async function fakeTranslate(): Promise<{ url: string; inputs: string[]; close(): void }> {
  const inputs: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as { input: string };
      inputs.push(body.input);
      // the first sentence is slower, so translations finish out of order
      const delay = inputs.length === 1 ? 150 : 0;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ translated_text: `HI(${body.input})` }));
      }, delay);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/translate`,
    inputs,
    close: () => server.close(),
  };
}

type Msg = Record<string, unknown>;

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
    if (hit) return Promise.resolve(hit);
    return new Promise((r) => waiters.push({ p, r }));
  };
  return { ws, msgs, waitFor };
}

const open = (ws: WebSocket): Promise<void> => new Promise((r) => ws.once('open', () => r()));

async function until(cond: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail('condition not reached');
}

const fastTimers = { authTimeoutMs: 150, meterIntervalMs: 60_000, limitCheckIntervalMs: 20, carryFlushMs: 60_000 };

test('relay: auth, ready, partial, ordered finals, metering', async () => {
  const stt = await fakeStt();
  const tr = await fakeTranslate();
  const config = loadConfig(
    testEnv({
      SARVAM_API_KEY: KEY,
      SARVAM_STT_URL: stt.url,
      SARVAM_TRANSLATE_URL: tr.url,
      AUTH_DISABLED: '1',
      PORT: '0',
    }),
  );
  const store = new MemoryUsageStore();
  const relay = await startRelay({ config, store, timers: fastTimers, log: () => {} });

  stt.onFrames(3, (ws) => {
    ws.send(JSON.stringify({ event: 'transcript.partial', utterance_idx: 0, text: 'This is the first sentence. And the', language: 'en-IN' }));
    ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: 0, text: 'This is the first sentence. And the second one.', language: 'en-IN' }));
  });

  const c = connect(relay.port, 'target=hi-IN&source=en-IN');
  await open(c.ws);
  c.ws.send(JSON.stringify({ type: 'auth', devUser: 'tester' }));
  const ready = await c.waitFor((m) => m['type'] === 'ready');
  assert.equal(ready['userId'], 'dev:tester');
  assert.equal(ready['remainingSeconds'], 600);
  for (let i = 0; i < 3; i++) c.ws.send(Buffer.alloc(3200), { binary: true });
  c.ws.send(Buffer.alloc(16_001), { binary: true }); // oversized: dropped
  await c.waitFor((m) => m['type'] === 'final' && m['id'] === 1);

  assert.equal(stt.headers[0]?.['api-subscription-key'], KEY);
  const q = stt.queries[0]!;
  assert.equal(q.get('language_code'), 'en-IN');
  assert.equal(q.get('model'), 'stt-test');
  assert.equal(q.get('mode'), 'transcribe');
  assert.equal(q.get('sample_rate'), '16000');
  assert.equal(q.get('encoding'), 'linear16');
  assert.equal(q.get('stream_type'), 'stream-test');
  assert.deepEqual(stt.frames, [3200, 3200, 3200]);

  const seq = c.msgs.map((m) => (m['type'] === 'final' || m['type'] === 'timing' ? `${m['type']}${m['id']}` : m['type']));
  // with voice off, each final is followed by its timing
  assert.deepEqual(seq, ['ready', 'partial', 'final0', 'timing0', 'final1', 'timing1']);
  assert.equal(c.msgs[0]!['voiceStream'], false);
  const f0 = c.msgs[2] as Msg;
  assert.deepEqual(f0['source'], { text: 'This is the first sentence.', lang: 'en-IN' });
  assert.deepEqual(f0['translated'], { text: 'HI(This is the first sentence.)', lang: 'hi-IN' });
  assert.deepEqual((c.msgs[4] as Msg)['translated'], { text: 'HI(And the second one.)', lang: 'hi-IN' });
  const t0 = c.msgs[3] as Msg;
  assert.deepEqual(Object.keys(t0).sort(), ['heardMs', 'id', 'translateMs', 'type']);
  assert.ok((t0['heardMs'] as number) >= 0 && (t0['translateMs'] as number) >= 0);

  c.ws.close();
  const chars = 'This is the first sentence.'.length + 'And the second one.'.length;
  await until(async () => (await store.getUser('dev:tester')).translateChars === chars);
  const used = await store.getUser('dev:tester');
  assert.ok(Math.abs(used.sttSeconds - 0.3) < 1e-9);
  assert.ok(used.inr > 0);
  assert.deepEqual(await store.getTotal(), used);
  await until(async () => relay.limits.activeCount === 0);

  await relay.close();
  stt.close();
  tr.close();
});

test('relay: a carried fragment is released on its own clock during continuous speech', async () => {
  const stt = await fakeStt();
  const tr = await fakeTranslate();
  const config = loadConfig(
    testEnv({
      SARVAM_API_KEY: KEY,
      SARVAM_STT_URL: stt.url,
      SARVAM_TRANSLATE_URL: tr.url,
      AUTH_DISABLED: '1',
      PORT: '0',
    }),
  );
  const relay = await startRelay({ config, timers: { ...fastTimers, carryFlushMs: 200 }, log: () => {} });
  let stop = false;
  stt.onFrames(1, (ws) => {
    ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: 0, text: 'and to feel like you', language: 'en-IN' }));
    let n = 0;
    const tick = setInterval(() => {
      if (stop || ws.readyState !== ws.OPEN) return clearInterval(tick);
      const text = `speaking on ${'and on '.repeat(++n % 5)}`;
      ws.send(JSON.stringify({ event: 'transcript.partial', utterance_idx: 1, text, language: 'en-IN' }));
    }, 20);
  });

  const c = connect(relay.port, 'target=hi-IN&source=en-IN');
  await open(c.ws);
  c.ws.send(JSON.stringify({ type: 'auth', devUser: 'tester' }));
  await c.waitFor((m) => m['type'] === 'ready');
  c.ws.send(Buffer.alloc(3200), { binary: true });
  const t0 = Date.now();
  const fin = await c.waitFor((m) => m['type'] === 'final');
  const elapsed = Date.now() - t0;
  assert.deepEqual(fin['source'], { text: 'and to feel like you', lang: 'en-IN' });
  assert.ok(elapsed < 600, `carried text took ${elapsed} ms`);
  assert.ok(c.msgs.filter((m) => m['type'] === 'partial').length >= 3, 'partials were still arriving');

  stop = true;
  c.ws.close();
  await until(async () => relay.limits.activeCount === 0);
  await relay.close();
  stt.close();
  tr.close();
});

test('relay: quota error, bad target, auth_unavailable', async () => {
  const stt = await fakeStt();
  const base = testEnv({ SARVAM_API_KEY: KEY, SARVAM_STT_URL: stt.url, PORT: '0' });
  const relay = await startRelay({
    config: loadConfig({ ...base, AUTH_DISABLED: '1', USER_FREE_MINUTES: '0.001' }),
    timers: fastTimers,
    log: () => {},
  });

  const q = connect(relay.port, 'target=hi-IN');
  await open(q.ws);
  q.ws.send(JSON.stringify({ type: 'auth' }));
  await q.waitFor((m) => m['type'] === 'ready');
  q.ws.send(Buffer.alloc(3200), { binary: true });
  const err = await q.waitFor((m) => m['type'] === 'error');
  assert.equal(err['code'], 'quota');

  const b = connect(relay.port, 'target=xx-IN');
  assert.equal((await b.waitFor((m) => m['type'] === 'error'))['code'], 'bad_target');

  const t = connect(relay.port, 'target=hi-IN');
  await open(t.ws);
  assert.equal((await t.waitFor((m) => m['type'] === 'error'))['code'], 'auth_timeout');
  await relay.close();

  const noAuth = await startRelay({ config: loadConfig(base), log: () => {} });
  const n = connect(noAuth.port, 'target=hi-IN');
  await open(n.ws);
  n.ws.send(JSON.stringify({ type: 'auth' }));
  assert.equal((await n.waitFor((m) => m['type'] === 'error'))['code'], 'auth_unavailable');

  const health = await fetch(`http://127.0.0.1:${noAuth.port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`http://127.0.0.1:${noAuth.port}/other`)).status, 404);
  await noAuth.close();
  stt.close();
});

const sum = (a: number[]): number => a.reduce((x, y) => x + y, 0);

function base(stt: FakeStt, extra: Record<string, string> = {}): ReturnType<typeof loadConfig> {
  return loadConfig(testEnv({ SARVAM_API_KEY: KEY, SARVAM_STT_URL: stt.url, AUTH_DISABLED: '1', PORT: '0', ...extra }));
}

test('relay: an upgrade request for // does not crash the relay', async () => {
  const stt = await fakeStt();
  const relay = await startRelay({ config: base(stt), log: () => {} });
  const reply = await new Promise<string>((resolve) => {
    const sock = net.connect(relay.port, '127.0.0.1');
    let got = '';
    sock.on('data', (d) => (got += d.toString()));
    sock.on('error', () => {});
    sock.on('close', () => resolve(got));
    sock.write(
      'GET // HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
  });
  assert.ok(reply === '' || reply.startsWith('HTTP/1.1 400'), reply);
  assert.equal((await fetch(`http://127.0.0.1:${relay.port}/healthz`)).status, 200);
  await relay.close();
  stt.close();
});

test('relay: audio is capped to real time, empty frames are not forwarded, metering matches', async () => {
  const stt = await fakeStt();
  const logs: Array<Record<string, unknown>> = [];
  const store = new MemoryUsageStore();
  const relay = await startRelay({
    config: base(stt),
    store,
    timers: fastTimers,
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  const c = connect(relay.port, 'target=hi-IN&source=en-IN');
  await open(c.ws);
  c.ws.send(JSON.stringify({ type: 'auth', devUser: 'burst' }));
  await c.waitFor((m) => m['type'] === 'ready');
  for (let i = 0; i < 5; i++) c.ws.send(Buffer.alloc(0), { binary: true });
  for (let i = 0; i < 40; i++) c.ws.send(Buffer.alloc(16_000), { binary: true }); // 20 s in one burst
  await new Promise((r) => setTimeout(r, 300));
  c.ws.close();
  await relay.close();
  await new Promise((r) => setTimeout(r, 100));

  const bytes = sum(stt.frames);
  assert.ok(bytes > 0 && bytes <= 4 * 32_000, `forwarded ${bytes} bytes`);
  assert.ok(!stt.frames.includes(0));
  const used = await store.getUser('dev:burst');
  assert.ok(Math.abs(used.sttSeconds - bytes / 32_000) < 1e-9);
  const end = logs.find((l) => l['event'] === 'session_end');
  assert.equal(end?.['droppedFrames'], 40 - stt.frames.length);
  stt.close();
});

test('relay: quota ends the session at once, without waiting for the limit tick', async () => {
  const stt = await fakeStt();
  const relay = await startRelay({
    config: base(stt, { USER_FREE_MINUTES: '0.034' }), // 2.04 s
    timers: { ...fastTimers, limitCheckIntervalMs: 60_000 },
    log: () => {},
  });
  const c = connect(relay.port, 'target=hi-IN&source=en-IN');
  await open(c.ws);
  c.ws.send(JSON.stringify({ type: 'auth' }));
  await c.waitFor((m) => m['type'] === 'ready');
  for (let i = 0; i < 6; i++) c.ws.send(Buffer.alloc(16_000), { binary: true });
  const err = await c.waitFor((m) => m['type'] === 'error');
  assert.equal(err['code'], 'quota');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sum(stt.frames), 64_000);
  await relay.close();
  stt.close();
});

test('relay: a retry sent after the session ended is still metered', async () => {
  const stt = await fakeStt();
  const config = base(stt);
  const store = new MemoryUsageStore();
  const sessions: Session[] = [];
  let retry: () => void = () => {};
  const first = new Promise<void>((r) => (retry = r));
  const translate = async (_t: string, _s: string, _g: string, onAttempt?: (n: number) => void): Promise<never> => {
    onAttempt?.(5);
    await first;
    onAttempt?.(5); // second attempt, after the client has gone
    throw new Error('x');
  };
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => {
    const deps = { config, limits: new Limits(store, config), log: () => {}, translate };
    sessions.push(new Session(ws, { target: 'hi-IN', source: 'en-IN' }, deps));
  });
  stt.onFrames(1, (ws) => {
    ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: 0, text: 'Hello there friend.', language: 'en-IN' }));
  });
  const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/`);
  await open(ws);
  const ready = new Promise((r) => ws.on('message', (d) => JSON.parse(d.toString()).type === 'ready' && r(null)));
  ws.send(JSON.stringify({ type: 'auth', devUser: 'late' }));
  await ready;
  ws.send(Buffer.alloc(3200), { binary: true });
  await until(() => Promise.resolve(sessions[0]!['translatedChars'] === 5));
  ws.close();
  await sessions[0]!.done;
  assert.equal((await store.getUser('dev:late')).translateChars, 5);
  retry();
  await until(async () => (await store.getUser('dev:late')).translateChars === 10);
  wss.close();
  stt.close();
});

test('relay: characters of a translation still in flight are metered when the client leaves', async () => {
  const stt = await fakeStt();
  let arrived: () => void = () => {};
  const gotRequest = new Promise<void>((r) => (arrived = r));
  const held: http.ServerResponse[] = [];
  const trServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      held.push(res);
      arrived();
    });
  });
  await new Promise<void>((r) => trServer.listen(0, '127.0.0.1', r));
  const config = base(stt, {
    SARVAM_TRANSLATE_URL: `http://127.0.0.1:${(trServer.address() as AddressInfo).port}/translate`,
  });
  const store = new MemoryUsageStore();
  const sessions: Session[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const limits = new Limits(store, config);
  wss.on('connection', (ws) => {
    sessions.push(new Session(ws, { target: 'hi-IN', source: 'en-IN' }, { config, limits, log: () => {} }));
  });
  stt.onFrames(1, (ws) => {
    ws.send(JSON.stringify({ event: 'transcript.final', utterance_idx: 0, text: 'Hello there friend.', language: 'en-IN' }));
  });

  const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/`);
  await open(ws);
  const ready = new Promise((r) => ws.on('message', (d) => JSON.parse(d.toString()).type === 'ready' && r(null)));
  ws.send(JSON.stringify({ type: 'auth', devUser: 'inflight' }));
  await ready;
  ws.send(Buffer.alloc(3200), { binary: true });
  await gotRequest;
  ws.close();
  await sessions[0]!.done;
  assert.equal((await store.getUser('dev:inflight')).translateChars, 'Hello there friend.'.length);
  held.forEach((h) => h.destroy());
  wss.close();
  trServer.close();
  stt.close();
});
