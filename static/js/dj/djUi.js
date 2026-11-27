// DJ Mode (preview mockup): small DOM helpers shared by the views, the icon
// set, the waveform drawing and the envelope editor (the volume, per-stem
// and tempo envelopes and the transition lanes are all one component).

import { t } from "../i18n.js";
import { envMove, envRemove, envAdd } from "./djModel.js";

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export function button(cls, onClick) {
  const b = el("button", cls);
  b.type = "button";
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

/**
 * A button that acts the moment it is pressed, as a DJ's pads do: on the
 * primary pointer's pointerdown, not on the click that follows its release
 * (measured: 90 ms later for an 80 ms press), and on Enter or Space keydown.
 * A click with no pointer press before it (a script's click(), assistive
 * technology) still acts once. `onPress(e)` gets the event that pressed it.
 */
export function pressButton(cls, onPress) {
  const b = el("button", cls);
  b.type = "button";
  let pressedAt = -Infinity;
  const press = (e) => {
    pressedAt = performance.now();
    onPress(e);
  };
  b.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.isPrimary || b.disabled) return;
    press(e);
  });
  b.addEventListener("keydown", (e) => {
    if ((e.key !== "Enter" && e.key !== " ") || e.repeat || b.disabled) return;
    e.preventDefault();
    press(e);
  });
  b.addEventListener("click", (e) => {
    // The click a press (pointer or key) ends in: already acted on.
    if (performance.now() - pressedAt < 1500) {
      pressedAt = -Infinity;
      return;
    }
    press(e);
  });
  return b;
}

// Texts to set again when the language changes: [node, key, attr, vars].
const texts = [];

/** Set `key`'s text on `node` (text, an attribute, or "label" for aria-label and title), now and on a language change. */
export function tx(node, key, attr = "text", vars) {
  texts.push([node, key, attr, vars]);
  setText(node, key, attr, vars);
  return node;
}

function setText(node, key, attr, vars) {
  const v = t(key, typeof vars === "function" ? vars() : vars);
  if (attr === "text") node.textContent = v;
  else if (attr === "label") {
    node.setAttribute("aria-label", v);
    node.title = v;
  } else node.setAttribute(attr, v);
}

/** Every text set through tx(), again (the language changed). Nodes a view
 * rebuilt and dropped are forgotten here. */
