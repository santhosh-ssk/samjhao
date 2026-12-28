// Service worker: starts and stops sessions, keeps their state in chrome.storage.session (the worker may be
// suspended at any time), and relays the offscreen document's events to the session's tab.
import { MIN_GAP_MS } from './frame-keep.js';
import { acceptMessage, isCurrentSession, mayRecord, parseFrame, parseVideoTime } from './guard.js';
import {
  EMPTY_HISTORY_STATE,
  HISTORY_KEY,
  HISTORY_REV_KEY,
  addPending,
  addSample,
  mayCreateRecord,
  nextPage,
  noteCreated,
  pageChanged,
  parseHistoryState,
  reportedPage,
  sentenceStamp,
  storesHistory,
  takePending,
  type HistoryState,
} from './history-state.js';
import { contextSource } from './explain-source.js';
import { HistoryStore, startFromHeard } from './history.js';
import { idbBackend } from './history-idb.js';
import {
  IDLE_SESSION,
  LOCAL_CODES,
  SESSION_KEY,
  isMessageTo,
  parseContentVideoReply,
  type ForwardedRelayEvent,
  type VideoAction,
  type VideoControlReply,
  type RelayFinal,
  type Session,
  type StateReply,
  type ToBackground,
  type ToContent,
  type ToOffscreen,
} from './messages.js';
import { SETTINGS_KEY, loadSettings, mergeSettings, saveSettings, type Settings } from './settings.js';
import { MAX_URL_CHARS } from './video-key.js';
import { VOICES_KEY, parseVoiceList, voiceMissing, type VoiceList } from './voices.js';
import {
  TRANSCRIPT_KEY,
  addFinal,
  clearEntries,
  emptyTranscript,
  onReady,
  parseTranscript,
  type Transcript,
} from './transcript.js';
import { TIMING_KEY, addTiming, parseTiming, parseTimings } from './timing.js';
import { VOICE_STATS_KEY, parseVoiceStats } from './voice-stats.js';

const OFFSCREEN_URL = 'offscreen.html';
/** Relay events a tab may see; speech (`audio`, `audio_start`, `audio_end`) and `timing` never go to a page. */
const FORWARDED_TYPES: ReadonlySet<string> = new Set<ForwardedRelayEvent['type']>([
  'ready',
  'partial',
  'final',
  'usage',
  'error',
]);
const PING_MS = 1_000;
/** `videoTime` reports closer together than this are dropped. */
const MIN_REPORT_MS = 200;

/**
 * The stored session also remembers the page origin, so a cross-origin navigation can end it, the session id the
 * offscreen document echoes in every message, and the tab its transcript lines were heard in (`tabId` may name
 * another tab after a failed start there). None of them is sent to a tab.
 */
interface Stored extends Session {
  origin: string | null;
  sessionId: string | null;
  linesTabId: number | null;
}

const IDLE: Stored = { ...IDLE_SESSION, origin: null, sessionId: null, linesTabId: null };

let cached: Stored | null = null;
let chain: Promise<unknown> = Promise.resolve();

/** Start, stop and state changes run one at a time. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn);
  chain = p.catch(() => undefined);
  return p;
}

const isActive = (s: Session): boolean => s.state === 'starting' || s.state === 'live';

function publicSession(s: Stored): Session {
  return {
    state: s.state,
    tabId: s.tabId,
    sourceLang: s.sourceLang,
    targetLang: s.targetLang,
    code: s.code,
    detected: s.detected,
    remainingSeconds: s.remainingSeconds,
    notice: s.notice,
    voiceRequested: s.voiceRequested,
    voice: s.voice,
    voiceFellBack: s.voiceFellBack,
  };
}

// ---- transcript: sentences of the current session, for extension pages only (storage.session is not open to
// content scripts) ----

let transcript: Transcript | null = null;

async function getTranscript(): Promise<Transcript> {
  if (transcript) return transcript;
  const got = await chrome.storage.session.get(TRANSCRIPT_KEY);
  transcript = parseTranscript(got[TRANSCRIPT_KEY]);
  return transcript;
}

async function setTranscript(next: Transcript): Promise<void> {
  transcript = next;
  await chrome.storage.session.set({ [TRANSCRIPT_KEY]: next });
}

// ---- history: each video's transcript and key frames in the extension's IndexedDB (never sent anywhere). Each
// sentence is written when it arrives; the state needed between wake-ups is in storage.session ----

const history = new HistoryStore(idbBackend);
let historyState: HistoryState | null = null;
let settingsCache: Settings | null = null;

async function currentSettings(): Promise<Settings> {
  settingsCache ??= await loadSettings();
  return settingsCache;
}

async function getHistory(): Promise<HistoryState> {
  if (historyState) return historyState;
  historyState = parseHistoryState((await chrome.storage.session.get(HISTORY_KEY))[HISTORY_KEY]);
  return historyState;
}

async function setHistory(patch: Partial<HistoryState>): Promise<HistoryState> {
  const next: HistoryState = { ...(await getHistory()), ...patch };
  historyState = next;
  await chrome.storage.session.set({ [HISTORY_KEY]: next });
  return next;
}

/** Tells the side view that `key` changed (`*`: all). */
function historyChanged(key: string): void {
  void chrome.storage.session.set({ [HISTORY_REV_KEY]: { key, n: Date.now() } }).catch(() => undefined);
}

