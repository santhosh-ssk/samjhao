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

.launcher {
  position: fixed;
  width: 40px; height: 40px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.85);
  background: rgba(16, 16, 20, 0.88);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
  cursor: grab;
  pointer-events: auto;
  touch-action: none;
  padding: 0;
  display: flex; align-items: center; justify-content: center;
  font-size: 18px; font-weight: 700;
}
.launcher.dragging { cursor: grabbing; }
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

.popover {
  position: fixed;
  width: 288px;
  max-height: calc(100vh - 16px);
  overflow: auto;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: rgba(16, 16, 20, 0.94);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.6);
  pointer-events: auto;
  display: flex; flex-direction: column; gap: 10px;
}
.title { margin: 0; font-size: 15px; font-weight: 700; }
.field { display: flex; flex-direction: column; gap: 4px; }
.label { font-size: 12px; color: #d0d0d0; }
.btn {
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  padding: 6px 10px;
  cursor: pointer;
}
.btn:hover { background: rgba(255, 255, 255, 0.16); }
.btn.primary { background: #ffd54a; color: #111; border-color: #ffd54a; font-weight: 700; }
.btn.primary.stop { background: #ff6b6b; border-color: #ff6b6b; }
.btn[aria-pressed="true"] { background: #fff; color: #111; }
.soon { display: block; font-size: 11px; opacity: 0.75; }
.row { display: flex; gap: 6px; }
.row > .btn { flex: 1; }
select {
  width: 100%;
  padding: 6px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: #1e1e24;
}
input[type="range"] { width: 100%; accent-color: #ffd54a; }
.status { margin: 0; font-size: 13px; }
.remaining { margin: 0; font-size: 12px; color: #d0d0d0; }

.subs {
  position: fixed;
  transform: translateX(-50%);
  pointer-events: none;
  text-align: center;
  display: flex; flex-direction: column; align-items: center; gap: 2px;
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
