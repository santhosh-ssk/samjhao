// Content script: finds the main video, draws the round "स" button and the subtitles over it, and renders what the
// service worker relays (and pauses or plays the video when the Explain call asks through the service worker). It
// writes no settings and sends only `getState` and `openSidePanel`, and, while a session is
// live on this tab with "Remember" on, the video's time and key frames to the service worker (never anywhere else):
// everything else is controlled from the side view.
import { HistoryCapture } from './capture.js';
import { fabVisible, type Rect } from './fab.js';
import {
  IDLE_SESSION,
  isMessageTo,
  type ContentVideoReply,
  type ForwardedRelayEvent,
  type Session,
  type StateReply,
  type ToBackground,
  type VideoAction,
} from './messages.js';
import { DEFAULT_SETTINGS, SETTINGS_KEY, loadSettings, mergeSettings, type Settings } from './settings.js';
import { SubtitleState } from './subtitles.js';
import { HOST_ATTR, Overlay } from './ui.js';

const MIN_W = 200;
const MIN_H = 120;
const RESCAN_MS = 2_000;
/** Media events (they do not bubble, so they are caught on the way down) that tell a page without a video that one has
 * appeared. */
const MEDIA_EVENTS = ['loadstart', 'loadedmetadata', 'play', 'resize'] as const;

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
  let session: Session = { ...IDLE_SESSION };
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

  const overlay = new Overlay({
    // the service worker opens the side view at once, while the click still counts as a user action
    openSidePanel: () => void guard(() => chrome.runtime.sendMessage({ to: 'background', type: 'openSidePanel' } satisfies ToBackground)),
  });

  /** This tab's session state, or null when the session is elsewhere. */
  const stateHere = (): Session['state'] | null => (thisTab ? session.state : null);

  // ---- history: video time and key frames, while live here ----

  let settings: Settings = { ...DEFAULT_SETTINGS };
  const capture = new HistoryCapture({
    send: (msg) => void guard(() => chrome.runtime.sendMessage(msg satisfies ToBackground)),
  });
  // nothing is remembered from an incognito tab; the service worker refuses its reports in any case
  const incognito = ((): boolean => {
    try {
      return chrome.extension?.inIncognitoContext === true;
    } catch {
      return false;
    }
  })();
  const updateCapture = (): void =>
    capture.setActive(stateHere() === 'live' && settings.remember && !incognito, settings.keepFrames);
  const applySettings = (s: Settings): void => {
    settings = s;
    overlay.setSettings(s);
    updateCapture();
  };

  // ---- subtitles ----

  const render = (): void => {
    clearTimeout(subtitleTimer);
    subtitleTimer = undefined;
    overlay.setSubtitles(subtitles.view());
    const at = subtitles.nextChangeAt();
    if (at !== null) subtitleTimer = setTimeout(render, Math.max(0, at - performance.now()) + 10);
  };

  const onRelay = (e: ForwardedRelayEvent): void => {
    switch (e.type) {
      case 'ready':
        subtitles.reset();
        break;
      case 'partial':
        subtitles.onPartial(e.text);
        break;
      case 'final':
        subtitles.onFinal(e);
        break;
      case 'usage':
      case 'error':
        return; // shown in the side view
    }
    render();
  };

  const onSession = (s: Session, mine: boolean): void => {
    session = s;
    thisTab = mine;
    overlay.setSession(stateHere());
    if (!mine || (s.state !== 'live' && s.state !== 'starting')) {
      subtitles.reset();
      render();
    }
    update();
    updateCapture();
  };

  const onMessage = (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void): void => {
    // only the extension itself (the service worker) is listened to
    if (sender.id !== chrome.runtime.id || !isMessageTo(msg, 'content')) return;
    if (msg.type === 'ping') sendResponse({ ok: true });
    else if (msg.type === 'session') onSession(msg.session, true);
    else if (msg.type === 'videoControl') sendResponse(videoControl(msg.action));
    else if (thisTab) onRelay(msg.event);
  };

  /** Explain: pauses or plays the main video; answers with its time and whether it was already paused. */
  const videoControl = (action: VideoAction): ContentVideoReply => {
    const v = video ?? pickVideo();
    if (!v) return { ok: false };
    const paused = v.paused;
    if (action === 'pause') v.pause();
    else void v.play().catch(() => undefined);
    return { ok: true, currentTime: v.currentTime, paused };
  };

  const askState = (): void => {
    void guard(() => chrome.runtime.sendMessage({ to: 'background', type: 'getState' } satisfies ToBackground)).then(
      (reply: StateReply | null | undefined) => {
        if (reply && !stopped) onSession(reply.session, reply.thisTab);
      },
    );
  };

  // ---- settings (read only: the subtitle size and the subtitles switch) ----

  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string): void => {
    if (area === 'local' && changes[SETTINGS_KEY]) applySettings(mergeSettings(changes[SETTINGS_KEY].newValue));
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
  const onLayoutEvent = (e: Event): void => {
    if (e.isTrusted) schedule();
  };
  const onMedia = (e: Event): void => {
    if (e.isTrusted && e.target instanceof HTMLVideoElement) schedule();
  };

  // Scroll and resize listeners and the slow rescan run only while the page has a <video> or the button is shown;
  // a page without either is left alone until a media event says a video has appeared.
  let rescan: ReturnType<typeof setInterval> | undefined;
  let watching = false;
  const watch = (on: boolean): void => {
    if (on === watching) return;
    watching = on;
    if (on) {
      window.addEventListener('scroll', onLayoutEvent, { capture: true, passive: true });
      window.addEventListener('resize', onLayoutEvent, { passive: true });
      // new or replaced videos (single-page sites) are picked up here, never per frame; it also notices when the
      // extension was reloaded, so a stale UI does not stay on the page
      rescan = setInterval(() => {
        if (!extensionAlive()) teardown();
        else if (!document.hidden) update();
      }, RESCAN_MS);
    } else {
      window.removeEventListener('scroll', onLayoutEvent, { capture: true });
      window.removeEventListener('resize', onLayoutEvent);
      clearInterval(rescan);
      rescan = undefined;
    }
  };

  const update = (): void => {
    if (stopped) return;
    if (!extensionAlive()) return teardown();
    const next = pickVideo();
    if (next !== video) {
      if (video) resizeObserver.unobserve(video);
      video = next;
      if (video) resizeObserver.observe(video);
    }
    capture.setVideo(video);
    const visible = fabVisible(video !== null, stateHere());
    if (visible) {
      // A fullscreen element hides everything outside it, so the host moves inside it and back.
      const fs = document.fullscreenElement;
      const parent = fs && !(fs instanceof HTMLVideoElement) ? fs : document.documentElement;
      if (overlay.host.parentNode !== parent) parent.append(overlay.host);
      overlay.layout(video ? visibleRect(video) : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
    } else {
      overlay.host.remove();
    }
    watch(visible || document.getElementsByTagName('video').length > 0);
  };

  const onFullscreen = (e: Event): void => {
    if (e.isTrusted) update();
  };

  // A page restored from the back/forward cache asks again: the session may have ended or moved meanwhile.
  const onPageShow = (e: PageTransitionEvent): void => {
    if (e.isTrusted && e.persisted) askState();
  };
  // only the browser's own event counts: one the page made up would otherwise use up the listener
  const onPrerenderDone = (e: Event): void => {
    if (!e.isTrusted) return;
    document.removeEventListener('prerenderingchange', onPrerenderDone);
    askState();
  };

  /** Removes the UI and stops every listener, observer and timer of this instance. */
  function teardown(): void {
    if (stopped) return;
    stopped = true;
    watch(false);
    clearTimeout(subtitleTimer);
    capture.stop();
    if (frame) cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    document.removeEventListener('fullscreenchange', onFullscreen);
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('prerenderingchange', onPrerenderDone);
    for (const type of MEDIA_EVENTS) document.removeEventListener(type, onMedia, { capture: true });
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    } catch {
      // the extension context is already gone, and its listeners with it
    }
    overlay.destroy();
    if (w[MARK] === teardown) delete w[MARK];
  }

  document.addEventListener('fullscreenchange', onFullscreen);
  window.addEventListener('pageshow', onPageShow);
  for (const type of MEDIA_EVENTS) document.addEventListener(type, onMedia, { capture: true, passive: true });

  void guard(async () => {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onStorage);
  });
  // The service worker does not answer a prerendered page; it asks once the page is shown.
  if ((document as Document & { prerendering?: boolean }).prerendering) {
    document.addEventListener('prerenderingchange', onPrerenderDone);
  } else {
    askState();
  }
  void guard(() => loadSettings()).then((s) => {
    if (s && !stopped) applySettings(s);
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
