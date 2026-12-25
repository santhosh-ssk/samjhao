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
button { font: inherit; color: inherit; }
:focus { outline: none; }
:focus-visible { outline: 3px solid #ffd54a; outline-offset: 2px; }

.fab {
  position: fixed;
  pointer-events: auto;
  width: 40px; height: 40px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.85);
  background: rgba(16, 16, 20, 0.88);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  cursor: pointer;
  padding: 0;
  display: flex; align-items: center; justify-content: center;
  font-size: 18px; font-weight: 700;
  touch-action: none;
  transition: opacity 0.25s;
}
.fab.dragging { cursor: grabbing; }
.fab.faded { opacity: 0.4; }
.fab:focus-visible { outline-offset: 0; }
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

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
`;