function logHistoryError(what: string): (e: unknown) => void {
  // no text, no link: only what failed
  return (e) => console.warn(JSON.stringify({ history: what, error: e instanceof Error ? e.name : 'error' }));
}

/** A checked JPEG data URL (`parseFrame`) as a Blob. */
function jpegBlob(dataUrl: string): Blob {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

/**
 * Stores a final of the live session, stamped with the video and video time of the moment it was cut (D5): not
 * during an advertisement, not from an incognito tab, and at most `MAX_NEW_RECORDS` new videos a minute.
 */
async function recordSentence(s: Stored, e: RelayFinal): Promise<void> {
  if (!(await currentSettings()).remember || e.source.text.trim() === '') return;
  const h = await getHistory();
  if (h.sessionId === null || h.sessionId !== s.sessionId || h.incognito || h.page === null) return;
  const now = Date.now();
  const stamp = sentenceStamp(h, now, e.translateMs);
  if (stamp === null) return;
  const { page, endSec, rate } = stamp;
  let created = false;
  const seq = await history
    .addSentence(
      page,
      {
        videoSec: endSec, // until the listening wait is known
        videoEndSec: endSec,
        wallTime: now,
        sourceLang: e.source.lang,
        source: e.source.text,
        targetLang: e.translated?.lang ?? s.targetLang,
        translated: e.translated?.text ?? null,
        ...(e.part ? { part: e.part } : {}),
      },
      {
        // a page changing its link every few seconds must not fill the history with records (D3)
        mayCreate: () => (created = mayCreateRecord(h.created, now)),
      },
    )
    .catch((err: unknown) => {
      logHistoryError('sentence')(err);
      return null;
    });
  if (seq === null) return;
  historyChanged(page.key);
  const patch: Partial<HistoryState> = {};
  if (created) patch.created = noteCreated(h.created, now);
  if (endSec !== null) {
    patch.pending = addPending(h.pending, { id: e.id, key: page.key, seq, endSec, ...(rate !== undefined ? { rate } : {}) });
  }
  if (Object.keys(patch).length > 0) await setHistory(patch);
}

async function getSession(): Promise<Stored> {
  if (cached) return cached;
  const got = await chrome.storage.session.get(SESSION_KEY);
  const raw = got[SESSION_KEY] as Partial<Stored> | undefined;
  cached = { ...IDLE, ...(raw ?? {}) };
  return cached;
}

async function setSession(patch: Partial<Stored>): Promise<Stored> {
  const next: Stored = { ...(await getSession()), ...patch };
  cached = next;
  await chrome.storage.session.set({ [SESSION_KEY]: next });
  void chrome.action.setBadgeText({ text: next.state === 'live' ? 'ON' : '' });
  if (next.tabId !== null) sendToTab(next.tabId, { to: 'content', type: 'session', session: publicSession(next) });
  return next;
}

function sendToTab(tabId: number, msg: ToContent): void {
  chrome.tabs.sendMessage(tabId, msg).catch(() => undefined);
}

function sendToOffscreen(msg: ToOffscreen): Promise<unknown> {
  return chrome.runtime.sendMessage(msg);
}

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const o = new URL(url).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: "Capture the tab's audio and stream it to the subtitle relay.",
  });
}

