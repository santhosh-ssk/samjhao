// Side view: Start/Stop and the status for the active tab of this window, then the Settings, Sketch, Transcript,
// Explain, Quiz and History tabs (Sketch and Quiz are placeholders; Explain is explain-tab.ts). Settings are saved at once; the service
// worker applies them to a live session. The Transcript tab shows the current video's stored transcript (IndexedDB),
// or, with "Remember" off, the list the service worker keeps in storage.session. Stored text is set with textContent
// only; the only URLs made from stored data are object URLs of frames the extension stored itself.
import { HISTORY_KEY, HISTORY_REV_KEY, parseHistoryState } from './history-state.js';
import { exportDoc, exportName, formatTime, historyText, timeline, type ExportedFrame, type FrameRow, type SentenceRow, type VideoRecord } from './history.js';
import { idbBackend } from './history-idb.js';
import { coverageLine, historyReader } from './history-read.js';
import { initExplainTab } from './explain-tab.js';
import { LANGUAGES, languageLabel, languageName } from './languages.js';
import { videoKeyOf } from './video-key.js';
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
const remember = $<HTMLInputElement>('remember');
const keepFrames = $<HTMLInputElement>('keepFrames');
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
  const rememberChanged = s.remember !== shownSettings.remember;
  const targetChanged = s.targetLang !== shownSettings.targetLang;
  shownSettings = s;
  remember.checked = s.remember;
  keepFrames.checked = s.keepFrames;
  keepFrames.disabled = !s.remember;
  if (rememberChanged) refreshTranscript();
  if (targetChanged || rememberChanged) refreshHistory();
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
remember.addEventListener('change', () => save({ remember: remember.checked }));
keepFrames.addEventListener('change', () => save({ keepFrames: keepFrames.checked }));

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
  if (area === 'session' && changes[TRANSCRIPT_KEY]) {
    transcript = parseTranscript(changes[TRANSCRIPT_KEY].newValue);
    if (!useStored()) showSession();
    explainTab.refresh();
  }
  if (area === 'session' && changes[HISTORY_KEY]) {
    // follows the video being watched; a video picked with "View" stays until another one is watched
    const h = parseHistoryState(changes[HISTORY_KEY].newValue);
    const key = h.page?.key ?? null;
    if (h.sessionId !== null && h.incognito && !viewedByChoice && viewedKey !== null) {
      // a session in an incognito tab is not remembered: its list is shown, as with "Remember" off
      currentKey = null;
      viewedKey = null;
      refreshTranscript();
    } else if (key !== null && key !== currentKey) {
      currentKey = key;
      viewKey(key, false);
    }
  }
  if (area === 'session' && changes[HISTORY_REV_KEY]) {
    const rev = changes[HISTORY_REV_KEY].newValue as { key?: unknown } | undefined;
    if (rev?.key === '*' || rev?.key === viewedKey) scheduleTranscript();
    scheduleHistory();
    explainTab.refresh();
  }
});

// ---- transcript (text is set with textContent only) ----

const tList = $<HTMLDivElement>('tList');
const tEmpty = $<HTMLParagraphElement>('tEmpty');
const tJump = $<HTMLButtonElement>('tJump');
const tCopy = $<HTMLButtonElement>('tCopy');
const tExport = $<HTMLButtonElement>('tExport');
const tExportFrames = $<HTMLButtonElement>('tExportFrames');
const tClear = $<HTMLButtonElement>('tClear');
const tVideo = $<HTMLParagraphElement>('tVideo');

const reader = historyReader(idbBackend);
const RELOAD_MS = 250;

let transcript: Transcript = parseTranscript(undefined);
/** The list follows the newest line until the user scrolls up. */
let following = true;
/** The video of the latest session (from storage.session), and the one the Transcript tab shows. */
let currentKey: string | null = null;
let viewedKey: string | null = null;
/** Chosen with "View": shown even with "Remember" off. */
let viewedByChoice = false;
let stored: { video: VideoRecord | null; sentences: SentenceRow[] } = { video: null, sentences: [] };

/** Object URLs of the shown frames, by sequence number; made when a thumbnail comes into view. */
const frameUrls = new Map<number, string>();
const frameBlobs = new Map<number, Blob>();
const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const img = e.target as HTMLImageElement;
    thumbObserver.unobserve(img);
    const seq = Number(img.dataset.seq);
    const blob = frameBlobs.get(seq);
    if (!blob) continue;
    let url = frameUrls.get(seq);
    if (url === undefined) {
      url = URL.createObjectURL(blob);
      frameUrls.set(seq, url);
    }
    img.src = url;
  }
});

/** Revokes the object URLs of frames that are no longer shown (all of them when `keep` is empty). */
function releaseFrames(keep: ReadonlySet<number>): void {
  for (const [seq, url] of frameUrls) {
    if (keep.has(seq)) continue;
    URL.revokeObjectURL(url);
    frameUrls.delete(seq);
  }
  for (const seq of frameBlobs.keys()) if (!keep.has(seq)) frameBlobs.delete(seq);
}

const useStored = (): boolean => viewedKey !== null && (shownSettings.remember || viewedByChoice);

