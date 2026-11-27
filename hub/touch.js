// Touch-screen support for the hub.
//
// The apps (egui on a canvas) already take taps, drags and pinches, but a touch screen has no
// keyboard and no right button, and the browser's own gestures (pull-to-refresh, page zoom,
// long-press text selection) get in the way. This module:
//  - stops those browser gestures inside each app frame;
//  - adds a floating toolbar (touch devices) with shortcut keys sent into the app, sticky
//    Ctrl/Shift/Alt, a box to type any shortcut, and a one-shot "right-click the next tap".
// Keys are sent as keyboard events into the app's frame, which egui handles like real keys.

const HUB = window.CraftHub;
const $ = (s, el = document) => el.querySelector(s);
const isTouch = matchMedia("(any-pointer: coarse)").matches || navigator.maxTouchPoints > 0;
const KEY = "crafthub.touchbar";
const store = {
  get(k, d) { try { const v = localStorage.getItem(`${KEY}.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`${KEY}.${k}`, JSON.stringify(v)); } catch {} },
};
document.body.classList.toggle("touch", isTouch);

// ---------------------------------------------------------------- browser gestures inside apps
const FRAME_CSS = `
  html, body { overscroll-behavior: none; }
  canvas { touch-action: none; }
  body { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; }`;
function prepareFrame(f) {
  const apply = () => {
    try {
      const d = f.contentDocument;
      if (!d?.head || d.getElementById("crafthub-touch")) return;
      const st = d.createElement("style"); st.id = "crafthub-touch"; st.textContent = FRAME_CSS; d.head.appendChild(st);
    } catch { /* not same-origin: nothing to do */ }
  };
  f.addEventListener("load", apply); apply();
}
const stage = $("#stage");
stage.querySelectorAll("iframe").forEach(prepareFrame);
new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => n.tagName === "IFRAME" && prepareFrame(n))))
  .observe(stage, { childList: true });

// ---------------------------------------------------------------- sending keys into the app
const KEYS = {
  " ": { code: "Space", keyCode: 32 }, Delete: { code: "Delete", keyCode: 46 }, Backspace: { code: "Backspace", keyCode: 8 },
  Escape: { code: "Escape", keyCode: 27 }, Enter: { code: "Enter", keyCode: 13 }, Tab: { code: "Tab", keyCode: 9 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 }, ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 }, ArrowDown: { code: "ArrowDown", keyCode: 40 },
};
function keyInfo(key) {
  if (KEYS[key]) return { key, ...KEYS[key] };
  const ch = key.length === 1 ? key : key;
  const up = ch.toUpperCase();
  if (/^[A-Z]$/.test(up)) return { key: ch, code: `Key${up}`, keyCode: up.charCodeAt(0) };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0) };
  const punct = { "=": ["Equal", 187], "-": ["Minus", 189], "[": ["BracketLeft", 219], "]": ["BracketRight", 221], ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191], ";": ["Semicolon", 186], "'": ["Quote", 222], "\\": ["Backslash", 220], "`": ["Backquote", 192] };
  if (punct[ch]) return { key: ch, code: punct[ch][0], keyCode: punct[ch][1] };
  return { key: ch, code: "", keyCode: 0 };
}
function appFrame() { const id = HUB.current; return id ? HUB.frameOf(id) : null; }

function sendKey(key, mods = {}) {
  const f = appFrame(); if (!f) return false;
  let w, d; try { w = f.contentWindow; d = w.document; } catch { return false; }
  w.focus();
  const target = d.activeElement && d.activeElement !== d.body ? d.activeElement : d.querySelector("canvas") || d.body;
  const k = keyInfo(mods.shiftKey && key.length === 1 ? key.toUpperCase() : key);
  const init = { key: k.key, code: k.code, keyCode: k.keyCode, which: k.keyCode, bubbles: true, cancelable: true,
    ctrlKey: !!mods.ctrlKey, shiftKey: !!mods.shiftKey, altKey: !!mods.altKey, metaKey: false, view: w };
  target.dispatchEvent(new w.KeyboardEvent("keydown", init));
  target.dispatchEvent(new w.KeyboardEvent("keyup", init));
  return true;
}

// ---------------------------------------------------------------- the next tap: right-click or modifier-click
// FilmCraft/EffectCraft: the tap becomes the app's own `ui.click {x, y, button, modifiers}` (in
// points), which works on touch screens. Other apps: synthetic mouse events (best effort).
let armedRight = false, synth = false, disarmFrame = null;
const BLOCK = ["pointerdown", "pointerup", "pointermove", "pointercancel", "touchstart", "touchmove", "touchend", "touchcancel", "mousedown", "mouseup", "click", "contextmenu"];
const modList = m => [m.ctrlKey && "ctrl", m.shiftKey && "shift", m.altKey && "alt"].filter(Boolean);

async function clickInApp(w, app, cx, cy, button, mods) {
  const api = w[app];
  if (api?.request && (app === "filmcraft" || app === "effectcraft")) {
    const ins = await api.request("ui.inspect", {});
    const win = Array.isArray(ins?.window) ? ins.window : [ins?.window?.width, ins?.window?.height];
    const canvas = w.document.querySelector("canvas");
    const k = win?.[0] ? canvas.clientWidth / win[0] : 1;
    const r = canvas.getBoundingClientRect();
    const x = (cx - r.left) / k, y = (cy - r.top) / k; // points
    // The apps take modifiers as flags: {ctrl, shift, alt, command}.
    const flags = { ctrl: mods.includes("ctrl"), command: mods.includes("ctrl"), shift: mods.includes("shift"), alt: mods.includes("alt") };
    // Click the element under the tap by its automation id: that is what the apps' context menus
    // answer to (EffectCraft ignores a positional right-click). Smallest first; for a right-click
    // that opens no menu, try the next larger element (a label inside a row → the row).
    let hits = [];
    try {
      for (const e of await api.request("ui.elements", {})) {
        const [ex, ey, ew, eh] = e.rect || [];
        if (x >= ex && x <= ex + ew && y >= ey && y <= ey + eh) hits.push({ id: e.id, a: ew * eh });
      }
    } catch {}
    hits.sort((p, q) => p.a - q.a);
    if (!hits.length) { await api.request("ui.click", { x, y, button, modifiers: flags }); return; }
    if (button !== "right") { await api.request("ui.click", { id: hits[0].id, button, modifiers: flags }); return; }
    const ids = async () => new Set((await api.request("ui.elements", {})).map(e => e.id));
    for (const h of hits.slice(0, 4)) {
      const before = await ids();
      try { await api.request("ui.click", { id: h.id, button, modifiers: flags }); } catch { continue; }
      let opened = false;
      for (let t = 0; t < 8 && !opened; t++) {
        await new Promise(r => setTimeout(r, 100));
        opened = [...(await ids())].some(i => !before.has(i) && /menu/i.test(i));
      }
      if (opened) break;
    }
    return;
  }
  const d = w.document, c = d.elementFromPoint(cx, cy) || d.querySelector("canvas");
  const btn = button === "right" ? 2 : 0;
  const o = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: btn, buttons: btn === 2 ? 2 : 1, view: w,
    ctrlKey: mods.includes("ctrl"), shiftKey: mods.includes("shift"), altKey: mods.includes("alt") };
  synth = true;
  try {
    c.dispatchEvent(new w.PointerEvent("pointerdown", { ...o, pointerType: "mouse", isPrimary: true }));
    c.dispatchEvent(new w.MouseEvent("mousedown", o));
    c.dispatchEvent(new w.PointerEvent("pointerup", { ...o, buttons: 0, pointerType: "mouse", isPrimary: true }));
    c.dispatchEvent(new w.MouseEvent("mouseup", { ...o, buttons: 0 }));
    if (btn === 2) c.dispatchEvent(new w.MouseEvent("contextmenu", o)); else c.dispatchEvent(new w.MouseEvent("click", o));
  } finally { synth = false; }
}

// Intercept the next tap in the app frame while right-click or a modifier is armed.
function armTap() {
  disarmFrame?.(); disarmFrame = null;
  const want = armedRight || modList(mods).length > 0;
  if (!want) return;
  const app = HUB.current, f = appFrame(); if (!f) return;
  let w; try { w = f.contentWindow; } catch { return; }
  let fired = false;
  const block = e => {
    if (synth) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (fired || !(e.type === "pointerup" || e.type === "touchend" || e.type === "mouseup")) return;
    const pt = e.changedTouches?.[0] || e;
    fired = true;
    const button = armedRight ? "right" : "left", m = modList(mods);
    clickInApp(w, app, pt.clientX, pt.clientY, button, m).catch(err => console.warn("touch click:", err));
    // Let the rest of this tap's events pass, then release.
    setTimeout(() => { armedRight = false; clearMods(); }, 350);
  };
  BLOCK.forEach(t => w.addEventListener(t, block, { capture: true, passive: false }));
  disarmFrame = () => BLOCK.forEach(t => w.removeEventListener(t, block, { capture: true }));
}
function armRightClick(on) { armedRight = on; renderBar(); armTap(); }

// ---------------------------------------------------------------- the toolbar
const mods = { ctrlKey: false, shiftKey: false, altKey: false };
const bar = document.createElement("div");
bar.id = "touchbar"; bar.hidden = true;
bar.innerHTML = `
  <span class="grip" title="ลากเพื่อย้าย">⠿</span>
  <div class="keys">
    <button data-key="z" data-ctrl title="Undo (Ctrl+Z)">↶</button>
    <button data-key="z" data-ctrl data-shift title="Redo (Ctrl+Shift+Z)">↷</button>
    <button data-key=" " title="เล่น/หยุด (Space)">⏯</button>
    <button data-key="Delete" title="ลบ (Delete)">⌫</button>
    <button data-key="Escape" title="ยกเลิก (Esc)">Esc</button>
    <button data-right title="คลิกขวาที่จุดที่แตะครั้งถัดไป">🖱</button>
    <button data-mod="ctrlKey" title="Ctrl: ใช้กับปุ่มหรือการแตะครั้งถัดไป">Ctrl</button>
    <button data-mod="shiftKey" title="Shift: ใช้กับปุ่มหรือการแตะครั้งถัดไป (เช่น เลือกหลายคลิป)">⇧</button>
    <button data-mod="altKey" title="Alt: ใช้กับปุ่มหรือการแตะครั้งถัดไป">Alt</button>
    <button data-type title="พิมพ์ปุ่มลัด (ตัวอักษร)">⌨</button>
    <input class="typer" aria-label="พิมพ์ปุ่มลัด" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" hidden>
  </div>
  <button class="fold" title="ย่อ/ขยาย">⌄</button>`;
document.body.appendChild(bar);

const enabled = () => store.get("on", isTouch);
function renderBar() {
  bar.hidden = !(enabled() && HUB.current);
  bar.classList.toggle("folded", !!store.get("folded", false));
  for (const b of bar.querySelectorAll("[data-mod]")) b.classList.toggle("on", mods[b.dataset.mod]);
  bar.querySelector("[data-right]").classList.toggle("on", armedRight);
  const pos = store.get("pos", null);
  if (pos) { bar.style.left = `${Math.min(Math.max(0, pos[0]), innerWidth - 60)}px`; bar.style.top = `${Math.min(Math.max(0, pos[1]), innerHeight - 50)}px`; bar.style.bottom = "auto"; }
}
// Buttons must not take the focus from the app frame, or the app ignores the keys.
bar.addEventListener("pointerdown", e => { if (!e.target.closest(".typer")) e.preventDefault(); });
bar.addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.classList.contains("fold")) { store.set("folded", !store.get("folded", false)); renderBar(); return; }
  if (b.dataset.mod) { mods[b.dataset.mod] = !mods[b.dataset.mod]; renderBar(); armTap(); return; }
  if (b.dataset.right !== undefined) { armRightClick(!armedRight); return; }
  if (b.dataset.type !== undefined) {
    const t = $(".typer", bar); t.hidden = !t.hidden; if (!t.hidden) { t.value = ""; t.focus(); } return;
  }
  if (b.dataset.key !== undefined) {
    sendKey(b.dataset.key, { ctrlKey: mods.ctrlKey || b.dataset.ctrl !== undefined, shiftKey: mods.shiftKey || b.dataset.shift !== undefined, altKey: mods.altKey });
    clearMods();
  }
});
function clearMods() { mods.ctrlKey = mods.shiftKey = mods.altKey = false; renderBar(); armTap(); }
// The typing box: each character typed becomes a shortcut key (with the sticky modifiers).
const typer = $(".typer", bar);
typer.addEventListener("input", () => {
  const v = typer.value; typer.value = "";
  for (const ch of v) sendKey(ch, { ...mods });
  if (v) clearMods();
});
typer.addEventListener("keydown", e => {
  if (["Enter", "Backspace", "Escape", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key) && !typer.value) {
    e.preventDefault();
    if (e.key === "Enter" || e.key === "Escape") { typer.hidden = true; return; }
    sendKey(e.key, { ...mods }); clearMods();
  }
});
typer.addEventListener("blur", () => setTimeout(() => { typer.hidden = true; }, 150));