async function closeOffscreen(): Promise<void> {
  try {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  } catch {
    // already closed
  }
}

/**
 * A tab that was open before the extension was installed or reloaded has no content script: it is injected (the
 * toolbar click or shortcut grants access through `activeTab`). False when the page does not allow scripts.
 */
async function ensureContentScript(tabId: number): Promise<boolean> {
  const ping = chrome.tabs
    .sendMessage(tabId, { to: 'content', type: 'ping' } satisfies ToContent)
    .then((r: unknown) => typeof r === 'object' && r !== null && (r as { ok?: unknown }).ok === true)
    .catch(() => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), PING_MS)));
  const present = await Promise.race([ping, timeout]);
  clearTimeout(timer);
  if (present) return true;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch {
    return false;
  }
}

/**
 * `invoked`: started from the toolbar icon or the shortcut on this tab, so a failure to reach the page means the
 * page does not allow extensions; from the side view it means the tab was never invoked.
 */
async function startSession(tabId: number, origin: string | null, invoked: boolean): Promise<void> {
  // A start from the side view has no URL; the tab's is visible when the tab may be captured (`activeTab`), and the
  // origin is what lets a cross-origin navigation end the session. Its link and title (for the history) stay here.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  origin ??= originOf(tab?.url);
  const settings = await loadSettings();
  let current = await getSession();
  // A tab already being captured cannot be captured again, so a restart on the same tab stops first.
  if (current.tabId === tabId && isActive(current)) {
    await stopSession();
    current = await getSession();
  }

  const failStart = async (code: string): Promise<void> => {
    if (current.tabId === tabId || !isActive(current)) {
      await setSession({
        ...IDLE,
        state: 'error',
        tabId,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        code,
        origin,
      });
      await closeOffscreen();
    } else {
      // the session on the other tab keeps running; the side view shows why this tab did not start
      await setSession({ notice: { tabId, code } });
      sendToTab(tabId, {
        to: 'content',
        type: 'session',
        session: { ...IDLE_SESSION, state: 'error', tabId, code },
      });
    }
  };

  if (!(await ensureContentScript(tabId))) {
    return failStart(invoked ? LOCAL_CODES.cantRun : LOCAL_CODES.notInvoked);
  }
  // The stream id is single-use and expires within seconds: nothing slow between getting it and sending it.
  // A session on another tab is ended only once this tab can be captured; the offscreen `start` replaces it.
  let streamId: string;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch {
    return failStart(invoked ? LOCAL_CODES.cantRun : LOCAL_CODES.notInvoked);
  }
  if (current.tabId !== null && current.tabId !== tabId) {
    sendToTab(current.tabId, { to: 'content', type: 'session', session: { ...IDLE_SESSION, tabId: current.tabId } });
  }
  const sessionId = crypto.randomUUID();
  await setTranscript(emptyTranscript());
  await chrome.storage.session.set({ [TIMING_KEY]: [] });
  await chrome.storage.session.remove(VOICE_STATS_KEY);
  // when the tab's link is not visible, nothing is stored until the content script's first `videoTime` names the page;
  // with "Remember" off or in an incognito tab, no link or title is kept at all
  const incognito = !storesHistory(tab);
  history.dropHeld();
  await setHistory({
    ...EMPTY_HISTORY_STATE,
    sessionId,
    incognito,
    page: settings.remember && !incognito ? nextPage(null, tab?.url, tab?.title, null, false) : null,
  });
  // set before the offscreen document can answer; its messages are handled after this start (serial)
  void setSession({
    ...IDLE,
    state: 'starting',
    tabId,
    sourceLang: settings.sourceLang,
    targetLang: settings.targetLang,
    origin,
    sessionId,
    linesTabId: tabId, // the transcript was emptied above: its lines are this tab's from now on
    voiceRequested: settings.audioMode === 'translated',
  });
  try {
    await ensureOffscreen();
    await sendToOffscreen({ to: 'offscreen', type: 'start', sessionId, streamId, tabId, settings });
  } catch {
    await setSession({ state: 'error', code: LOCAL_CODES.captureFailed, sessionId: null });
    await closeOffscreen();
  }
}

