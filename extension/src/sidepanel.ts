// Side view: Start/Stop and the status for the active tab of this window, then the Settings, Sketch, Transcript,
// Explain and Quiz tabs (Sketch, Explain and Quiz are placeholders). Settings are saved at once; the service worker
// applies them to a live session. The Transcript tab shows the list the service worker keeps in storage.session.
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
  type AudioMode,
  type Settings,
  type SubtitleSize,
} from './settings.js';
import { TIMING_KEY, delayLine, parseTimings, type SentenceTiming } from './timing.js';
import { TRANSCRIPT_KEY, atBottom, parseTranscript, transcriptText, type Transcript } from './transcript.js';
import { VOICES_KEY, parseVoiceList, voiceDropdown, type VoiceList } from './voices.js';
import { VOICE_STATS_KEY, parseVoiceStats, voiceStatsDetail, voiceStatsLine, type VoiceStats } from './voice-stats.js';

const VOLUME_SAVE_MS = 100;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const actionBtn = $<HTMLButtonElement>('action');
const statusLine = $<HTMLParagraphElement>('status');
const remainingLine = $<HTMLParagraphElement>('remaining');
const delayText = $<HTMLParagraphElement>('delay');
const voiceStatsText = $<HTMLParagraphElement>('voiceStats');
const sourceLang = $<HTMLSelectElement>('sourceLang');
const targetLang = $<HTMLSelectElement>('targetLang');
const sameHint = $<HTMLParagraphElement>('sameHint');
const volume = $<HTMLInputElement>('volume');
const volumeOut = $<HTMLOutputElement>('volumeOut');
const sizeBtns = [...document.querySelectorAll<HTMLButtonElement>('button[data-size]')];
const audioBtns = [...document.querySelectorAll<HTMLButtonElement>('button[data-audio]')];
const showSubtitles = $<HTMLInputElement>('showSubtitles');
const voiceRow = $<HTMLLabelElement>('voiceRow');
const voiceSpeaker = $<HTMLSelectElement>('voiceSpeaker');
const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

let session: Session = parseSession(undefined);
let activeTabId: number | null = null;
let timings: SentenceTiming[] = [];
let voiceStats: VoiceStats | null = null;
let voiceList: VoiceList | null = null;
let shownSettings: Settings = mergeSettings(undefined);

// ---- header: status and Start/Stop ----

