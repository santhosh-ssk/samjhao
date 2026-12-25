// Content script: finds the main video, places the overlay over it and renders what the service worker relays.
// It sends nothing about the page anywhere.
import { isMessageTo, type RelayEvent, type Session, type StateReply, type ToBackground } from './messages.js';
import { SETTINGS_KEY, loadSettings, mergeSettings, saveSettings, type Settings } from './settings.js';
import { SubtitleState } from './subtitles.js';
import { HOST_ATTR, Overlay, type Rect } from './ui.js';

const MIN_W = 200;
const MIN_H = 120;
const RESCAN_MS = 2_000;
const VOLUME_SAVE_MS = 100;

// One overlay per page: a second injection, or a new instance after the extension was reloaded, first tears down
// the earlier one (when it is still reachable) and removes any host element it left behind.
const MARK = '__samjhaoTeardown';
const w = window as unknown as Record<string, unknown>;
const previous = w[MARK];
if (typeof previous === 'function') {
  try {
    (previous as () => void)();
  } catch {
    // the earlier instance is gone; its host is removed below
  }
}
for (const stale of document.querySelectorAll(`[${HOST_ATTR}]`)) stale.remove();
w[MARK] = main();

/** False once the extension was reloaded or removed: every chrome.* call would throw from then on. */
function extensionAlive(): boolean {
  try {
    return chrome.runtime?.id !== undefined;
  } catch {
    return false;
  }
}