async function stopSession(): Promise<void> {
  try {
    if (await hasOffscreen()) await sendToOffscreen({ to: 'offscreen', type: 'stop' });
  } catch {
    // the document is closed next anyway, which also releases the capture
  }
  await closeOffscreen();
  // the page stays: it is the side view's current video
  const h = await getHistory();
  history.dropHeld();
  if (h.sessionId !== null) {
    await setHistory({ sessionId: null, time: null, samples: [], prevPage: null, pending: [], created: [] });
  }
  const s = await getSession();
  if (s.state !== 'idle' || s.code !== null || s.sessionId !== null || s.notice !== null || s.voiceFellBack) {
    await setSession({
      state: 'idle',
      code: null,
      sessionId: null,
      detected: null,
      remainingSeconds: null,
      notice: null,
      voiceRequested: false,
      voice: null,
      voiceFellBack: false,
    });
  }
}

function toggle(tabId: number, url: string | undefined): Promise<void> {
  return serial(async () => {
    const s = await getSession();
    if (s.tabId === tabId && isActive(s)) await stopSession();
    else await startSession(tabId, originOf(url), true);
  });
}

/**
 * Toolbar icon or shortcut: toggles, and a start also opens the side view. `sidePanel.open` must be called at once
 * in the user action, so whether this is a start is read from the in-memory copy; when the worker has just woken
 * there is none and the side view is opened anyway.
 */
function invoked(tab: chrome.tabs.Tab): void {
  if (tab.id === undefined) return;
  const s = cached;
  const stopping = s !== null && s.tabId === tab.id && isActive(s);
  if (!stopping) chrome.sidePanel.open({ tabId: tab.id }).catch(() => undefined);
  void toggle(tab.id, tab.url);
}

chrome.action.onClicked.addListener(invoked);

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-capture') return;
  if (tab?.id !== undefined) {
    invoked(tab);
    return;
  }
  // without the tab the side view cannot be opened in time; the toggle still works
  void chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => {
    if (t?.id !== undefined) void toggle(t.id, t.url);
  });
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (!isMessageTo(msg, 'background')) return;
  // Content scripts may only ask for the state and open the side view; start and stop come from the side view, and
  // offscreen events from the offscreen document only.
  if (!acceptMessage(msg.type, sender, chrome.runtime.id)) return;
  return onMessage(msg, sender, sendResponse);
});

