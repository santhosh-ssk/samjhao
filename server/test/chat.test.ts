import { test } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { loadConfig } from '../src/config.js';
import { ChatError, chatStream, type ChatUsage } from '../src/chat.js';
import { testEnv } from './env.js';
import { delta, fakeChat, manualTimers, sse, type Handler } from './explain-fakes.js';

const KEY = 'chat-test-key';

const cfg = (url: string, extra: Record<string, string> = {}) =>
  loadConfig(testEnv({ SARVAM_API_KEY: KEY, EXPLAIN_MODEL: 'chat-test', EXPLAIN_CHAT_URL: url, ...extra }));

const msgs = [
  { role: 'system' as const, content: 'abc' },
  { role: 'user' as const, content: 'hello' },
];

test('chat: documented body and key header; content in order across split lines; reasoning not passed on; usage read', async () => {
  const f = await fakeChat([
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const stream = [
        sse({ choices: [{ index: 0, delta: { reasoning_content: 'thinking...' } }] }),
        delta('{"say":"Hi'),
        delta(' there"}\n'),
        sse({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 30, total_tokens: 42 } }),
        'data: [DONE]\n\n',
      ].join('');
      // cut the stream into 7-byte pieces, so `data:` lines and a multi-byte character are split
      const bytes = Buffer.from(stream.replace('Hi', 'Hï'));
      let at = 0;
      const tick = setInterval(() => {
        if (at >= bytes.length) {
          clearInterval(tick);
          res.end();
          return;
        }
        res.write(bytes.subarray(at, at + 7));
        at += 7;
      }, 1);
    },
  ]);
  const content: string[] = [];
  const reasoning: number[] = [];
  const attempts: number[] = [];
  const usages: ChatUsage[] = [];
  const r = await chatStream(cfg(f.url), msgs, {
    signal: new AbortController().signal,
    onContent: (t) => content.push(t),
    onReasoning: (n) => reasoning.push(n),
    onAttempt: (n) => attempts.push(n),
    onUsage: (u) => usages.push(u),
  });
  assert.equal(content.join(''), '{"say":"Hï there"}\n');
  assert.deepEqual(reasoning, ['thinking...'.length]);
  assert.deepEqual(attempts, [8]);
  assert.deepEqual(usages, [{ promptTokens: 12, completionTokens: 30 }]);
  assert.deepEqual(r.usage, { promptTokens: 12, completionTokens: 30 });
  assert.equal(f.headers[0]?.['api-subscription-key'], KEY);
  assert.deepEqual(f.bodies[0], {
    model: 'chat-test',
    messages: msgs,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 600,
    temperature: 0.4,
  });
  f.close();
});

test('chat: finish_reason is read (length: cut at max_tokens); none gives null', async () => {
  const f = await fakeChat([
    (_req, res) => {
      res.writeHead(200);
      res.end(`${delta('{"say":"cut')}${sse({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}data: [DONE]\n\n`);
    },
    (_req, res) => {
      res.writeHead(200);
      res.end(`${delta('{"say":"ok"}')}data: [DONE]\n\n`);
    },
  ]);
  const opts = { signal: new AbortController().signal, onContent: () => {} };
  assert.equal((await chatStream(cfg(f.url), msgs, opts)).finishReason, 'length');
  assert.equal((await chatStream(cfg(f.url), msgs, opts)).finishReason, null);
  f.close();
});

test('chat: an error object inside a 200 stream rejects with upstream (no retry)', async () => {
  const f = await fakeChat([
    (_req, res) => {
      res.writeHead(200);
      res.end(`${sse({ error: { message: 'model overloaded' } })}data: [DONE]\n\n`);
    },
  ]);
  await assert.rejects(
    chatStream(cfg(f.url), msgs, { signal: new AbortController().signal, onContent: () => {} }),
    (e: unknown) => e instanceof ChatError && e.code === 'upstream' && !e.message.includes('overloaded'),
  );
  assert.equal(f.bodies.length, 1);
  f.close();
});

test('chat: reasoning_effort is sent only when set', async () => {
  const ok: Handler = (_req, res) => {
    res.writeHead(200);
    res.end('data: [DONE]\n\n');
  };
  const f = await fakeChat([ok]);
  await chatStream(cfg(f.url, { EXPLAIN_REASONING_EFFORT: 'low', EXPLAIN_MAX_TOKENS: '300', EXPLAIN_TEMPERATURE: '0.2' }), msgs, {
    signal: new AbortController().signal,
    onContent: () => {},
  });
  assert.equal(f.bodies[0]?.['reasoning_effort'], 'low');
  assert.equal(f.bodies[0]?.['max_tokens'], 300);
  assert.equal(f.bodies[0]?.['temperature'], 0.2);
  f.close();
});

