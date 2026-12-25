import { LANGUAGES, languageLabel } from './languages.js';
import {
  AUTO_LANG,
  httpBase,
  isDevUser,
  loadSettings,
  relayUrlError,
  sameLanguage,
  saveSettings,
  type Settings,
  type SubtitleSize,
} from './settings.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const relayUrl = $<HTMLInputElement>('relayUrl');
const devUser = $<HTMLInputElement>('devUser');
const sourceLang = $<HTMLSelectElement>('sourceLang');
const targetLang = $<HTMLSelectElement>('targetLang');
const sameHint = $<HTMLParagraphElement>('sameHint');
const saved = $<HTMLParagraphElement>('saved');
const testBtn = $<HTMLButtonElement>('test');
const testResult = $<HTMLSpanElement>('testResult');
const sizes = [...document.querySelectorAll<HTMLInputElement>('input[name="subtitleSize"]')];

function addOption(select: HTMLSelectElement, value: string, text: string): void {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = text;
  select.append(o);
}

addOption(sourceLang, AUTO_LANG, 'Auto-detect');
for (const l of LANGUAGES) {
  addOption(sourceLang, l.code, languageLabel(l));
  addOption(targetLang, l.code, languageLabel(l));
}

function show(s: Settings): void {
  relayUrl.value = s.relayUrl;
  devUser.value = s.devUser;
  sourceLang.value = s.sourceLang;
  targetLang.value = s.targetLang;
  sameHint.hidden = !sameLanguage(s.sourceLang, s.targetLang);
  for (const r of sizes) r.checked = r.value === s.subtitleSize;
}

let savedTimer: ReturnType<typeof setTimeout> | undefined;
async function save(patch: Partial<Settings>): Promise<void> {
  await saveSettings(patch);
  saved.textContent = 'Saved';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (saved.textContent = ''), 1_500);
}

/** `problem` gives the reason a value is not valid, or null when it is. */
function textField(input: HTMLInputElement, problem: (v: string) => string | null, key: 'relayUrl' | 'devUser'): void {
  input.addEventListener('change', () => {
    const v = input.value.trim();
    const why = problem(v);
    input.setAttribute('aria-invalid', String(why !== null));
    if (why === null) void save({ [key]: v });
    else saved.textContent = `Not saved: ${why}`;
  });
}

textField(relayUrl, relayUrlError, 'relayUrl');
textField(devUser, (v) => (isDevUser(v) ? null : 'The dev user name may use letters, digits, - and _, up to 40.'), 'devUser');
sourceLang.addEventListener('change', () => void save({ sourceLang: sourceLang.value }));
targetLang.addEventListener('change', () => void save({ targetLang: targetLang.value }));
for (const r of sizes) r.addEventListener('change', () => r.checked && void save({ subtitleSize: r.value as SubtitleSize }));

testBtn.addEventListener('click', () => void testConnection());

/** Fetches `${relayUrl as http}/healthz`. Without host permissions the reply may be unreadable (CORS); answering at all
 * still means the relay is reachable. */
async function testConnection(): Promise<void> {
  const url = relayUrl.value.trim();
  const why = relayUrlError(url);
  if (why !== null) {
    testResult.textContent = why;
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