export function relabel() {
  for (let i = texts.length - 1; i >= 0; i--) {
    const [node, key, attr, vars] = texts[i];
    if (!node.isConnected) {
      texts.splice(i, 1);
      continue;
    }
    setText(node, key, attr, vars);
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function svg(tag, attrs = {}) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

export function icon(name, size = 16, stroke = 1.8) {
  const s = svg("svg", {
    width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": stroke, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
  });
  for (const p of ICONS[name] || []) {
    const [tagName, attrs] = typeof p === "string" ? ["path", { d: p }] : p;
    s.append(svg(tagName, attrs));
  }
  return s;
}

const ICONS = {
  dj: [["circle", { cx: 9, cy: 12, r: 7 }], ["circle", { cx: 9, cy: 12, r: 2 }], "M18 4v11a2 2 0 1 0 2 2V8"],
  playlist: ["M4 6h11M4 11h11M4 16h7", ["path", { d: "M17 13v7l4-3.5z", fill: "currentColor", stroke: "none" }]],
  timeline: [["rect", { x: 3, y: 5, width: 10, height: 5, rx: 1.2 }], ["rect", { x: 10, y: 13, width: 11, height: 5, rx: 1.2 }], "M3 21h18"],
  decks: [["circle", { cx: 7, cy: 12, r: 4.5 }], ["circle", { cx: 17, cy: 12, r: 4.5 }], ["circle", { cx: 7, cy: 12, r: 1 }], ["circle", { cx: 17, cy: 12, r: 1 }]],
  export: ["M12 4v11M7 10l5 5 5-5M5 20h14"],
  close: ["M6 6l12 12M18 6L6 18"],
  grip: [["circle", { cx: 9, cy: 7, r: 1.1, fill: "currentColor" }], ["circle", { cx: 15, cy: 7, r: 1.1, fill: "currentColor" }], ["circle", { cx: 9, cy: 12, r: 1.1, fill: "currentColor" }], ["circle", { cx: 15, cy: 12, r: 1.1, fill: "currentColor" }], ["circle", { cx: 9, cy: 17, r: 1.1, fill: "currentColor" }], ["circle", { cx: 15, cy: 17, r: 1.1, fill: "currentColor" }]],
  plus: ["M12 5v14M5 12h14"],
  more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"],
  minus: ["M5 12h14"],
  up: ["M6 15l6-6 6 6"],
  down: ["M6 9l6 6 6-6"],
  play: [["path", { d: "M7 4.5v15l12-7.5z", fill: "currentColor", stroke: "none" }]],
  pause: [["rect", { x: 6, y: 5, width: 4, height: 14, rx: 1, fill: "currentColor", stroke: "none" }], ["rect", { x: 14, y: 5, width: 4, height: 14, rx: 1, fill: "currentColor", stroke: "none" }]],
  cue: ["M6 4v16", ["path", { d: "M6 4h11l-3 4 3 4H6", fill: "currentColor", stroke: "none" }]],
  sync: ["M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3", "M18 3v4h-4M6 21v-4h4"],
  lock: [["rect", { x: 5, y: 11, width: 14, height: 9, rx: 2 }], "M8 11V8a4 4 0 0 1 8 0v3"],
  loop: ["M17 3l3 3-3 3", "M4 12V9a3 3 0 0 1 3-3h13", "M7 21l-3-3 3-3", "M20 12v3a3 3 0 0 1-3 3H4"],
  trash: ["M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"],
  copy: [["rect", { x: 8, y: 8, width: 12, height: 12, rx: 2 }], "M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"],
  fit: ["M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"],
  wand: ["M4 20L15 9", "M14 4v2M19 9h2M17.5 5.5l1.5-1.5M18 13l1 1M10 4.5L11 6"],
  wheel: [["circle", { cx: 12, cy: 12, r: 9 }], ["circle", { cx: 12, cy: 12, r: 4.5 }], "M12 3v4.5M12 16.5V21M3 12h4.5M16.5 12H21"],
  sparkle: ["M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"],
  headphones: ["M4 14v-2a8 8 0 0 1 16 0v2", ["rect", { x: 3, y: 14, width: 4, height: 6, rx: 1.5 }], ["rect", { x: 17, y: 14, width: 4, height: 6, rx: 1.5 }]],
  file: ["M7 3h7l5 5v13H7z", "M14 3v5h5"],
  info: [["circle", { cx: 12, cy: 12, r: 9 }], "M12 11v6M12 7.5v.5"],
  // The Decks view's set, drawn at stroke 1.5.
  logo: [["circle", { cx: 12, cy: 12, r: 6, fill: "currentColor", stroke: "none" }]],
  recDot: [["circle", { cx: 12, cy: 12, r: 6, fill: "currentColor", stroke: "none" }]],
  x: ["M6.5 6.5l11 11M17.5 6.5l-11 11"],
  playFill: [["path", { d: "M7 5.5v13l11-6.5z", fill: "currentColor", stroke: "none" }]],
  pauseFill: [["rect", { x: 6.5, y: 5.5, width: 4, height: 13, rx: 1, fill: "currentColor", stroke: "none" }], ["rect", { x: 13.5, y: 5.5, width: 4, height: 13, rx: 1, fill: "currentColor", stroke: "none" }]],
  stopFill: [["rect", { x: 6.5, y: 6.5, width: 11, height: 11, rx: 1.5, fill: "currentColor", stroke: "none" }]],
  matchBeat: ["M4 11V9a3 3 0 0 1 3-3h12l-3-3M20 13v2a3 3 0 0 1-3 3H5l3 3"],
  phones: ["M4 15v-3a8 8 0 0 1 16 0v3", ["rect", { x: 3.5, y: 14, width: 4, height: 6, rx: 1.5 }], ["rect", { x: 16.5, y: 14, width: 4, height: 6, rx: 1.5 }]],
  music: ["M9 17.5V5.5l10-2v12", ["circle", { cx: 6.5, cy: 17.5, r: 2.5 }], ["circle", { cx: 16.5, cy: 15.5, r: 2.5 }]],
  heart: ["M12 19.5s-7-4.4-7-9.5A4 4 0 0 1 12 7.6 4 4 0 0 1 19 10c0 5.1-7 9.5-7 9.5z"],
  folder: ["M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"],
  setlist: ["M4 6.5h16M4 11.5h16M4 16.5h9M17 15v5l4-2.5z"],
  history: ["M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v4h4"],
  search: [["circle", { cx: 11, cy: 11, r: 6 }], "M20 20l-4.5-4.5"],
  vinyl: [["circle", { cx: 12, cy: 12, r: 10 }], ["circle", { cx: 12, cy: 12, r: 6.5 }], ["circle", { cx: 12, cy: 12, r: 2 }]],
};

/** A switch: a button with role="switch". */
export function makeSwitch(cls, labelKey, on, onChange) {
  const b = button(`dj-switch-row ${cls || ""}`.trim());
  b.setAttribute("role", "switch");
  const track = el("span", "dj-switch");
  track.append(el("span", "dj-knob"));
  b.append(track);
  if (labelKey) b.append(tx(el("span", "dj-switch-label"), labelKey));
  const set = (v) => b.setAttribute("aria-checked", String(Boolean(v)));
  set(on);
  b.addEventListener("click", () => {
    const next = b.getAttribute("aria-checked") !== "true";
    set(next);
    onChange?.(next);
  });
  return { b, set, get: () => b.getAttribute("aria-checked") === "true" };
}

/** A select with options from [value, key] pairs. */
export function makeSelect(cls, labelKey, options, value, onChange) {
  const wrap = el("label", `dj-select ${cls || ""}`.trim());
  if (labelKey) wrap.append(tx(el("span", "dj-select-label"), labelKey));
  const sel = el("select", "dj-sel");
  for (const [v, key, vars] of options) {
    const o = el("option");
    o.value = v;
    if (key) tx(o, key, "text", vars);
    else o.textContent = v;
    sel.append(o);
  }
  sel.value = value;
  sel.addEventListener("change", () => onChange?.(sel.value));
  wrap.append(sel);
  return { wrap, sel };
}

// ── Camelot colours ──
// The wheel's own convention: each number its hue round the circle, the
// minor (A) ring darker. Computed here rather than 24 tokens in dj.css.

export function camelotColor(c, alpha = 1) {
  if (!c) return "var(--muted-2)";
  const hue = Math.round(((c.num - 1) * 30 + 95) % 360);
  const light = c.letter === "A" ? 58 : 68;
  return `hsla(${hue}, 70%, ${light}%, ${alpha})`;
}

export function camelotBadge(c) {
  const b = el("span", "dj-camelot", c ? c.code : "-");
  if (c) {
    b.style.setProperty("--cam", camelotColor(c));
    b.style.setProperty("--cam-bg", camelotColor(c, 0.14));
  }
  return b;
}

// ── Waveforms ──

/**
 * An SVG path of a mirrored waveform, x across the points from `from` to
 * `to` (fractions of the song), y from -1 to 1. Drawn in a viewBox of
 * (count x 2) with preserveAspectRatio="none", so zoom never redraws it.
 */
export function wavePath(arr, from = 0, to = 1, maxBars = 360) {
  if (!arr?.length) return { d: "", n: 1 };
  const a = Math.max(0, Math.floor(from * arr.length));
  const b = Math.min(arr.length, Math.max(a + 1, Math.ceil(to * arr.length)));
  const span = b - a;
  const n = Math.min(span, maxBars);
  const per = span / n;
  let top = "M0 0";
  let bottom = "";
  for (let i = 0; i < n; i++) {
    let m = 0;
    const ja = Math.floor(a + i * per);
    const jb = Math.min(b, Math.max(ja + 1, Math.floor(a + (i + 1) * per)));
    for (let j = ja; j < jb; j++) if (arr[j] > m) m = arr[j];
    const h = Math.max(0.02, m * 0.96).toFixed(3);
    top += `L${i} ${-h}L${i + 1} ${-h}`;
    bottom = `L${i + 1} ${h}L${i} ${h}` + bottom;
  }
  return { d: `${top}L${n} 0${bottom}Z`, n };
}

export function waveSvg(arr, from, to, cls = "dj-wave") {
  const { d, n } = wavePath(arr, from, to);
  const s = svg("svg", { class: cls, viewBox: `0 -1 ${n} 2`, preserveAspectRatio: "none", "aria-hidden": "true" });
  s.append(svg("path", { d }));
  return s;
}

// ── Envelope editor ──

const pct = (n) => `${(n * 100).toFixed(3)}%`;

/**
 * An editable envelope over `host` (x from 0 to 1 across the host's width,
 * v from lo at the bottom to hi at the top).
 * - Drag a point to move it. Double-click the line's area to add a point,
 *   double-click a point to remove it.
 * - Each point is a focusable slider: Left and Right move it in time, Up and
 *   Down change its value (Shift for bigger steps), Delete removes it.
 * `get()` returns the points, `set(points, done)` stores them; done is
 * false while a drag is moving and true when it ends.
 */
export function makeEnvelope({ host, get, set, lo = 0, hi = 1, cls = "", labelKey, labelVars, format = (v) => `${Math.round(v * 100)}%`, editable = () => true }) {
  const layer = el("div", `dj-env ${cls}`.trim());
  const shape = svg("svg", { class: "dj-env-svg", viewBox: "0 0 1000 100", preserveAspectRatio: "none", "aria-hidden": "true" });
  const area = svg("path", { class: "dj-env-area" });
  const line = svg("polyline", { class: "dj-env-line", "vector-effect": "non-scaling-stroke" });
  shape.append(area, line);
  const dots = el("div", "dj-env-dots");
  layer.append(shape, dots);
  host.append(layer);

  const yOf = (v) => 1 - (v - lo) / (hi - lo);
  const fromPointer = (e) => {
    const r = layer.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
    const y = Math.min(1, Math.max(0, (e.clientY - r.top) / Math.max(1, r.height)));
    return { x, v: lo + (1 - y) * (hi - lo) };
  };

  function paint() {
    const pts = get() || [];
    const coords = pts.map((p) => `${(p.x * 1000).toFixed(1)},${(yOf(p.v) * 100).toFixed(2)}`);
    line.setAttribute("points", coords.join(" "));
    area.setAttribute("d", pts.length ? `M0,100 L${coords.join(" L")} L1000,100 Z` : "");
    const on = editable();
    layer.classList.toggle("dj-env-locked", !on);
    while (dots.children.length > pts.length) dots.lastChild.remove();
    while (dots.children.length < pts.length) dots.append(makeDot());
    pts.forEach((p, i) => {
      const d = dots.children[i];
      d.dataset.i = String(i);
      d.style.left = pct(p.x);
      d.style.top = pct(yOf(p.v));
      d.tabIndex = on ? 0 : -1;
      d.hidden = !on;
      d.setAttribute("aria-valuemin", String(lo));
      d.setAttribute("aria-valuemax", String(hi));
      d.setAttribute("aria-valuenow", String(Math.round(p.v * 100) / 100));
      d.setAttribute("aria-valuetext", t("dj.env.pointText", { n: i + 1, value: format(p.v), at: Math.round(p.x * 100) }));
      d.setAttribute("aria-label", t(labelKey || "dj.env.point", typeof labelVars === "function" ? labelVars() : labelVars));
    });
  }

  function makeDot() {
    const d = el("span", "dj-env-dot");
    d.setAttribute("role", "slider");
    d.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      d.focus({ preventScroll: true });
      const i = Number(d.dataset.i);
      d.setPointerCapture(e.pointerId);
      layer.classList.add("dj-env-dragging");
      const move = (ev) => {
        const p = fromPointer(ev);
        set(envMoveLocal(get(), i, p.x, p.v), false);
        paint();
      };
      const up = () => {
        d.removeEventListener("pointermove", move);
        d.removeEventListener("pointerup", up);
        d.removeEventListener("pointercancel", up);
        layer.classList.remove("dj-env-dragging");
        set(get(), true);
      };
      d.addEventListener("pointermove", move);
      d.addEventListener("pointerup", up);
      d.addEventListener("pointercancel", up);
    });
    d.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      set(removeLocal(get(), Number(d.dataset.i)), true);
      paint();
    });
    d.addEventListener("keydown", (e) => {
      const i = Number(d.dataset.i);
      const p = get()[i];
      if (!p) return;
      const big = e.shiftKey;
      const dv = (hi - lo) * (big ? 0.1 : 0.01);
      const dx = big ? 0.05 : 0.01;
      let next = null;
      if (e.key === "ArrowUp") next = envMoveLocal(get(), i, p.x, p.v + dv);
      else if (e.key === "ArrowDown") next = envMoveLocal(get(), i, p.x, p.v - dv);
      else if (e.key === "ArrowLeft") next = envMoveLocal(get(), i, p.x - dx, p.v);
      else if (e.key === "ArrowRight") next = envMoveLocal(get(), i, p.x + dx, p.v);
      else if (e.key === "Delete" || e.key === "Backspace") {
        next = removeLocal(get(), i);
        set(next, true);
        paint();
        dots.children[Math.min(i, dots.children.length - 1)]?.focus();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!next) return;
      e.preventDefault();
      e.stopPropagation();
      set(next, true);
      paint();
    });
    return d;
  }

  layer.addEventListener("dblclick", (e) => {
    if (!editable() || e.target.closest(".dj-env-dot")) return;
    e.stopPropagation();
    const p = fromPointer(e);
    const r = addLocal(get(), p.x, p.v);
    if (r.index < 0) return;
    set(r.points, true);
    paint();
    dots.children[r.index]?.focus({ preventScroll: true });
  });

  // The model's functions, bound to this envelope's range.
  const envMoveLocal = (pts, i, x, v) => envMove(pts, i, x, v, { lo, hi });
  const removeLocal = (pts, i) => envRemove(pts, i);
  const addLocal = (pts, x, v) => envAdd(pts, x, v, { lo, hi });

  paint();
  return { layer, paint };
}