function onMessage(
  msg: ToBackground,
  sender: chrome.runtime.MessageSender,
  sendResponse: (reply: unknown) => void,
): boolean | undefined {
  switch (msg.type) {
    case 'openSidePanel': {
      // Must be called promptly in response to the user's click: nothing is awaited before it.
      const tabId = sender.tab?.id;
      if (tabId !== undefined) chrome.sidePanel.open({ tabId }).catch(() => undefined);
      return;
    }
    case 'start': {
      const tabId = msg.tabId;
      if (Number.isInteger(tabId) && tabId >= 0) void serial(() => startSession(tabId, null, false));
      return;
    }
    case 'stop':
      void serial(stopSession);
      return;
    case 'clearTranscript':
      void serial(async () => setTranscript(clearEntries(await getTranscript())));
      return;
    case 'deleteVideo': {
      const key = msg.key;
      if (typeof key !== 'string' || key === '' || key.length > MAX_URL_CHARS + 20) return;
      void history.deleteVideo(key).then(() => historyChanged(key), logHistoryError('delete'));
      return;
    }
    case 'deleteAllVideos':
      void history.deleteAll().then(() => historyChanged('*'), logHistoryError('delete'));
      return;
    case 'videoControl': {
      const { tabId, action } = msg;
      if (!Number.isInteger(tabId) || tabId < 0 || (action !== 'pause' && action !== 'play')) return;
      void videoControl(tabId, action).then(sendResponse, () => sendResponse(null));
      return true;
    }
    case 'videoTime': {
      const tabId = sender.tab?.id;
      const t = parseVideoTime(msg);
      // the tab's link and title: after an in-page navigation `sender.url` is still the page first loaded (D1)
      const link = reportedPage(sender);
      if (!t || !link) return;
      void serial(async () => {
        const s = await getSession();
        if (!mayRecord(tabId, s)) return;
        const h = await getHistory();
        if (h.sessionId === null || h.sessionId !== s.sessionId || h.incognito) return;
        // with "Remember" off no link or title is kept
        if (!(await currentSettings()).remember) return;
        // a page firing `seeked` in a loop costs at most five writes a second
        const now = Date.now();
        if (h.time !== null && now - h.time.at >= 0 && now - h.time.at < MIN_REPORT_MS) return;
        // an advertisement's length is not the video's (D6)
        const duration = t.ad ? null : t.duration;
        const page = nextPage(h.page, link.url, link.title, duration, t.framesUnavailable);
        const moved = page !== null && h.page !== null && page.key !== h.page.key;
        const time = { sec: t.currentTime, durationSec: duration, paused: t.paused, at: now, ...(t.ad ? { ad: true } : {}) };
        const sample = page && {
          at: now,
          sec: t.currentTime,
          key: page.key,
          ...(t.playbackRate !== undefined ? { rate: t.playbackRate } : {}),
          ...(t.ad ? { ad: true } : {}),
        };
        await setHistory({
          page,
          prevPage: moved ? h.page : h.prevPage,
          time,
          samples: sample ? addSample(h.samples, sample) : h.samples,
        });
        // refreshes a record that exists; never creates one (D3)
        if (page && pageChanged(h.page, page)) {
          void history.updateVideo(page).then(() => historyChanged(page.key), logHistoryError('video'));
        }
      });
      return;
    }
    case 'frame': {
      const tabId = sender.tab?.id;
      const f = parseFrame(msg);
      const link = reportedPage(sender);
      if (!f || !link) return;
      void serial(async () => {
        const s = await getSession();
        if (!mayRecord(tabId, s)) return;
        const settings = await currentSettings();
        if (!settings.remember || !settings.keepFrames) return;
        const h = await getHistory();
        const now = Date.now();
        // the content script keeps frames at least 4 s apart; a little slack for message delays
        if (h.sessionId === null || h.sessionId !== s.sessionId || h.incognito || h.page === null) return;
        // no pictures of an advertisement (D6)
        if (h.time?.ad) return;
        if (Math.abs(now - h.lastFrameAt) < MIN_GAP_MS - 500) return;
        // the video the tab shows now (D1); a link that names no video keeps the known one
        const page = nextPage(h.page, link.url, link.title, null, false);
        if (page === null) return;
        await setHistory({ lastFrameAt: now });
        const blob = jpegBlob(f.dataUrl);
        void history
          .addFrame(page, { videoSec: f.videoSec, wallTime: now, width: f.width, height: f.height, blob })
          .then((kept) => kept && historyChanged(page.key), logHistoryError('frame'));
      });
      return;
    }
    case 'getState': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return;
      void serial(() => stateFor(tabId, sender.origin ?? originOf(sender.url))).then(sendResponse, () =>
        sendResponse(null),
      );
      return true;
    }
    case 'offscreenStatus':
      void serial(async () => {
        const s = await getSession();
        if (!isCurrentSession(msg.sessionId, s.sessionId) || !isActive(s)) return;
        if (msg.state === 'ended') return stopSession();
        if (msg.state === 'error') {
          await setSession({ state: 'error', code: msg.code ?? 'internal', sessionId: null });
          return closeOffscreen();
        }
        if (s.state !== msg.state) await setSession({ state: msg.state });
      });
      return;
    case 'offscreenRelay':
      void serial(async () => {
        const s = await getSession();
        if (!isCurrentSession(msg.sessionId, s.sessionId) || s.tabId === null || !isActive(s)) return;
        // speech is played in the offscreen document; neither it nor the transcript goes to a web page
        if (!FORWARDED_TYPES.has((msg.event as { type: string }).type)) return;
        sendToTab(s.tabId, { to: 'content', type: 'relay', event: msg.event });
        if (msg.event.type === 'ready') {
          await setTranscript(onReady(await getTranscript()));
          // ids start again on a new connection
          if ((await getHistory()).pending.length > 0) await setHistory({ pending: [] });
          if (await rememberVoices(msg.event)) await setSession({ voiceFellBack: true });
        } else if (msg.event.type === 'final') {
          await setTranscript(addFinal(await getTranscript(), msg.event));
          await recordSentence(s, msg.event);
        }
        const patch = relayPatch(s, msg.event);
        if (patch) await setSession(patch);
      });
      return;
    case 'offscreenTiming':
      void serial(async () => {
        const s = await getSession();
        const t = parseTiming(msg.timing);
        if (!t || !isCurrentSession(msg.sessionId, s.sessionId) || !isActive(s)) return;
        // numbers only, for the side view: storage.session is not open to content scripts, and no tab is told
        const got = await chrome.storage.session.get(TIMING_KEY);
        await chrome.storage.session.set({ [TIMING_KEY]: addTiming(parseTimings(got[TIMING_KEY]), t) });
        // the stored sentence began `heardMs` before it was cut (D5)
        const h = await getHistory();
        const [p, rest] = takePending(h.pending, t.id);
        if (!p) return;
        await setHistory({ pending: rest });
        if (!(await currentSettings()).remember) return;
        void history
          .setStart(p.key, p.seq, startFromHeard(p.endSec, t.heardMs, p.rate))
          .then(() => historyChanged(p.key), logHistoryError('start'));
      });
      return;
    case 'offscreenVoiceStats':
      void serial(async () => {
        const s = await getSession();
        const stats = parseVoiceStats(msg.stats);
        if (!stats || !isCurrentSession(msg.sessionId, s.sessionId) || !isActive(s)) return;
        // numbers only, for the side view, like the timings
        await chrome.storage.session.set({ [VOICE_STATS_KEY]: stats });
      });
      return;
  }
}

