import { LANGUAGES, languageLabel } from './languages.js';
import { httpBase, isDevUser, isRelayUrl, loadSettings, saveSettings, type Settings, type SubtitleSize } from './settings.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const relayUrl = $<HTMLInputElement>('relayUrl');
const devUser = $<HTMLInputElement>('devUser');
const targetLang = $<HTMLSelectElement>('targetLang');
const saved = $<HTMLParagraphElement>('saved');
const testBtn = $<HTMLButtonElement>('test');
const testResult = $<HTMLSpanElement>('testResult');
const sizes = [...document.querySelectorAll<HTMLInputElement>('input[name="subtitleSize"]')];

for (const l of LANGUAGES) {
  const o = document.createElement('option');
  o.value = l.code;
  o.textContent = languageLabel(l);
  targetLang.append(o);
}

function show(s: Settings): void {
  relayUrl.value = s.relayUrl;
  devUser.value = s.devUser;
  targetLang.value = s.targetLang;
  for (const r of sizes) r.checked = r.value === s.subtitleSize;
}

let savedTimer: ReturnType<typeof setTimeout> | undefined;
async function save(patch: Partial<Settings>): Promise<void> {
  await saveSettings(patch);
  saved.textContent = 'Saved';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (saved.textContent = ''), 1_500);
}

function textField(input: HTMLInputElement, valid: (v: string) => boolean, key: 'relayUrl' | 'devUser'): void {
  input.addEventListener('change', () => {
    const v = input.value.trim();
    const ok = valid(v);
    input.setAttribute('aria-invalid', String(!ok));
    if (ok) void save({ [key]: v });
    else saved.textContent = 'Not saved: check the highlighted field';
  });
}

textField(relayUrl, isRelayUrl, 'relayUrl');
textField(devUser, isDevUser, 'devUser');
targetLang.addEventListener('change', () => void save({ targetLang: targetLang.value }));
for (const r of sizes) r.addEventListener('change', () => r.checked && void save({ subtitleSize: r.value as SubtitleSize }));

testBtn.addEventListener('click', () => void testConnection());

/** Fetches `${relayUrl as http}/healthz`. Without host permissions the reply may be unreadable (CORS); answering at all
 * still means the relay is reachable. */
async function testConnection(): Promise<void> {
  const url = relayUrl.value.trim();
  if (!isRelayUrl(url)) {
    testResult.textContent = 'Enter a ws:// or wss:// URL first';
    return;
  }
  const health = `${httpBase(url)}/healthz`;
  testResult.textContent = 'Testing…';
  testBtn.disabled = true;
  try {
    try {
      const res = await fetch(health, { cache: 'no-store', signal: AbortSignal.timeout(5_000) });
      const body = (await res.json()) as { ok?: unknown };
      testResult.textContent = res.ok && body.ok === true ? 'Reachable ✓' : `Answered, but not as expected (HTTP ${res.status})`;
    } catch {
      await fetch(health, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(5_000) });
      testResult.textContent = 'Reachable ✓';
    }
  } catch {
    testResult.textContent = 'Not reachable — is the relay running?';
  } finally {
    testBtn.disabled = false;
  }
}

void loadSettings().then(show);
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === 'local') void loadSettings().then(show);
});
