// Pure checks on who sent a message to the service worker; background.ts applies them.

/** The `chrome.runtime.MessageSender` fields the checks use. */
export interface SenderInfo {
  id?: string;
  tab?: unknown;
  frameId?: number;
  url?: string;
  documentLifecycle?: string;
}

/**
 * `content`: the content script in the top frame of an active (not prerendered or cached) page. `offscreen`: the
 * offscreen document. `page`: another of the extension's own pages outside a tab (the side view). Anything else is
 * `null` and gets no answer.
 */
export type SenderKind = 'content' | 'offscreen' | 'page' | null;

const ALLOWED: Record<Exclude<SenderKind, null>, readonly string[]> = {
  // a web page can make its content script send these, so neither may start, stop or change anything
  content: ['getState', 'openSidePanel'],
  offscreen: ['offscreenStatus', 'offscreenRelay', 'offscreenTiming', 'offscreenVoiceStats'],
  page: ['start', 'stop', 'clearTranscript'],
};

function extensionPath(url: string | undefined, extensionId: string): string | null {
  if (url === undefined) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'chrome-extension:' && u.host === extensionId ? u.pathname : null;
  } catch {
    return null;
  }
}

export function senderKind(sender: SenderInfo, extensionId: string): SenderKind {
  if (sender.id !== extensionId) return null;
  const path = extensionPath(sender.url, extensionId);
  if (sender.tab !== undefined) {
    // an extension page opened in a tab is neither a content script nor the side view
    if (path !== null) return null;
    return sender.frameId === 0 && sender.documentLifecycle === 'active' ? 'content' : null;
  }
  if (path === null) return null;
  return path === '/offscreen.html' ? 'offscreen' : 'page';
}

/** True when a message of `type` from `sender` may be handled. */
export function acceptMessage(type: string, sender: SenderInfo, extensionId: string): boolean {
  const kind = senderKind(sender, extensionId);
  return kind !== null && ALLOWED[kind].includes(type);
}

/** True when an offscreen message's session id is the current session's: late events of an older one are dropped. */
export function isCurrentSession(id: unknown, current: string | null): boolean {
  return typeof id === 'string' && id !== '' && current !== null && id === current;
}