function main(): () => void {
  let video: HTMLVideoElement | null = null;
  let session: Session = { state: 'idle', tabId: null, sourceLang: 'auto', targetLang: 'hi-IN', code: null };
  let thisTab = false;
  const subtitles = new SubtitleState({ now: () => performance.now() });
  let subtitleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  /** Runs a chrome.* call; when the extension context is gone, the whole UI is removed instead. */
  const guard = <T>(call: () => Promise<T>): Promise<T | undefined> => {
    if (stopped) return Promise.resolve(undefined);
    if (!extensionAlive()) {
      teardown();
      return Promise.resolve(undefined);
    }
    try {
      return call().catch(() => {
        if (!extensionAlive()) teardown();
        return undefined;
      });
    } catch {
      if (!extensionAlive()) teardown();
      return Promise.resolve(undefined);
    }
  };

  const send = (msg: ToBackground): void => {
    void guard(() => chrome.runtime.sendMessage(msg));
  };

  let pendingPatch: Partial<Settings> = {};
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const flushSettings = (): void => {
    saveTimer = undefined;
    const patch = pendingPatch;
    pendingPatch = {};
    void guard(() => saveSettings(patch));
  };

  const overlay = new Overlay({
    start: () => send({ to: 'background', type: 'start' }),
    stop: () => send({ to: 'background', type: 'stop' }),
    openSidePanel: () => send({ to: 'background', type: 'openSidePanel' }),
    pauseVideo: () => video?.pause(),
    saveSettings: (patch) => {
      pendingPatch = { ...pendingPatch, ...patch };
      // the volume slider fires on every step; everything else is saved at once
      if (Object.keys(patch).every((k) => k === 'originalVolume')) {
        saveTimer ??= setTimeout(flushSettings, VOLUME_SAVE_MS);
      } else {
        clearTimeout(saveTimer);
        flushSettings();
      }
    },
  });
  document.documentElement.append(overlay.host);

  // ---- subtitles ----

  const render = (): void => {
    clearTimeout(subtitleTimer);
    overlay.setSubtitles(subtitles.view());
    const at = subtitles.nextChangeAt();
    if (at !== null) subtitleTimer = setTimeout(render, Math.max(0, at - performance.now()) + 10);
  };

  const onRelay = (e: RelayEvent): void => {
    switch (e.type) {
      case 'ready':
        subtitles.reset();
        overlay.setDetected(null);
        overlay.setRemaining(e.remainingSeconds);
        break;
      case 'usage':
        overlay.setRemaining(e.remainingSeconds);
        break;
      case 'partial':
        subtitles.onPartial(e.text);
        overlay.setDetected(e.lang);
        break;
      case 'final':
        subtitles.onFinal(e);
        overlay.setDetected(e.source.lang);
        break;
      case 'error':
        break; // shown through the session state
    }
    render();
  };

  const onSession = (s: Session, mine: boolean): void => {
    session = s;
    thisTab = mine;
    overlay.setSession(s, mine);
    if (!mine || (s.state !== 'live' && s.state !== 'starting')) {
      subtitles.reset();
      overlay.setDetected(null);
      render();
    }
  };

  const onMessage = (msg: unknown): void => {
    if (!isMessageTo(msg, 'content')) return;
    if (msg.type === 'session') onSession(msg.session, true);
    else if (thisTab) onRelay(msg.event);
  };

  // ---- settings ----

  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string): void => {
    if (area === 'local' && changes[SETTINGS_KEY]) overlay.setSettings(mergeSettings(changes[SETTINGS_KEY].newValue));
  };

  // ---- placement ----

  const resizeObserver = new ResizeObserver(() => schedule());
  let frame = 0;
  const schedule = (): void => {
    if (frame || stopped) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      update();
    });
  };

  const update = (): void => {
    if (stopped) return;
    const next = pickVideo();
    if (next !== video) {
      if (video) resizeObserver.unobserve(video);
      video = next;
      if (video) resizeObserver.observe(video);
    }
    if (video) overlay.layout(visibleRect(video), true);
    else overlay.layout({ left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }, false);
  };

  // A fullscreen element hides everything outside it, so the host moves inside it and back.
  const onFullscreen = (): void => {
    const fs = document.fullscreenElement;
    const parent = fs && !(fs instanceof HTMLVideoElement) ? fs : document.documentElement;
    if (overlay.host.parentNode !== parent) parent.append(overlay.host);
    update();
  };

  // New or replaced videos (single-page sites) are picked up by a slow rescan, never per frame. The rescan also
  // notices when the extension was reloaded, so a stale UI does not stay on the page.
  const rescan = setInterval(() => {
    if (!extensionAlive()) teardown();
    else if (!document.hidden) update();
  }, RESCAN_MS);

  /** Removes the UI and stops every listener, observer and timer of this instance. */
  function teardown(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(rescan);
    clearTimeout(subtitleTimer);
    clearTimeout(saveTimer);
    if (frame) cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    window.removeEventListener('scroll', schedule, { capture: true });
    window.removeEventListener('resize', schedule);
    document.removeEventListener('fullscreenchange', onFullscreen);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    } catch {
      // the extension context is already gone, and its listeners with it
    }
    overlay.destroy();
    if (w[MARK] === teardown) delete w[MARK];
  }

  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', schedule, { passive: true });
  document.addEventListener('fullscreenchange', onFullscreen);

  overlay.setSession(session, thisTab);
  void guard(async () => {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onStorage);
  });
  void guard(() => chrome.runtime.sendMessage({ to: 'background', type: 'getState' } satisfies ToBackground)).then(
    (reply: StateReply | null | undefined) => {
      if (reply && !stopped) onSession(reply.session, reply.thisTab);
    },
  );
  void guard(() => loadSettings()).then((s) => {
    if (s && !stopped) overlay.setSettings(s);
  });

  update();
  return teardown;
}

/** The largest video by on-screen area whose visible part is at least 200×120. */
function pickVideo(): HTMLVideoElement | null {
  const fs = document.fullscreenElement;
  let best: HTMLVideoElement | null = null;
  let bestArea = 0;
  for (const v of document.querySelectorAll('video')) {
    if (fs && !fs.contains(v)) continue;
    const r = visibleRect(v);
    if (r.width < MIN_W || r.height < MIN_H) continue;
    if (getComputedStyle(v).visibility === 'hidden') continue;
    const area = r.width * r.height;
    if (area > bestArea) {
      best = v;
      bestArea = area;
    }
  }
  return best;
}

function visibleRect(v: Element): Rect {
  const r = v.getBoundingClientRect();
  const left = Math.max(0, r.left);
  const top = Math.max(0, r.top);
  const right = Math.min(window.innerWidth, r.right);
  const bottom = Math.min(window.innerHeight, r.bottom);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}
