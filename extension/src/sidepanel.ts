// Side view: Start/Stop and the status for the active tab of this window, then the Settings, Sketch, Transcript,
// Explain and Quiz tabs (all but Settings are placeholders). Settings are saved at once; the service worker applies
// them to a live session.
import { LANGUAGES, languageLabel } from './languages.js';
import { SESSION_KEY, type Session, type ToBackground } from './messages.js';
import { panelView, parseSession } from './panel-view.js';
import {
  AUTO_LANG,
  SETTINGS_KEY,
  loadSettings,
  mergeSettings,
  sameLanguage,
  saveSettings,
  type Settings,
  type SubtitleSize,
} from './settings.js';

const VOLUME_SAVE_MS = 100;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const actionBtn = $<HTMLButtonElement>('action');
const statusLine = $<HTMLParagraphElement>('status');
const remainingLine = $<HTMLParagraphElement>('remaining');
const sourceLang = $<HTMLSelectElement>('sourceLang');
const targetLang = $<HTMLSelectElement>('targetLang');
const sameHint = $<HTMLParagraphElement>('sameHint');
const volume = $<HTMLInputElement>('volume');
const volumeOut = $<HTMLOutputElement>('volumeOut');
const sizeBtns = [...document.querySelectorAll<HTMLButtonElement>('button[data-size]')];
const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

let session: Session = parseSession(undefined);
let activeTabId: number | null = null;

// ---- header: status and Start/Stop ----

function render(): void {
  const v = panelView(session, activeTabId);
  statusLine.textContent = v.status;
  remainingLine.textContent = v.remaining ?? '';
  remainingLine.hidden = v.remaining === null;
  actionBtn.textContent = v.action === 'stop' ? 'Stop' : 'Start';
  actionBtn.classList.toggle('stop', v.action === 'stop');
  actionBtn.setAttribute('aria-label', v.action === 'stop' ? 'Stop subtitles' : 'Start subtitles on this tab');
  actionBtn.disabled = !v.enabled;
}

async function queryActiveTab(): Promise<void> {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = t?.id ?? null;
  render();
}

function send(msg: ToBackground): void {
  chrome.runtime.sendMessage(msg).catch(() => undefined);
}

actionBtn.addEventListener('click', () => {
  void queryActiveTab().then(() => {
    const v = panelView(session, activeTabId);
    if (v.action === 'stop') send({ to: 'background', type: 'stop' });
    else if (activeTabId !== null) send({ to: 'background', type: 'start', tabId: activeTabId });
  });
});

chrome.tabs.onActivated.addListener(() => void queryActiveTab());
void chrome.storage.session.get(SESSION_KEY).then((got) => {
  session = parseSession(got[SESSION_KEY]);
  render();
});

// ---- settings ----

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
  sourceLang.value = s.sourceLang;
  targetLang.value = s.targetLang;
  sameHint.hidden = !sameLanguage(s.sourceLang, s.targetLang);
  for (const b of sizeBtns) b.setAttribute('aria-pressed', String(b.dataset.size === s.subtitleSize));
  const pct = String(Math.round(s.originalVolume * 100));
  // do not move the slider under the user's pointer while it is being moved
  if (document.activeElement !== volume) volume.value = pct;
  volumeOut.textContent = `${pct}%`;
}

const save = (patch: Partial<Settings>): void => void saveSettings(patch).then(show);

sourceLang.addEventListener('change', () => save({ sourceLang: sourceLang.value }));
targetLang.addEventListener('change', () => save({ targetLang: targetLang.value }));
for (const b of sizeBtns) b.addEventListener('click', () => save({ subtitleSize: b.dataset.size as SubtitleSize }));

// the slider fires on every step: saved at most every 100 ms, and once more when it is let go
let volumeTimer: ReturnType<typeof setTimeout> | undefined;
const saveVolume = (): void => {
  clearTimeout(volumeTimer);
  volumeTimer = undefined;
  save({ originalVolume: Number(volume.value) / 100 });
};
volume.addEventListener('input', () => {
  volumeOut.textContent = `${volume.value}%`;
  volumeTimer ??= setTimeout(saveVolume, VOLUME_SAVE_MS);
});
volume.addEventListener('change', saveVolume);

$<HTMLAnchorElement>('options').addEventListener('click', (e) => {
  e.preventDefault();
  void chrome.runtime.openOptionsPage();
});

void loadSettings().then(show);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SETTINGS_KEY]) show(mergeSettings(changes[SETTINGS_KEY].newValue));
  if (area === 'session' && changes[SESSION_KEY]) {
    session = parseSession(changes[SESSION_KEY].newValue);
    render();
  }
});

// ---- tabs (ARIA tabs: arrow keys, Home and End move and select) ----

function select(tab: HTMLButtonElement, focus: boolean): void {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(t.getAttribute('aria-controls') ?? '');
    if (panel) panel.hidden = !selected;
  }
  if (focus) tab.focus();
}

for (const t of tabs) {
  t.addEventListener('click', () => select(t, false));
  t.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(t);
    const next =
      e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length]
      : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length]
      : e.key === 'Home' ? tabs[0]
      : e.key === 'End' ? tabs[tabs.length - 1]
      : undefined;
    if (!next) return;
    e.preventDefault();
    select(next, true);
  });
}

void queryActiveTab();
