// Pure: the key a video is remembered by. YouTube videos are `youtube:<id>` whatever form the link takes; any other
// page is its origin, path and query, without the fragment and the usual tracking parameters.

export interface VideoKey {
  key: string;
  /** The page link as seen (for "Open"), http(s) only. */
  url: string;
  /** The host, for display. */
  site: string;
}

/** Longest link kept; anything longer is not remembered. */
export const MAX_URL_CHARS = 2_000;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);
const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,20}$/;
const TRACKING = new Set(['si', 'feature', 't', 'start']);

function youtubeId(u: URL): string | null {
  const host = u.hostname.toLowerCase();
  let id: string | null = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1] ?? null;
  else if (YOUTUBE_HOSTS.has(host)) {
    const parts = u.pathname.split('/');
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else if (parts[1] === 'shorts' || parts[1] === 'embed' || parts[1] === 'live') id = parts[2] ?? null;
  }
  return id !== null && YOUTUBE_ID.test(id) ? id : null;
}

/** The parts of a video element `youtubeAdShowing` reads. */
interface ClosestElement {
  closest(selectors: string): { classList: { contains(token: string): boolean } } | null;
}

/**
 * YouTube plays an advertisement in the same video element as the video; meanwhile its player element carries the
 * class `ad-showing`. A page on any other site is never treated as showing one.
 */
export function youtubeAdShowing(host: string, video: ClosestElement): boolean {
  if (!YOUTUBE_HOSTS.has(host.toLowerCase())) return false;
  return video.closest('.html5-video-player')?.classList.contains('ad-showing') === true;
}

/** The video key of a page link, or null for a link that is not http(s) or not a valid URL. */
export function videoKeyOf(raw: unknown): VideoKey | null {
  if (typeof raw !== 'string' || raw.length > MAX_URL_CHARS) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const site = u.hostname.toLowerCase();
  u.username = '';
  u.password = '';
  const url = u.href;
  const yt = youtubeId(u);
  if (yt !== null) return { key: `youtube:${yt}`, url, site };
  const params = new URLSearchParams();
  for (const [name, value] of u.searchParams) {
    if (TRACKING.has(name) || name.toLowerCase().startsWith('utm_')) continue;
    params.append(name, value);
  }
  const query = params.toString();
  return { key: `${u.origin}${u.pathname}${query === '' ? '' : `?${query}`}`, url, site };
}
