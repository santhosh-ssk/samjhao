// The drawing-command rule of the Explain board. The relay checks every command before a `step` is sent and the
// extension checks it again before anything is drawn: server/src/draw.ts and extension/src/draw.ts are the same file
// (a test compares them), so a change goes into both.

export const BOARD_W = 480;
export const BOARD_H = 540;
export const MAX_DRAWS = 4;
export const MAX_TEXT = 60;
export const MAX_PATH = 600;
export const COLORS = ['white', 'yellow', 'blue', 'green', 'red', 'orange'] as const;
export type Color = (typeof COLORS)[number];

const ID = /^[A-Za-z0-9_-]{1,24}$/;
/** Path commands M L H V C S Q T A Z (either case), digits, `.`, `-`, `,` and spaces; nothing else. */
const PATH = /^[MLHVCSQTAZmlhvcsqtaz0-9., -]+$/;

interface Style {
  id?: string;
  color: Color;
  sw: number;
}

export type DrawCommand =
  | (Style & { t: 'line' | 'arrow'; x1: number; y1: number; x2: number; y2: number })
  | (Style & { t: 'rect'; x: number; y: number; w: number; h: number })
  | (Style & { t: 'circle'; cx: number; cy: number; r: number })
  | (Style & { t: 'ellipse'; cx: number; cy: number; rx: number; ry: number })
  | (Style & { t: 'path'; d: string })
  | (Style & { t: 'text'; x: number; y: number; text: string; size: number })
  | (Style & { t: 'brace'; x1: number; y1: number; x2: number; y2: number; label?: string })
  | { t: 'highlight' | 'erase'; ref: string }
  | { t: 'clear' };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const round = (n: number): number => Math.round(n * 10) / 10;

/** Text with control characters removed and spaces collapsed, cut to `max` characters (code points). */
function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s === '') return null;
  return Array.from(s).slice(0, max).join('');
}

/**
 * One drawing command, or null when it fails the rule. Numbers must be finite and are clamped to the 480×540 board;
 * a bad `id` or `ref` drops the command; an unknown colour, a missing or bad `sw` or `size` takes its default.
 */
export function validateDraw(raw: unknown): DrawCommand | null {
  if (!isObj(raw) || typeof raw.t !== 'string') return null;
  const t = raw.t;
  if (t === 'clear') return { t: 'clear' };
  if (t === 'highlight' || t === 'erase') {
    return typeof raw.ref === 'string' && ID.test(raw.ref) ? { t, ref: raw.ref } : null;
  }
  if (raw.id !== undefined && (typeof raw.id !== 'string' || !ID.test(raw.id))) return null;
  const style: Style = {
    ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
    color: COLORS.includes(raw.color as Color) ? (raw.color as Color) : 'white',
    sw: isNum(raw.sw) ? round(clamp(raw.sw, 1, 8)) : 3,
  };
  const nums = (...keys: string[]): number[] | null => {
    const out: number[] = [];
    for (const k of keys) {
      const v = raw[k];
      if (!isNum(v)) return null;
      out.push(v);
    }
    return out;
  };
  const x = (n: number): number => round(clamp(n, 0, BOARD_W));
  const y = (n: number): number => round(clamp(n, 0, BOARD_H));
  switch (t) {
    case 'line':
    case 'arrow':
    case 'brace': {
      const n = nums('x1', 'y1', 'x2', 'y2');
      if (!n) return null;
      const [x1, y1, x2, y2] = n as [number, number, number, number];
      const pts = { x1: x(x1), y1: y(y1), x2: x(x2), y2: y(y2) };
      if (t !== 'brace') return { t, ...style, ...pts };
      if (raw.label !== undefined && typeof raw.label !== 'string') return null;
      const label = raw.label === undefined ? null : cleanText(raw.label, MAX_TEXT);
      return { t, ...style, ...pts, ...(label ? { label } : {}) };
    }
    case 'rect': {
      const n = nums('x', 'y', 'w', 'h');
      if (!n) return null;
      const [rx, ry, w, h] = n as [number, number, number, number];
      const left = x(rx);
      const top = y(ry);
      return { t, ...style, x: left, y: top, w: round(clamp(w, 0, BOARD_W - left)), h: round(clamp(h, 0, BOARD_H - top)) };
    }
    case 'circle': {
      const n = nums('cx', 'cy', 'r');
      if (!n) return null;
      const [cx, cy, r] = n as [number, number, number];
      return { t, ...style, cx: x(cx), cy: y(cy), r: round(clamp(r, 0, BOARD_W / 2)) };
    }
    case 'ellipse': {
      const n = nums('cx', 'cy', 'rx', 'ry');
      if (!n) return null;
      const [cx, cy, rx, ry] = n as [number, number, number, number];
      return { t, ...style, cx: x(cx), cy: y(cy), rx: round(clamp(rx, 0, BOARD_W / 2)), ry: round(clamp(ry, 0, BOARD_H / 2)) };
    }
    case 'path': {
      const d = raw.d;
      if (typeof d !== 'string' || d.length > MAX_PATH || !PATH.test(d) || !/^\s*[Mm]/.test(d)) return null;
      return { t, ...style, d: d.trim() };
    }
    case 'text': {
      const n = nums('x', 'y');
      const text = cleanText(raw.text, MAX_TEXT);
      if (!n || text === null) return null;
      const [tx, ty] = n as [number, number];
      const size = isNum(raw.size) ? round(clamp(raw.size, 12, 40)) : 20;
      return { t, ...style, x: x(tx), y: y(ty), text, size };
    }
    default:
      return null;
  }
}

/** The `draw` list of one step: the first 4 entries are checked, those that fail are dropped, the rest kept. */
export function validateDraws(raw: unknown): DrawCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: DrawCommand[] = [];
  for (const item of raw.slice(0, MAX_DRAWS)) {
    const c = validateDraw(item);
    if (c) out.push(c);
  }
  return out;
}