/**
 * Explain: tells the tab's content script to pause or play its video, and answers with the video time, the tab's
 * stored-video key (none for an incognito tab, which follows the history rule: session transcript only) and whether
 * the session's transcript lines belong to this tab's current video (`contextSource`).
 */
async function videoControl(tabId: number, action: VideoAction): Promise<VideoControlReply> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const incognito = !storesHistory(tab);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = chrome.tabs
    .sendMessage(tabId, { to: 'content', type: 'videoControl', action } satisfies ToContent)
    .catch(() => null);
  const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), PING_MS)));
  const video = parseContentVideoReply(await Promise.race([answer, timeout]));
  clearTimeout(timer);
  const s = await getSession();
  const h = await getHistory();
  // the tab asked about now: the session's video only while live there or while the tab's link still names it
  const { key, sessionLines } = contextSource({
    tabId,
    tabUrl: tab?.url,
    incognito,
    session: { tabId: s.tabId, active: isActive(s), linesTabId: s.linesTabId },
    sessionKey: h.incognito ? null : (h.page?.key ?? null),
  });
  return { ...video, key, incognito, sessionLines };
}

/**
 * Keeps the relay's voice list for the Settings dropdown. Returns true when the saved voice is not in it: the setting
 * goes back to the default (`''`) and the caller tells the side view.
 */
async function rememberVoices(e: ForwardedRelayEvent & { type: 'ready' }): Promise<boolean> {
  if (!e.voice || !e.voices || e.voices.length === 0) return false;
  const saved = (await loadSettings()).voiceSpeaker;
  const prev = parseVoiceList((await chrome.storage.session.get(VOICES_KEY))[VOICES_KEY]);
  // `voiceId` is the relay's default only while no persona was asked for
  const list: VoiceList = { voices: e.voices, voiceId: saved === '' ? (e.voiceId ?? '') : (prev?.voiceId ?? '') };
  await chrome.storage.session.set({ [VOICES_KEY]: list });
  if (!voiceMissing(list, saved)) return false;
  await saveSettings({ voiceSpeaker: '' });
  return true;
}

/** What the side view shows from a relay event: remaining minutes and the detected language, when they change. */
function relayPatch(s: Stored, e: ForwardedRelayEvent): Partial<Stored> | null {
  switch (e.type) {
    case 'ready':
      return { remainingSeconds: e.remainingSeconds, detected: null, voice: e.voice };
    case 'usage':
      return e.remainingSeconds === s.remainingSeconds ? null : { remainingSeconds: e.remainingSeconds };
    case 'partial':
      return e.lang && e.lang !== s.detected ? { detected: e.lang } : null;
    case 'final':
      return e.source.lang && e.source.lang !== s.detected ? { detected: e.source.lang } : null;
    case 'error':
      return null;
  }
}

