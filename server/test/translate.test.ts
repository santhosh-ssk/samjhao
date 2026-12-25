import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { translate } from '../src/sarvam.js';

interface Seen {
  headers: http.IncomingHttpHeaders;
  body: Record<string, string>;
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
  const c = loadConfig({ SARVAM_API_KEY: 'secret-key', SARVAM_TRANSLATE_URL: f.url });
  const r = await translate(c, 'a'.repeat(1500), 'en-IN', 'hi-IN');
  assert.equal(r.text, 'नमस्ते');
  assert.equal(r.chars, 1000);
  const s = f.seen[0]!;
  assert.equal(s.headers['api-subscription-key'], 'secret-key');
  assert.equal(s.body['model'], 'mayura:v1');
  assert.equal(s.body['mode'], 'code-mixed');
  f.close();
});

test('translate uses fallback model without mode for unsupported language', async () => {
  const f = await fake([200]);
  const c = loadConfig({ SARVAM_API_KEY: 'k', SARVAM_TRANSLATE_URL: f.url });
  await translate(c, 'hello', 'en-IN', 'ur-IN');
  assert.equal(f.seen[0]!.body['model'], 'sarvam-translate:v1');
  assert.equal('mode' in f.seen[0]!.body, false);
  f.close();
});

test('translate retries once on 5xx, then throws with status and capped body', async () => {
  const f = await fake([503, 200]);
  const c = loadConfig({ SARVAM_API_KEY: 'k', SARVAM_TRANSLATE_URL: f.url });
  assert.equal((await translate(c, 'hi', 'en-IN', 'hi-IN')).text, 'नमस्ते');
  assert.equal(f.seen.length, 2);
  f.close();

  const g = await fake([500]);
  const c2 = loadConfig({ SARVAM_API_KEY: 'k', SARVAM_TRANSLATE_URL: g.url });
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
  const c = loadConfig({ SARVAM_API_KEY: 'k', SARVAM_TRANSLATE_URL: f.url });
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
  const c = loadConfig({ SARVAM_API_KEY: 'k', SARVAM_TRANSLATE_URL: f.url });
  await assert.rejects(translate(c, 'hi', 'en-IN', 'hi-IN'), /400/);
  assert.equal(f.seen.length, 1);
  f.close();
});
