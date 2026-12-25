import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { translate } from '../src/sarvam.js';
import { testEnv } from './env.js';

interface Seen {
  headers: http.IncomingHttpHeaders;
  body: Record<string, string>;
}

function cfg(f: { url: string }, extra: Record<string, string> = {}): ReturnType<typeof loadConfig> {
  return loadConfig(testEnv({ SARVAM_TRANSLATE_URL: f.url, ...extra }));
}

async function fake(statuses: number[]): Promise<{ url: string; seen: Seen[]; close(): void }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw) });
      const status = statuses[Math.min(seen.length, statuses.length) - 1] ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 200 ? '{"translated_text":"नमस्ते"}' : 'x'.repeat(500));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen, close: () => server.close() };
}

test('translate sends model, mode, truncated input, key header', async () => {
  const f = await fake([200]);
  const c = cfg(f, { SARVAM_API_KEY: 'secret-key', TRANSLATE_MAX_CHARS: '40' });
  const r = await translate(c, 'a'.repeat(1500), 'en-IN', 'hi-IN');
  assert.equal(r.text, 'नमस्ते');
  assert.equal(r.chars, 40);
  const s = f.seen[0]!;
  assert.equal(s.headers['api-subscription-key'], 'secret-key');
  assert.equal(s.body['model'], 'tr-primary');
  assert.equal(s.body['mode'], 'mode-test');
  assert.equal(s.body['input']!.length, 40);
  f.close();
});

test('translate uses fallback model, its own limit and no mode for unsupported language', async () => {
  const f = await fake([200]);
  const c = cfg(f, { TRANSLATE_MAX_CHARS: '40', TRANSLATE_FALLBACK_MAX_CHARS: '70' });
  const r = await translate(c, 'a'.repeat(1500), 'en-IN', 'ur-IN');
  assert.equal(r.chars, 70);
  assert.equal(f.seen[0]!.body['model'], 'tr-fallback');
  assert.equal('mode' in f.seen[0]!.body, false);
  f.close();
});

test('translate sends no mode when TRANSLATE_MODE is empty or unset', async () => {
  for (const env of [{ TRANSLATE_MODE: '' }, { TRANSLATE_MODE: ' ' }]) {
    const f = await fake([200]);
    await translate(cfg(f, env), 'hello', 'en-IN', 'hi-IN');
    assert.equal(f.seen[0]!.body['model'], 'tr-primary');
    assert.equal('mode' in f.seen[0]!.body, false);
    f.close();
  }
  const f = await fake([200]);
  const noMode = testEnv({ SARVAM_TRANSLATE_URL: f.url });
  delete noMode['TRANSLATE_MODE'];
  await translate(loadConfig(noMode), 'hello', 'en-IN', 'hi-IN');
  assert.equal('mode' in f.seen[0]!.body, false);
  f.close();
});

test('TRANSLATE_LANGS decides primary or fallback', async () => {
  const f = await fake([200, 200, 200]);
  const c = cfg(f, { TRANSLATE_LANGS: 'en-IN,ta-IN' });
  await translate(c, 'hi', 'en-IN', 'ta-IN');
  await translate(c, 'hi', 'en-IN', 'hi-IN');
  await translate(c, 'hi', 'or-IN', 'ta-IN');
  assert.deepEqual(
    f.seen.map((s) => s.body['model']),
    ['tr-primary', 'tr-fallback', 'tr-fallback'],
  );
  f.close();
});

test('translate retries once on 5xx, then throws with status and capped body', async () => {
  const f = await fake([503, 200]);
  const c = cfg(f);
  assert.equal((await translate(c, 'hi', 'en-IN', 'hi-IN')).text, 'नमस्ते');
  assert.equal(f.seen.length, 2);
  f.close();

  const g = await fake([500]);
  const c2 = cfg(g);
  await assert.rejects(translate(c2, 'hi', 'en-IN', 'hi-IN'), (e: Error) => {
    assert.match(e.message, /500/);
    assert.ok(e.message.length < 300);
    return true;
  });
  assert.equal(g.seen.length, 2);
  g.close();
});

test('translate reports every attempt, retries included, before sending', async () => {
  const f = await fake([500, 200]);
  const c = cfg(f);
  const calls: Array<[number, number]> = [];
  await translate(c, 'hello', 'en-IN', 'hi-IN', (n) => calls.push([n, f.seen.length]));
  assert.deepEqual(calls, [
    [5, 0],
    [5, 1],
  ]);
  f.close();
});

test('translate does not retry on 4xx', async () => {
  const f = await fake([400]);
  const c = cfg(f);
  await assert.rejects(translate(c, 'hi', 'en-IN', 'hi-IN'), /400/);
  assert.equal(f.seen.length, 1);
  f.close();
});
