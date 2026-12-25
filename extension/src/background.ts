// Service worker: starts and stops sessions, keeps their state in chrome.storage.session (the worker may be
// suspended at any time), and relays the offscreen document's events to the session's tab.
import {
  LOCAL_CODES,
  isMessageTo,
  type Session,
  type StateReply,
  type ToBackground,
  type ToContent,
  type ToOffscreen,
} from './messages.js';
import { DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, mergeSettings } from './settings.js';

const SESSION_KEY = 'session';
const OFFSCREEN_URL = 'offscreen.html';

/** The stored session also remembers the page origin so a cross-origin navigation can end it. */
interface Stored extends Session {
  origin: string | null;
}

const IDLE: Stored = {
  state: 'idle',
  tabId: null,
  sourceLang: DEFAULT_SETTINGS.sourceLang,
  targetLang: DEFAULT_SETTINGS.targetLang,
  code: null,
  origin: null,
};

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
  return { state: s.state, tabId: s.tabId, sourceLang: s.sourceLang, targetLang: s.targetLang, code: s.code };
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

async function startSession(tabId: number, origin: string | null): Promise<void> {
  const settings = await loadSettings();
  let current = await getSession();
  // A tab already being captured cannot be captured again, so a restart on the same tab stops first.
  if (current.tabId === tabId && isActive(current)) {
    await stopSession();
    current = await getSession();
  }
  // The stream id is single-use and expires within seconds: nothing slow between getting it and sending it.
  // A session on another tab is ended only once this tab can be captured; the offscreen `start` replaces it.
  let streamId: string;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch {
    if (current.tabId === tabId || !isActive(current)) {
      await setSession({
        state: 'error',
        tabId,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        code: LOCAL_CODES.notInvoked,
        origin,
      });
      await closeOffscreen();
    } else {
      sendToTab(tabId, {
        to: 'content',
        type: 'session',
        session: {
          state: 'error',
          tabId,
          sourceLang: settings.sourceLang,
          targetLang: settings.targetLang,
          code: LOCAL_CODES.notInvoked,
        },
      });
    }
    return;
  }
  if (current.tabId !== null && current.tabId !== tabId) {
    sendToTab(current.tabId, { to: 'content', type: 'session', session: { ...publicSession(IDLE), tabId: current.tabId } });
  }
  void setSession({
    state: 'starting',
    tabId,
    sourceLang: settings.sourceLang,
    targetLang: settings.targetLang,
    code: null,
    origin,
  });
  try {
    await ensureOffscreen();
    await sendToOffscreen({ to: 'offscreen', type: 'start', streamId, tabId, settings });
  } catch {
    await setSession({ state: 'error', code: LOCAL_CODES.captureFailed });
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
  const s = await getSession();
  if (s.state !== 'idle' || s.code !== null) await setSession({ state: 'idle', code: null });
}

function toggle(tabId: number, url: string | undefined): Promise<void> {
  return serial(async () => {
    const s = await getSession();
    if (s.tabId === tabId && isActive(s)) await stopSession();
    else await startSession(tabId, originOf(url));
  });
}

chrome.action.onClicked.addListener((tab) => {
  if (tab.id !== undefined) void toggle(tab.id, tab.url);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-capture') return;
  if (tab?.id !== undefined) {
    void toggle(tab.id, tab.url);
    return;
  }
  void chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => {
    if (t?.id !== undefined) void toggle(t.id, t.url);
  });
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (!isMessageTo(msg, 'background')) return;
  // Only the extension's own pages, the offscreen document and its content scripts can reach this listener.
  if (sender.id !== chrome.runtime.id) return;
  return onMessage(msg, sender, sendResponse);
});

function onMessage(
  msg: ToBackground,
  sender: chrome.runtime.MessageSender,
  sendResponse: (reply: unknown) => void,
): boolean | undefined {
  const tabId = sender.tab?.id;
  switch (msg.type) {
    case 'openSidePanel':
      // Must be called promptly in response to the user's click: nothing is awaited before it.
      if (tabId !== undefined) chrome.sidePanel.open({ tabId }).catch(() => undefined);
      return;
    case 'start':
      if (tabId !== undefined) void serial(() => startSession(tabId, sender.origin ?? originOf(sender.url)));
      return;
    case 'stop':
      if (tabId !== undefined) {
        void serial(async () => {
          if ((await getSession()).tabId === tabId) await stopSession();
        });
      }
      return;
    case 'getState':
      if (tabId === undefined) return;
      void serial(() => stateFor(tabId, sender.origin ?? originOf(sender.url))).then(sendResponse, () =>
        sendResponse(null),
      );
      return true;
    case 'offscreenStatus':
      if (sender.tab) return; // only the offscreen document sends these
      void serial(async () => {
        const s = await getSession();
        if (!isActive(s)) return;
        if (msg.state === 'ended') return stopSession();
        if (msg.state === 'error') {
          await setSession({ state: 'error', code: msg.code ?? 'internal' });
          return closeOffscreen();
        }
        if (s.state !== msg.state) await setSession({ state: msg.state });
      });
      return;
    case 'offscreenRelay':
      if (sender.tab) return;
      void getSession().then((s) => {
        if (s.tabId !== null && isActive(s)) sendToTab(s.tabId, { to: 'content', type: 'relay', event: msg.event });
      });
      return;
  }
}

/** A content script asks on load; the session ends if its tab has moved to another origin. */
async function stateFor(tabId: number, origin: string | null): Promise<StateReply> {
  let s = await getSession();
  if (isActive(s) && !(await hasOffscreen())) {
    s = await setSession({ state: 'idle', code: null });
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

chrome.tabs.onUpdated.addListener((tabId, info) => {
  // `url` is only reported when the extension may see it; content-script start-up covers the other cases.
  if (info.url === undefined) return;
  const origin = originOf(info.url);
  void serial(async () => {
    const s = await getSession();
    if (s.tabId === tabId && isActive(s) && s.origin !== null && origin !== s.origin) await stopSession();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[SETTINGS_KEY]) return;
  const before = mergeSettings(changes[SETTINGS_KEY].oldValue);
  const after = mergeSettings(changes[SETTINGS_KEY].newValue);
  void serial(async () => {
    const s = await getSession();
    const langsChanged = after.sourceLang !== s.sourceLang || after.targetLang !== s.targetLang;
    if (!isActive(s)) {
      if (langsChanged) await setSession({ sourceLang: after.sourceLang, targetLang: after.targetLang });
      return;
    }
    if (after.originalVolume !== before.originalVolume) {
      await sendToOffscreen({ to: 'offscreen', type: 'setVolume', volume: after.originalVolume }).catch(() => undefined);
    }
    if (langsChanged) {
      // keeps the capture; only the relay connection restarts with the new languages
      await setSession({ sourceLang: after.sourceLang, targetLang: after.targetLang });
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
  await chrome.storage.session.remove(SESSION_KEY);
  await chrome.action.setBadgeText({ text: '' });
}

chrome.runtime.onStartup.addListener(() => void serial(reset));
chrome.runtime.onInstalled.addListener(() => {
  void chrome.action.setBadgeBackgroundColor({ color: '#1b7f3b' });
  void serial(reset);
});