function render(): void {
  const v = panelView(session, activeTabId);
  statusLine.textContent = v.status;
  const delay = session.state === 'live' ? delayLine(timings) : null;
  delayText.textContent = delay ?? '';
  delayText.hidden = delay === null;
  const stats = session.state === 'live' ? voiceStats : null;
  voiceStatsText.textContent = stats ? voiceStatsLine(stats) : '';
  voiceStatsText.title = stats ? voiceStatsDetail(stats) : '';
  voiceStatsText.hidden = stats === null;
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
void chrome.storage.session.get([SESSION_KEY, TIMING_KEY, VOICE_STATS_KEY]).then((got) => {
  session = parseSession(got[SESSION_KEY]);
  timings = parseTimings(got[TIMING_KEY]);
  voiceStats = parseVoiceStats(got[VOICE_STATS_KEY]);
  render();
});
void chrome.storage.session.get(VOICES_KEY).then((got) => {
  voiceList = parseVoiceList(got[VOICES_KEY]);
  showVoices(shownSettings);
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

/** The Voice dropdown: only with "Translated voice"; the labels are set with textContent only. */
function showVoices(s: Settings): void {
  voiceRow.hidden = s.audioMode !== 'translated';
  const d = voiceDropdown(voiceList, s.voiceSpeaker);
  voiceSpeaker.replaceChildren();
  for (const o of d.options) addOption(voiceSpeaker, o.value, o.label);
  voiceSpeaker.value = d.value;
  voiceSpeaker.disabled = d.disabled;
}

function show(s: Settings): void {
  shownSettings = s;
  showVoices(s);
  sourceLang.value = s.sourceLang;
  targetLang.value = s.targetLang;
  sameHint.hidden = !sameLanguage(s.sourceLang, s.targetLang);
  for (const b of sizeBtns) b.setAttribute('aria-pressed', String(b.dataset.size === s.subtitleSize));
  for (const b of audioBtns) b.setAttribute('aria-pressed', String(b.dataset.audio === s.audioMode));
  showSubtitles.checked = s.showSubtitles;
  const pct = String(Math.round(s.originalVolume * 100));
  // do not move the slider under the user's pointer while it is being moved
  if (document.activeElement !== volume) volume.value = pct;
  volumeOut.textContent = `${pct}%`;
}

const save = (patch: Partial<Settings>): void => void saveSettings(patch).then(show);

sourceLang.addEventListener('change', () => save({ sourceLang: sourceLang.value }));
targetLang.addEventListener('change', () => save({ targetLang: targetLang.value }));
for (const b of sizeBtns) b.addEventListener('click', () => save({ subtitleSize: b.dataset.size as SubtitleSize }));
for (const b of audioBtns) b.addEventListener('click', () => save({ audioMode: b.dataset.audio as AudioMode }));
voiceSpeaker.addEventListener('change', () => save({ voiceSpeaker: voiceSpeaker.value }));
showSubtitles.addEventListener('change', () => save({ showSubtitles: showSubtitles.checked }));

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
  if (area === 'session' && changes[TIMING_KEY]) {
    timings = parseTimings(changes[TIMING_KEY].newValue);
    render();
  }
  if (area === 'session' && changes[VOICE_STATS_KEY]) {
    voiceStats = parseVoiceStats(changes[VOICE_STATS_KEY].newValue);
    render();
  }
  if (area === 'session' && changes[VOICES_KEY]) {
    voiceList = parseVoiceList(changes[VOICES_KEY].newValue);
    showVoices(shownSettings);
  }
  if (area === 'session' && changes[TRANSCRIPT_KEY]) showTranscript(parseTranscript(changes[TRANSCRIPT_KEY].newValue));
});

// ---- transcript (text is set with textContent only) ----

const tList = $<HTMLDivElement>('tList');
const tEmpty = $<HTMLParagraphElement>('tEmpty');
const tJump = $<HTMLButtonElement>('tJump');
const tCopy = $<HTMLButtonElement>('tCopy');
const tClear = $<HTMLButtonElement>('tClear');

let transcript: Transcript = parseTranscript(undefined);
/** The list follows the newest line until the user scrolls up. */
let following = true;

function line(cls: string, text: string): HTMLDivElement {
  const d = document.createElement('div');
  d.className = cls;
  d.dir = 'auto';
  d.textContent = text;
  return d;
}

function showTranscript(t: Transcript): void {
  transcript = t;
  const items = t.entries.map((e) => {
    const item = document.createElement('div');
    if (e.translated === null) item.append(line('t-main', e.source));
    else item.append(line('t-orig', e.source), line('t-main', e.translated));
    return item;
  });
  tList.replaceChildren(...items);
  tList.hidden = items.length === 0;
  tEmpty.hidden = items.length > 0;
  if (following) tList.scrollTop = tList.scrollHeight;
  tJump.hidden = following || items.length === 0;
}

tList.addEventListener('scroll', () => {
  following = atBottom(tList.scrollTop, tList.clientHeight, tList.scrollHeight);
  tJump.hidden = following;
});
tJump.addEventListener('click', () => {
  following = true;
  tList.scrollTop = tList.scrollHeight;
  tJump.hidden = true;
});
tClear.addEventListener('click', () => send({ to: 'background', type: 'clearTranscript' }));

let copyTimer: ReturnType<typeof setTimeout> | undefined;
tCopy.addEventListener('click', () => {
  const done = (label: string): void => {
    tCopy.textContent = label;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (tCopy.textContent = 'Copy'), 1500);
  };
  navigator.clipboard.writeText(transcriptText(transcript)).then(
    () => done('Copied'),
    () => done('Copy failed'),
  );
});

void chrome.storage.session.get(TRANSCRIPT_KEY).then((got) => showTranscript(parseTranscript(got[TRANSCRIPT_KEY])));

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
  // a list drawn while its tab was hidden has no size: follow the newest line once it is shown
  if (tab.id === 'tab-transcript' && following) tList.scrollTop = tList.scrollHeight;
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