function line(cls: string, text: string): HTMLDivElement {
  const d = document.createElement('div');
  d.className = cls;
  d.dir = 'auto';
  d.textContent = text;
  return d;
}

function showItems(items: HTMLElement[]): void {
  // thumbnails of the list being replaced are not watched any more
  thumbObserver.disconnect();
  for (const img of items.flatMap((i) => [...i.querySelectorAll<HTMLImageElement>('img[data-pending]')])) {
    delete img.dataset.pending;
    thumbObserver.observe(img);
  }
  tList.replaceChildren(...items);
  tList.hidden = items.length === 0;
  tEmpty.hidden = items.length > 0;
  if (following) tList.scrollTop = tList.scrollHeight;
  tJump.hidden = following || items.length === 0;
}

function showVideoLine(v: VideoRecord | null): void {
  tVideo.textContent = v ? `${v.title || v.url} · ${v.site}` : '';
  tVideo.hidden = v === null;
  tExport.disabled = tExportFrames.disabled = v === null;
}

/** This session's sentences only (with "Remember" off), as before. */
function showSession(): void {
  releaseFrames(new Set());
  showVideoLine(null);
  showItems(
    transcript.entries.map((e) => {
      const item = document.createElement('div');
      if (e.translated === null) item.append(line('t-main', e.source));
      else item.append(line('t-orig', e.source), line('t-main', e.translated));
      return item;
    }),
  );
}

function showStored(video: VideoRecord | null, sentences: SentenceRow[], frames: FrameRow[]): void {
  stored = { video, sentences };
  const keep = new Set(frames.map((f) => f.seq));
  releaseFrames(keep);
  for (const f of frames) frameBlobs.set(f.seq, f.blob);
  showVideoLine(video);
  showItems(
    timeline(sentences, frames).map((i) => {
      const item = document.createElement('div');
      const time = line('t-time', formatTime(i.row.videoSec));
      if (i.kind === 'frame') {
        item.className = 't-frame';
        const img = document.createElement('img');
        img.alt = `Key frame at ${formatTime(i.row.videoSec)}`;
        img.width = 120;
        img.dataset.seq = String(i.row.seq);
        const url = frameUrls.get(i.row.seq);
        if (url !== undefined) img.src = url;
        else img.dataset.pending = '1'; // observed once in the list (showItems)
        item.append(time, img);
      } else if (i.row.translated === null) item.append(time, line('t-main', i.row.source));
      else item.append(time, line('t-orig', i.row.source), line('t-main', i.row.translated));
      return item;
    }),
  );
}

let transcriptLoad = 0;
function refreshTranscript(): void {
  if (!useStored()) {
    // a stored-transcript load still running (for example when "Remember" was just turned off) is not shown
    transcriptLoad++;
    stored = { video: null, sentences: [] };
    showSession();
    return;
  }
  const key = viewedKey as string;
  const n = ++transcriptLoad;
  void Promise.all([reader.getVideo(key), reader.getSentences(key), reader.getFrames(key)]).then(
    ([video, sentences, frames]) => {
      if (n === transcriptLoad) showStored(video, sentences, frames);
    },
    () => {
      if (n === transcriptLoad) showStored(null, [], []);
    },
  );
}

let transcriptTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleTranscript(): void {
  transcriptTimer ??= setTimeout(() => {
    transcriptTimer = undefined;
    refreshTranscript();
  }, RELOAD_MS);
}

/** Shows `key` in the Transcript tab; `byChoice` from the History tab's "View". */
function viewKey(key: string, byChoice: boolean): void {
  if (key !== viewedKey) {
    releaseFrames(new Set());
    following = true;
  }
  viewedKey = key;
  viewedByChoice = byChoice;
  refreshTranscript();
}