test('chat: one retry on a 5xx or a network error before content, each attempt reported; none on 429 or 404', async () => {
  const ok: Handler = (_req, res) => {
    res.writeHead(200);
    res.end(`${delta('fine\n')}data: [DONE]\n\n`);
  };
  const s500: Handler = (_req, res) => {
    res.writeHead(500);
    res.end(`${KEY} upstream trouble`);
  };
  const drop: Handler = (req) => req.socket.destroy();
  for (const first of [s500, drop]) {
    const f = await fakeChat([first, ok]);
    const attempts: number[] = [];
    const content: string[] = [];
    await chatStream(cfg(f.url), msgs, {
      signal: new AbortController().signal,
      onContent: (t) => content.push(t),
      onAttempt: (n) => attempts.push(n),
    });
    assert.deepEqual(attempts, [8, 8]);
    assert.deepEqual(content, ['fine\n']);
    f.close();
  }
  for (const status of [429, 404, 400]) {
    const f = await fakeChat([
      (_req, res) => {
        res.writeHead(status);
        res.end(KEY);
      },
      ok,
    ]);
    const statuses: number[] = [];
    await assert.rejects(
      chatStream(cfg(f.url), msgs, { signal: new AbortController().signal, onContent: () => {}, onStatus: (s) => statuses.push(s) }),
      (e: unknown) => e instanceof ChatError && e.code === 'http' && e.status === status && !e.message.includes(KEY),
    );
    assert.equal(f.bodies.length, 1);
    assert.deepEqual(statuses, [status]);
    f.close();
  }
  const twice = await fakeChat([s500, s500, ok]);
  await assert.rejects(chatStream(cfg(twice.url), msgs, { signal: new AbortController().signal, onContent: () => {} }));
  assert.equal(twice.bodies.length, 2);
  twice.close();
});

test('chat: a failure after content arrived is not retried', async () => {
  const f = await fakeChat([
    (req, res) => {
      res.writeHead(200);
      res.write(delta('{"say":"one"}\n'));
      setTimeout(() => req.socket.destroy(), 20);
    },
  ]);
  const content: string[] = [];
  await assert.rejects(
    chatStream(cfg(f.url), msgs, { signal: new AbortController().signal, onContent: (t) => content.push(t) }),
    (e: unknown) => e instanceof ChatError && e.code === 'network',
  );
  assert.equal(f.bodies.length, 1);
  assert.deepEqual(content, ['{"say":"one"}\n']);
  f.close();
});

test('chat: 20 s without a first byte, and 45 s in total, end the call with timeout (no retry)', async () => {
  const held: http.ServerResponse[] = [];
  const f = await fakeChat([
    (_req, res) => {
      res.writeHead(200);
      res.flushHeaders();
      held.push(res);
    },
  ]);
  const t1 = manualTimers();
  const p1 = chatStream(cfg(f.url), msgs, { signal: new AbortController().signal, onContent: () => {}, timers: t1.api });
  while (f.bodies.length < 1) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  t1.fire(20_000);
  await assert.rejects(p1, (e: unknown) => e instanceof ChatError && e.code === 'timeout');
  assert.equal(f.bodies.length, 1);
  assert.equal(t1.pending(45_000), 0, 'the total timer is cleared');

  // bytes keep coming (so the first-byte timer is cleared), but the whole answer takes too long
  const t2 = manualTimers();
  const p2 = chatStream(cfg(f.url), msgs, { signal: new AbortController().signal, onContent: () => {}, timers: t2.api });
  while (held.length < 2) await new Promise((r) => setTimeout(r, 5));
  held[1]?.write(delta('{"say":"a"}\n'));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(t2.pending(20_000), 0);
  t2.fire(45_000);
  await assert.rejects(p2, (e: unknown) => e instanceof ChatError && e.code === 'timeout');
  assert.equal(f.bodies.length, 2);
  held.forEach((h) => h.destroy());
  f.close();
});

test('chat: aborting rejects with aborted and stops the request', async () => {
  let closed = false;
  const f = await fakeChat([
    (req, res) => {
      res.writeHead(200);
      res.write(delta('x'));
      req.socket.on('close', () => (closed = true));
    },
  ]);
  const ctl = new AbortController();
  const p = chatStream(cfg(f.url), msgs, { signal: ctl.signal, onContent: () => ctl.abort() });
  await assert.rejects(p, (e: unknown) => e instanceof ChatError && e.code === 'aborted');
  for (let i = 0; i < 100 && !closed; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(closed);
  f.close();
});
