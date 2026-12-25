// Content script: finds the main video, places the overlay over it and renders what the service worker relays.
// It sends nothing about the page anywhere.
import { isMessageTo, type RelayEvent, type Session, type StateReply, type ToBackground } from './messages.js';
import { SETTINGS_KEY, loadSettings, mergeSettings, saveSettings, type Settings } from './settings.js';
import { SubtitleState } from './subtitles.js';
import { Overlay, type Rect } from './ui.js';

const MIN_W = 200;
const MIN_H = 120;
const RESCAN_MS = 2_000;
const VOLUME_SAVE_MS = 100;

// One overlay per page, even if the script is injected twice.
const MARK = '__samjhaoLoaded';
const w = window as unknown as Record<string, unknown>;
if (!w[MARK]) {
  w[MARK] = true;
  main();
}

function main(): void {
  let video: HTMLVideoElement | null = null;
  let session: Session = { state: 'idle', tabId: null, sourceLang: 'auto', targetLang: 'hi-IN', code: null };
  let thisTab = false;
  const subtitles = new SubtitleState({ now: () => performance.now() });
  let subtitleTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (msg: ToBackground): void => {
    chrome.runtime.sendMessage(msg).catch(() => undefined);
  };

  let pendingPatch: Partial<Settings> = {};
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const flushSettings = (): void => {
    saveTimer = undefined;
    const patch = pendingPatch;
    pendingPatch = {};
    void saveSettings(patch).catch(() => undefined);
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

  chrome.runtime.onMessage.addListener((msg: unknown) => {
    if (!isMessageTo(msg, 'content')) return;
    if (msg.type === 'session') onSession(msg.session, true);
    else if (thisTab) onRelay(msg.event);
  });

  overlay.setSession(session, thisTab);
  chrome.runtime
    .sendMessage({ to: 'background', type: 'getState' } satisfies ToBackground)
    .then((reply: StateReply | null) => {
      if (reply) onSession(reply.session, reply.thisTab);
    })
    .catch(() => undefined);

  // ---- settings ----

  void loadSettings().then((s) => overlay.setSettings(s));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[SETTINGS_KEY]) overlay.setSettings(mergeSettings(changes[SETTINGS_KEY].newValue));
  });

  // ---- placement ----

  const resizeObserver = new ResizeObserver(() => schedule());
  let frame = 0;
  const schedule = (): void => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      update();
    });
  };

  const update = (): void => {
    const next = pickVideo();
    if (next !== video) {
      if (video) resizeObserver.unobserve(video);
      video = next;
      if (video) resizeObserver.observe(video);
    }
    overlay.layout(video ? visibleRect(video) : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
  };

  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', schedule, { passive: true });
  // New or replaced videos (single-page sites) are picked up by a slow rescan, never per frame.
  setInterval(() => {
    if (!document.hidden) update();
  }, RESCAN_MS);

  // A fullscreen element hides everything outside it, so the host moves inside it and back.
  document.addEventListener('fullscreenchange', () => {
    const fs = document.fullscreenElement;
    const parent = fs && !(fs instanceof HTMLVideoElement) ? fs : document.documentElement;
    if (overlay.host.parentNode !== parent) parent.append(overlay.host);
    update();
  });

  update();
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
