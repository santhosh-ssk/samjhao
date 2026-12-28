// The side view's Explain tab: status line, chalk board, caption, and one row of controls. The call lives here (not in
// the offscreen document); closing the side view or leaving the tab ends it. Text from the relay is set with
// textContent only.
import { Board } from './board.js';
import { ExplainCall, type CallStatus } from './explain-call.js';
import { NO_CONTEXT_TEXT, buildContext, CONTEXT_AFTER_SEC, CONTEXT_BEFORE_SEC } from './explain-context.js';
import { MIC_LOST_TEXT, endedText } from './explain-messages.js';
import { CancelToken, undoStart } from './explain-start.js';
import type { HistoryReader } from './history-read.js';
import { LOCAL_CODES, type ToBackground, type VideoControlReply } from './messages.js';
import { remainingText } from './panel-view.js';
import { isRelayUrl, loadSettings } from './settings.js';
import type { Transcript } from './transcript.js';

export interface ExplainTabDeps {
  activeTabId(): Promise<number | null>;
  /** The side view's current video (the latest session's), for the Start check. */
  currentKey(): string | null;
  transcript(): Transcript;
  reader: HistoryReader;
}

export interface ExplainTab {
  /** The Explain tab was left (or the side view is closing): the call ends. */
  leave(): void;
  /** The transcript or the stored history changed: Start may become possible. */
  refresh(): void;
}

const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

const STATUS: Record<CallStatus, string> = {
  connecting: 'Connecting…',
  ready: 'Ready: type a question below.',
  muted: 'Ready (microphone muted)',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
};

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

