/** Styles for the shadow root. Nothing here can reach the host page. */
export const UI_CSS = `
:host { all: initial; }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }

.root {
  font-family: system-ui, "Noto Sans", "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.4;
  color: #fff;
}
button, select, input { font: inherit; color: inherit; }
:focus { outline: none; }
:focus-visible { outline: 3px solid #ffd54a; outline-offset: 2px; }

.bar {
  position: fixed;
  padding: 4px 8px;
  overflow: hidden;
  background: rgba(16, 16, 20, 0.72);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  pointer-events: auto;
  transition: background-color 0.25s, box-shadow 0.25s;
}
.row {
  display: flex; flex-wrap: wrap; align-items: center;
  gap: 4px 8px;
  min-height: 32px;
}
.bar[data-mode="full"] .row, .bar[data-mode="full"] .controls { flex-wrap: nowrap; }
.row > *, .hint { transition: opacity 0.25s; }
/* a collapsed or faded bar only takes clicks on the chip, never on the player around it */
.bar.collapsed, .bar.faded { background: transparent; box-shadow: none; pointer-events: none; }
.bar.collapsed { padding: 4px; }
.bar.faded .row > :not(.chip), .bar.faded .hint { opacity: 0; }
.bar.faded .chip { opacity: 0.4; }
.chip {
  pointer-events: auto;
  position: relative;
  flex: none;
  width: 32px; height: 32px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.85);
  background: rgba(16, 16, 20, 0.88);
  cursor: pointer;
  padding: 0;
  display: flex; align-items: center; justify-content: center;
  font-size: 16px; font-weight: 700;
}
.chip:focus-visible { outline-offset: 0; }
.dot {
  position: absolute; right: -1px; bottom: -1px;
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid #101014;
  background: #9e9e9e;
}
.dot[data-state="starting"] { background: #ffb300; animation: pulse 1s ease-in-out infinite; }
.dot[data-state="live"] { background: #2ecc71; }
.dot[data-state="error"] { background: #ff4d4f; }
@keyframes pulse { 50% { opacity: 0.3; transform: scale(0.8); } }

.controls {
  flex: 0 1 auto;
  display: flex; flex-wrap: wrap; align-items: center;
  gap: 4px 6px;
  min-width: 0;
  max-width: 100%;
}
.group { display: flex; align-items: center; gap: 2px; }
.sep { color: #d0d0d0; }
.btn {
  height: 28px;
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: rgba(255, 255, 255, 0.08);
  border-radius: 6px;
  padding: 0 8px;
  cursor: pointer;
  font-size: 13px;
  white-space: nowrap;
}
.btn:hover { background: rgba(255, 255, 255, 0.16); }
.btn.primary { background: #ffd54a; color: #111; border-color: #ffd54a; font-weight: 700; }
.btn.primary.stop { background: #ff6b6b; border-color: #ff6b6b; }
.btn[aria-pressed="true"] { background: #fff; color: #111; }
.btn.size { width: 26px; padding: 0; font-weight: 700; }
.size-small { font-size: 11px; }
.size-medium { font-size: 14px; }
.size-large { font-size: 17px; }
/* the language lists give up width first, so the full bar stays one row from 720 px */
select {
  flex: 0 1 140px;
  width: 140px;
  min-width: 64px;
  height: 28px;
  padding: 0 4px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: #1e1e24;
  font-size: 13px;
}
.volume .icon { font-size: 14px; }
input[type="range"] { width: 90px; accent-color: #ffd54a; }
.status-area {
  flex: 1 1 0;
  min-width: 80px;
  text-align: right;
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.status-area .extra { color: #d0d0d0; }
.status-area .extra::before { content: " · "; }
.hint {
  margin-top: 4px;
  font-size: 13px;
  color: #ffd54a;
  white-space: normal;
}
.bar[data-mode="two-row"] .status-area, .bar[data-mode="compact"] .status-area { flex-basis: 100%; text-align: left; }
.bar[data-mode="compact"] .wide-only { display: none; }
.bar[data-mode="compact"] select { flex-basis: 110px; width: 110px; }

.subs {
  position: fixed;
  transform: translateX(-50%);
  pointer-events: none;
  text-align: center;
  display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 2px;
  overflow: hidden;
}
.subs > div {
  max-width: 100%;
  padding: 2px 10px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.78);
  text-shadow: 0 1px 2px #000;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.subs .orig { font-size: 0.68em; color: #e0e0e0; }
.subs .partial { font-size: 0.72em; color: #c8c8c8; font-style: italic; }
.subs .main { font-weight: 600; line-height: 1.3; }
.subs .mark { font-size: 0.55em; color: #ffd54a; font-weight: 400; margin-inline-start: 0.4em; }

.sketch {
  position: fixed;
  pointer-events: auto;
  background: rgba(20, 24, 40, 0.55);
  border: 2px dashed rgba(255, 255, 255, 0.6);
  display: flex; align-items: center; justify-content: center;
}
.sketch-note {
  max-width: min(420px, 90%);
  padding: 16px;
  border-radius: 12px;
  background: rgba(16, 16, 20, 0.92);
  text-align: center;
  display: flex; flex-direction: column; gap: 12px; align-items: center;
}
.sketch-note p { margin: 0; font-size: 15px; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
`;