function download(name: string, doc: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const dataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

async function exportVideo(withFrames: boolean): Promise<void> {
  const key = viewedKey;
  if (key === null) return;
  const video = await reader.getVideo(key);
  if (!video) return;
  const sentences = await reader.getSentences(key);
  let frames: ExportedFrame[] | null = null;
  if (withFrames) {
    frames = [];
    for (const f of await reader.getFrames(key)) {
      frames.push({ videoSec: f.videoSec, wallTime: f.wallTime, width: f.width, height: f.height, dataUrl: await dataUrl(f.blob) });
    }
  }
  download(exportName(key, withFrames), exportDoc(video, sentences, frames, Date.now()));
}

tExport.addEventListener('click', () => void exportVideo(false).catch(() => undefined));
tExportFrames.addEventListener('click', () => void exportVideo(true).catch(() => undefined));

/**
 * A two-step button: the first press arms it ("Sure? <label>") for 4 s, the second does it. Used for every delete.
 */
function confirmButton(b: HTMLButtonElement, label: string, action: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disarm = (): void => {
    clearTimeout(timer);
    timer = undefined;
    b.textContent = label;
    b.classList.remove('armed');
  };
  b.textContent = label;
  b.addEventListener('click', () => {
    if (timer === undefined) {
      b.textContent = `Sure? ${label}`;
      b.classList.add('armed');
      timer = setTimeout(disarm, 4_000);
      return;
    }
    disarm();
    action();
  });
  b.addEventListener('blur', disarm);
}

function deleteVideo(key: string): void {
  send({ to: 'background', type: 'deleteVideo', key });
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
// clears this session's list, and the stored record of the video shown
confirmButton(tClear, 'Clear this video', () => {
  // the live list belongs to the current video: a past one opened with "View" leaves it alone
  if (!useStored() || viewedKey === currentKey) send({ to: 'background', type: 'clearTranscript' });
  if (useStored() && viewedKey !== null) deleteVideo(viewedKey);
});

let copyTimer: ReturnType<typeof setTimeout> | undefined;
tCopy.addEventListener('click', () => {
  const done = (label: string): void => {
    tCopy.textContent = label;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (tCopy.textContent = 'Copy'), 1500);
  };
  const text = useStored() ? historyText(stored.sentences) : transcriptText(transcript);
  navigator.clipboard.writeText(text).then(
    () => done('Copied'),
    () => done('Copy failed'),
  );
});

void chrome.storage.session.get([TRANSCRIPT_KEY, HISTORY_KEY]).then((got) => {
  transcript = parseTranscript(got[TRANSCRIPT_KEY]);
  currentKey = parseHistoryState(got[HISTORY_KEY]).page?.key ?? null;
  if (currentKey !== null && viewedKey === null) viewKey(currentKey, false);
  else refreshTranscript();
  explainTab.refresh();
});

// ---- history: the stored videos, newest first (text with textContent only) ----

const hList = $<HTMLUListElement>('hList');
const hEmpty = $<HTMLParagraphElement>('hEmpty');
const hDeleteAll = $<HTMLButtonElement>('hDeleteAll');

const historyVisible = (): boolean => !$<HTMLElement>('panel-history').hidden;

function button(label: string, cls = 'choice'): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = label;
  return b;
}

function historyItem(v: VideoRecord): HTMLLIElement {
  const li = document.createElement('li');
  const title = line('h-title', v.title || v.url);
  const date = new Date(v.lastSeen).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const meta = line('muted', `${v.site} · ${date}`);
  const langs = v.targets.map(languageName).join(', ');
  const counts = line(
    'muted',
    `${v.sentences} sentence${v.sentences === 1 ? '' : 's'} · ${v.frames} frame${v.frames === 1 ? '' : 's'}${langs ? ` · ${langs}` : ''}`,
  );
  const covered = line('muted', '');
  covered.hidden = true;
  const target = shownSettings.targetLang;
  void reader.coverage(v.key, target).then(
    (ranges) => {
      if (ranges.length === 0) return;
      covered.textContent = `${languageName(target)} subtitles stored for ${coverageLine(ranges, v.durationSec)}`;
      covered.hidden = false;
    },
    () => undefined,
  );
  const actions = document.createElement('div');
  actions.className = 'row';
  const open = button('Open');
  // only a web link the extension itself stored is opened, in a new tab
  const link = videoKeyOf(v.url);
  open.disabled = link === null;
  open.addEventListener('click', () => {
    if (link) void chrome.tabs.create({ url: link.url });
  });
  const view = button('View');
  view.addEventListener('click', () => {
    viewKey(v.key, true);
    const tab = tabs.find((t) => t.id === 'tab-transcript');
    if (tab) select(tab, true);
  });
  const del = button('Delete', 'choice danger');
  confirmButton(del, 'Delete', () => deleteVideo(v.key));
  actions.append(open, view, del);
  li.append(title, meta, counts, covered, actions);
  return li;
}

let historyLoad = 0;
function refreshHistory(): void {
  if (!historyVisible()) return;
  const n = ++historyLoad;
  void reader.listVideos().then(
    (videos) => {
      if (n !== historyLoad) return;
      hList.replaceChildren(...videos.map(historyItem));
      hList.hidden = videos.length === 0;
      hEmpty.hidden = videos.length > 0;
      hDeleteAll.hidden = videos.length === 0;
    },
    () => undefined,
  );
}

let historyTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleHistory(): void {
  if (!historyVisible()) return;
  historyTimer ??= setTimeout(() => {
    historyTimer = undefined;
    refreshHistory();
  }, RELOAD_MS * 4);
}

confirmButton(hDeleteAll, 'Delete all', () => send({ to: 'background', type: 'deleteAllVideos' }));

// ---- explain: the voice call and its chalk board (explain-tab.ts) ----

const explainTab = initExplainTab({
  activeTabId: async () => {
    await queryActiveTab();
    return activeTabId;
  },
  currentKey: () => currentKey,
  transcript: () => transcript,
  reader,
});

// ---- tabs (ARIA tabs: arrow keys, Home and End move and select) ----

function select(tab: HTMLButtonElement, focus: boolean): void {
  // leaving the Explain tab ends its call
  if (tab.id !== 'tab-explain' && !$<HTMLElement>('panel-explain').hidden) explainTab.leave();
  if (tab.id === 'tab-explain') explainTab.refresh();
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
  if (tab.id === 'tab-history') refreshHistory();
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