// Drag by the grip.
let drag = null;
$(".grip", bar).addEventListener("pointerdown", e => {
  const r = bar.getBoundingClientRect();
  drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, id: e.pointerId };
  e.target.setPointerCapture(e.pointerId);
});
$(".grip", bar).addEventListener("pointermove", e => {
  if (!drag || e.pointerId !== drag.id) return;
  const x = Math.min(Math.max(0, e.clientX - drag.dx), innerWidth - bar.offsetWidth);
  const y = Math.min(Math.max(0, e.clientY - drag.dy), innerHeight - bar.offsetHeight);
  bar.style.left = `${x}px`; bar.style.top = `${y}px`; bar.style.bottom = "auto";
});
$(".grip", bar).addEventListener("pointerup", () => {
  if (!drag) return; drag = null;
  const r = bar.getBoundingClientRect(); store.set("pos", [Math.round(r.left), Math.round(r.top)]);
});
addEventListener("resize", renderBar);

HUB.onChange(() => { armedRight = false; mods.ctrlKey = mods.shiftKey = mods.altKey = false; renderBar(); armTap(); });
renderBar();

window.CraftTouch = {
  isTouch,
  get enabled() { return enabled(); },
  set(on) { store.set("on", !!on); renderBar(); },
  sendKey,
};
