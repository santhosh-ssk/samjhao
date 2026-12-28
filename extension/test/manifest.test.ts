import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// compiled tests run from extension/dist-test/test; `pnpm test` builds dist/ first
const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const m = JSON.parse(readFileSync(`${dist}manifest.json`, 'utf8'));

test('manifest fields', () => {
  assert.equal(m.manifest_version, 3);
  assert.equal(m.name, 'Samjhao');
  assert.equal(m.version, '0.1.0');
  assert.equal(m.minimum_chrome_version, '116');
  assert.deepEqual(
    [...m.permissions].sort(),
    ['activeTab', 'offscreen', 'scripting', 'sidePanel', 'storage', 'tabCapture'],
  );
  assert.equal(m.host_permissions, undefined);
  assert.equal(m.optional_host_permissions, undefined);
  assert.equal(m.web_accessible_resources, undefined);
  assert.equal(m.externally_connectable, undefined);
  assert.equal(m.action.default_popup, undefined);
  assert.ok(m.action.default_title);
  assert.equal(m.background.type, 'module');
  assert.deepEqual(m.content_scripts[0].matches, ['<all_urls>']);
  assert.equal(m.content_scripts[0].run_at, 'document_idle');
  assert.notEqual(m.content_scripts[0].all_frames, true);
  assert.equal(m.commands['toggle-capture'].suggested_key.default, 'Alt+Shift+S');
});

test('every file the manifest names exists in dist/', () => {
  const files = [
    m.background.service_worker,
    m.side_panel.default_path,
    m.options_page,
    ...Object.values(m.icons),
    ...Object.values(m.action.default_icon),
    ...m.content_scripts.flatMap((c: { js: string[] }) => c.js),
  ] as string[];
  for (const f of files) assert.ok(existsSync(`${dist}${f}`), f);
  for (const f of ['offscreen.html', 'offscreen.js', 'pcm-worklet.js', 'options.js', 'sidepanel.js', 'mic.html', 'mic.js']) {
    assert.ok(existsSync(`${dist}${f}`), f);
  }
});

test('icons are PNG files', () => {
  for (const f of Object.values(m.icons) as string[]) {
    const b = readFileSync(`${dist}${f}`);
    assert.deepEqual([...b.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], f);
  }
});

test('the content script and worklet are self-contained (no imports)', () => {
  for (const f of ['content.js', 'pcm-worklet.js']) {
    const js = readFileSync(`${dist}${f}`, 'utf8');
    assert.ok(!/^\s*import[\s{*]/m.test(js) && !/\bimport\(/.test(js), f);
  }
});

test('the in-page UI uses no custom element name (a page could define it first)', () => {
  const js = readFileSync(`${dist}content.js`, 'utf8');
  assert.ok(!/samjhao-ui/.test(js));
  assert.ok(!/createElement\(\s*["'][a-z]+-[a-z-]*["']/.test(js), 'content.js creates a custom element');
});

test('the built extension names no model id and no Sarvam host', () => {
  for (const f of readdirSync(dist).filter((n) => n.endsWith('.js') || n.endsWith('.html') || n.endsWith('.json'))) {
    const text = readFileSync(`${dist}${f}`, 'utf8');
    assert.ok(!/\b[a-z][a-z-]*:v\d+\b/.test(text), `${f} contains something shaped like a model id`);
    assert.ok(!/sarvam\.ai/i.test(text), `${f} names a Sarvam host`);
  }
});
