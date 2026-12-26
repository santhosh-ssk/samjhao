// Bundles the extension into dist/, copies the manifest and pages, draws the icons, and checks that every file the
// manifest names exists in dist/.
import * as esbuild from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, 'src');
const dist = join(here, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'icons'), { recursive: true });

const common = { bundle: true, target: 'chrome116', outdir: dist, logLevel: 'warning', legalComments: 'none' };
// Content scripts cannot be modules; the worklet must be one self-contained file.
await esbuild.build({ ...common, format: 'iife', entryPoints: [join(src, 'content.ts'), join(src, 'pcm-worklet.ts')] });
await esbuild.build({
  ...common,
  format: 'esm',
  entryPoints: ['background.ts', 'offscreen.ts', 'options.ts', 'sidepanel.ts', 'mic.ts'].map((f) => join(src, f)),
});

copyFileSync(join(here, 'manifest.json'), join(dist, 'manifest.json'));
for (const f of ['offscreen.html', 'options.html', 'sidepanel.html', 'mic.html', 'page.css']) copyFileSync(join(src, f), join(dist, f));
for (const size of [16, 48, 128]) writeFileSync(join(dist, 'icons', `icon${size}.png`), icon(size));

checkManifest();

/** Every path named in dist/manifest.json, and every script or stylesheet an HTML page loads, must exist. */
function checkManifest() {
  const m = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
  const files = [
    m.background.service_worker,
    m.side_panel.default_path,
    m.options_page,
    ...Object.values(m.icons),
    ...Object.values(m.action.default_icon),
    ...m.content_scripts.flatMap((c) => [...(c.js ?? []), ...(c.css ?? [])]),
    'offscreen.html',
    'mic.html',
    'pcm-worklet.js',
  ];
  for (const page of ['offscreen.html', 'options.html', 'sidepanel.html', 'mic.html']) {
    const html = readFileSync(join(dist, page), 'utf8');
    for (const [, ref] of html.matchAll(/(?:src|href)="([^"]+)"/g)) files.push(ref);
  }
  const missing = files.filter((f) => !existsSync(join(dist, f)));
  if (missing.length) {
    console.error(`dist/ is missing files named by the manifest or pages: ${missing.join(', ')}`);
    process.exit(1);
  }
}

/** A round saffron icon with a dark ring, drawn as an RGBA PNG. */
function icon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const r = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const i = (y * size + x) * 4;
      const alpha = Math.max(0, Math.min(1, r - d));
      const ring = d > r * 0.72;
      const inner = d < r * 0.3;
      const [R, G, B] = ring ? [0x1a, 0x1a, 0x24] : inner ? [0xff, 0xff, 0xff] : [0xff, 0x99, 0x33];
      rgba[i] = R;
      rgba[i + 1] = G;
      rgba[i + 2] = B;
      rgba[i + 3] = Math.round(alpha * 255);
    }
  }
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