export function initExplainTab(deps: ExplainTabDeps): ExplainTab {
  const status = $<HTMLParagraphElement>('xStatus');
  const caption = $<HTMLParagraphElement>('xCaption');
  const startBtn = $<HTMLButtonElement>('xStart');
  const stopBtn = $<HTMLButtonElement>('xStop');
  const muteBtn = $<HTMLButtonElement>('xMute');
  const clearBtn = $<HTMLButtonElement>('xClear');
  const backBtn = $<HTMLButtonElement>('xBack');
  const barge = $<HTMLInputElement>('xBarge');
  const askForm = $<HTMLFormElement>('xAskForm');
  const askInput = $<HTMLInputElement>('xAsk');
  const remaining = $<HTMLParagraphElement>('xRemaining');
  const board = new Board($<HTMLDivElement>('xBoard'));

  let call: ExplainCall | null = null;
  let starting = false;
  /** The start in progress, cancelled when the tab is left or the side view closes before the call exists. */
  let pendingStart: CancelToken | null = null;
  /** The relay stopped hearing the microphone: questions are typed for the rest of the call. */
  let micLost = false;
  let callTabId: number | null = null;
  let micTabOpened = false;
  let available = true;
  let endedLine: string | null = null;

  const send = (msg: ToBackground): Promise<unknown> => chrome.runtime.sendMessage(msg).catch(() => null);

  function render(s?: CallStatus): void {
    const live = call !== null;
    startBtn.textContent = live ? 'End' : 'Start explain';
    startBtn.classList.toggle('stop', live);
    startBtn.disabled = starting || (!live && !available);
    stopBtn.hidden = !(live && call?.speaking());
    muteBtn.disabled = !(live && call?.hasMic);
    askForm.hidden = !(live && !call?.hasMic);
    if (s !== undefined) status.textContent = s === 'ready' && micLost ? MIC_LOST_TEXT : STATUS[s];
    else if (!live && !starting) status.textContent = endedLine ?? (available ? 'Ready' : NO_CONTEXT_TEXT);
  }

  board.onChange = () => {
    caption.textContent = board.caption();
    if (call) call.refresh();
  };

  async function getMic(): Promise<MediaStream | null | 'asked'> {
    try {
      return await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    } catch {
      // Chrome may not show the prompt in a side view: a full tab asks once, then Start is pressed again
      if (!micTabOpened) {
        micTabOpened = true;
        void chrome.tabs.create({ url: chrome.runtime.getURL('mic.html') }).catch(() => undefined);
        return 'asked';
      }
      return null; // still none: the call runs without it
    }
  }

  async function start(defaultVoice = false): Promise<void> {
    if (call || starting) return;
    starting = true;
    endedLine = null;
    micLost = false;
    const token = new CancelToken();
    pendingStart = token;
    render();
    status.textContent = 'Starting…';
    try {
      const tabId = await deps.activeTabId();
      if (token.cancelled) return;
      const settings = await loadSettings();
      if (token.cancelled) return;
      if (tabId === null) {
        endedLine = NO_CONTEXT_TEXT;
        return;
      }
      if (!isRelayUrl(settings.relayUrl)) {
        endedLine = endedText(LOCAL_CODES.badRelayUrl);
        return;
      }
      const mic = await getMic();
      if (mic === 'asked') {
        if (!token.cancelled) endedLine = 'Allow the microphone in the tab that just opened, then press Start explain again.';
        return;
      }
      /** This start will not become a call: the microphone is released and the video goes on as it was. */
      const undo = (reply: VideoControlReply | null): void => {
        const u = undoStart({ mic: mic !== null, paused: reply });
        if (u.stopMic) for (const tr of mic?.getTracks() ?? []) tr.stop();
        if (u.playVideo) void send({ to: 'background', type: 'videoControl', tabId, action: 'play' });
      };
      // left while the microphone prompt was open: the video is not paused at all
      if (token.cancelled) return undo(null);
      const reply = (await send({ to: 'background', type: 'videoControl', tabId, action: 'pause' })) as VideoControlReply | null;
      if (token.cancelled) return undo(reply);
      const t = reply?.videoSec ?? null;
      let stored = null;
      if (reply && !reply.incognito && reply.key !== null) {
        const key = reply.key;
        stored = await (t === null
          ? deps.reader.getSentences(key)
          : deps.reader.getSentences(key, Math.max(0, t - CONTEXT_BEFORE_SEC), t + CONTEXT_AFTER_SEC)
        ).catch(() => null);
        if (token.cancelled) return undo(reply);
      }
      // the session's lines only when the service worker says they are this tab's current video's
      const context = buildContext(t, stored, reply?.sessionLines === true ? deps.transcript().entries : []);
      if (!context) {
        undo(reply);
        available = false;
        return;
      }
      callTabId = tabId;
      const speaker = defaultVoice ? '' : settings.voiceSpeaker;
      try {
        call = new ExplainCall({
          relayUrl: settings.relayUrl,
          devUser: settings.devUser,
          lang: settings.targetLang,
          speaker,
          context,
          mic,
          board,
          interruptBySpeaking: () => barge.checked,
          ui: {
            status: (s) => render(s),
            remaining: (sec) => {
              remaining.textContent = remainingText(sec);
              remaining.hidden = false;
            },
            answerFailed: () => {
              caption.textContent = "Couldn't finish that answer. Ask again.";
            },
            micLost: () => {
              // the call's next status shows the text box and the line
              micLost = true;
              muteBtn.setAttribute('aria-pressed', 'false');
              muteBtn.textContent = 'Mute microphone';
            },
            ended: (code) => {
              call = null;
              muteBtn.setAttribute('aria-pressed', 'false');
              muteBtn.textContent = 'Mute microphone';
              // the saved voice is not offered any more: once more with the relay's default
              if (code === 'bad_speaker' && speaker !== '') {
                void start(true);
                return;
              }
              endedLine = endedText(code);
              render();
            },
          },
        });
      } catch {
        call = null;
        undo(reply);
        endedLine = endedText('internal');
      }
    } finally {
      if (pendingStart === token) pendingStart = null;
      // a cancelled start leaves the status at Ready
      if (token.cancelled) endedLine = null;
      starting = false;
      render();
    }
  }

  /** Ends the call, or cancels a start that is still waiting for the microphone or the service worker. */
  function endCall(): void {
    pendingStart?.cancel();
    call?.end(null);
  }

  startBtn.addEventListener('click', () => {
    if (call) endCall();
    else void start();
  });
  stopBtn.addEventListener('click', () => call?.stop());
  muteBtn.addEventListener('click', () => {
    if (!call) return;
    const muted = muteBtn.getAttribute('aria-pressed') !== 'true';
    call.setMuted(muted);
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.textContent = muted ? 'Unmute microphone' : 'Mute microphone';
  });
  clearBtn.addEventListener('click', () => board.clear());
  backBtn.addEventListener('click', () => {
    endCall();
    void (async () => {
      const tabId = callTabId ?? (await deps.activeTabId());
      if (tabId !== null) void send({ to: 'background', type: 'videoControl', tabId, action: 'play' });
    })();
  });
  askForm.addEventListener('submit', (e) => {
    e.preventDefault();
    call?.ask(askInput.value);
    askInput.value = '';
  });
  window.addEventListener('pagehide', endCall);

  let checkRun = 0;
  async function refreshAvailability(): Promise<void> {
    if (call || starting) return;
    const n = ++checkRun;
    let ok = deps.transcript().entries.length > 0;
    const key = deps.currentKey();
    if (!ok && key !== null) ok = (await deps.reader.getSentences(key).catch(() => [])).length > 0;
    if (n !== checkRun) return;
    available = ok;
    render();
  }

  render();
  void refreshAvailability();
  return {
    leave: endCall,
    refresh: () => void refreshAvailability(),
  };
}