/** A content script asks on load; the session ends if its tab has moved to another origin. */
async function stateFor(tabId: number, origin: string | null): Promise<StateReply> {
  let s = await getSession();
  if (isActive(s) && !(await hasOffscreen())) {
    s = await setSession({ state: 'idle', code: null, sessionId: null });
  }
  if (s.tabId === tabId && isActive(s)) {
    if (s.origin === null) s = await setSession({ origin });
    else if (origin !== null && origin !== s.origin) {
      await stopSession();
      s = await getSession();
    }
  }
  return { session: publicSession(s), thisTab: s.tabId === tabId };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void serial(async () => {
    const s = await getSession();
    if (s.tabId !== tabId) return;
    if (isActive(s)) await stopSession();
    await setSession({ ...IDLE });
  });
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  // A navigation starts loading; the URL is only known when the extension may see it (content-script start-up and
  // `pageshow` cover the other cases).
  if (info.status !== 'loading') return;
  const url = info.url ?? tab.url;
  if (url === undefined) return;
  const origin = originOf(url);
  void serial(async () => {
    const s = await getSession();
    if (s.tabId === tabId && isActive(s) && s.origin !== null && origin !== s.origin) await stopSession();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[SETTINGS_KEY]) return;
  const before = mergeSettings(changes[SETTINGS_KEY].oldValue);
  const after = mergeSettings(changes[SETTINGS_KEY].newValue);
  settingsCache = after;
  if (!after.remember || !after.keepFrames) history.dropHeld();
  void serial(async () => {
    // "Remember" turned off: the link, title and times of the live video are not kept either (R10)
    if (before.remember && !after.remember && (await getHistory()).page !== null) {
      await setHistory({ page: null, prevPage: null, time: null, samples: [], pending: [] });
    }
    const s = await getSession();
    const langsChanged = after.sourceLang !== s.sourceLang || after.targetLang !== s.targetLang;
    if (!isActive(s)) {
      if (langsChanged) await setSession({ sourceLang: after.sourceLang, targetLang: after.targetLang });
      return;
    }
    if (after.originalVolume !== before.originalVolume) {
      await sendToOffscreen({ to: 'offscreen', type: 'setVolume', volume: after.originalVolume }).catch(() => undefined);
    }
    if (after.voiceSpeaker !== before.voiceSpeaker) {
      // same path as a language change: a new relay connection, the capture stays; the offscreen document clears the
      // playback queue with the old connection
      if (after.voiceSpeaker !== '' && s.voiceFellBack) await setSession({ voiceFellBack: false });
      // not after the fall-back to the default: that connection is already the one with the default, and its `ready`
      // has been seen
      const fellBack = after.voiceSpeaker === '' && s.voiceFellBack;
      if (after.audioMode === 'translated' && !fellBack) await setSession({ voice: null });
      await sendToOffscreen({ to: 'offscreen', type: 'setVoiceSpeaker', voiceSpeaker: after.voiceSpeaker }).catch(
        () => undefined,
      );
    }
    if (after.audioMode !== before.audioMode) {
      // same path as a language change: the relay connection restarts, the capture stays
      await setSession({ voiceRequested: after.audioMode === 'translated', voice: null });
      await sendToOffscreen({ to: 'offscreen', type: 'setAudioMode', audioMode: after.audioMode }).catch(() => undefined);
    }
    if (langsChanged) {
      // keeps the capture; only the relay connection restarts with the new languages
      await setSession({ sourceLang: after.sourceLang, targetLang: after.targetLang, detected: null, voice: null });
      await sendToOffscreen({
        to: 'offscreen',
        type: 'setLanguages',
        sourceLang: after.sourceLang,
        targetLang: after.targetLang,
      }).catch(() => undefined);
    }
  });
});

async function reset(): Promise<void> {
  await closeOffscreen();
  cached = null;
  transcript = null;
  historyState = null;
  await chrome.storage.session.remove([SESSION_KEY, TRANSCRIPT_KEY, TIMING_KEY, VOICE_STATS_KEY, HISTORY_KEY]);
  await chrome.action.setBadgeText({ text: '' });
}

chrome.runtime.onStartup.addListener(() => void serial(reset));
chrome.runtime.onInstalled.addListener(() => {
  void chrome.action.setBadgeBackgroundColor({ color: '#1b7f3b' });
  void serial(reset);
});
