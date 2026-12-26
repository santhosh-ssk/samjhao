// Pure: which transcript the Explain context may come from, for the tab asked about now. The service worker answers
// the side view's `videoControl` with it; the side view never decides from its own (latest-session) view.
import { videoKeyOf } from './video-key.js';

export interface SourceInput {
  /** The tab the side view asks about. */
  tabId: number;
  /** The tab's link now; undefined when the extension may not see it. */
  tabUrl: string | undefined;
  /** The tab keeps no history (incognito). */
  incognito: boolean;
  session: {
    tabId: number | null;
    /** Starting or live. */
    active: boolean;
    /** The tab the session's transcript lines were heard in (set when they are cleared at a start). */
    linesTabId: number | null;
  };
  /** The video key the session's history follows, null when none (Remember off, incognito). */
  sessionKey: string | null;
}

export interface ContextSource {
  /** The stored video to read sentences of; null for none (always null for an incognito tab). */
  key: string | null;
  /** The session's transcript lines may be used. */
  sessionLines: boolean;
}

/**
 * The session's stored key only while it is live on this tab, otherwise the key of the tab's current link. The
 * session's lines only when they were heard in this tab and the tab still shows their video: live there, or its link
 * still gives the session's key. An incognito session has no key, so its lines are used only while live on its tab.
 */
export function contextSource(i: SourceInput): ContextSource {
  const urlKey = videoKeyOf(i.tabUrl)?.key ?? null;
  const liveHere = i.session.active && i.session.tabId === i.tabId;
  const sameVideo = i.sessionKey !== null && urlKey === i.sessionKey;
  const sessionLines = i.session.linesTabId === i.tabId && (liveHere || sameVideo);
  if (i.incognito) return { key: null, sessionLines };
  return { key: liveHere && i.sessionKey !== null ? i.sessionKey : urlKey, sessionLines };
}
