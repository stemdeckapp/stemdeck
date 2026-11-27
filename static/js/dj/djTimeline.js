// DJ Mode (preview mockup), Timeline: the whole mix laid out in time, the
// way MixMeister's timeline shows it.
//
// - Tracks sit on two alternating rows, A and B, so each overlap (a
//   transition) is the stretch where both rows sound. A transition is a
//   button: it chooses that join; double-click opens it in the Transition
//   view.
// - The tempo curve runs above the tracks across the whole set: each track
//   is time-stretched to the tempo where it starts (djModel.layoutSet), so
//   dragging the curve moves every track after it.
// - The selected track shows its volume envelope, and under the rows its
//   per-stem envelopes (drums, bass, vocals, other): StemDeck's own, since
//   every song is already split.
// - Zoom: the slider, the buttons, Fit, or Ctrl and the mouse wheel.
//
// Every envelope is the shared editor of djUi.js (drag a point, double-click
// to add or remove, arrow keys on a focused point).

import { t } from "../i18n.js";
import { el, button, tx, icon, makeSwitch, makeEnvelope, waveSvg, camelotBadge } from "./djUi.js";
import { dj, layout, change, select, selectJoin, setView, TEMPO_MIN, TEMPO_MAX } from "./djStore.js";
import { peaksOf } from "./djData.js";
import { camelot, transitionHint, fmtClock, fmtPct, barsToSec, TRANSITION_STEMS } from "./djModel.js";

const PPS_MAX = 40;
const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300, 600];

export function createTimelineView() {
  const root = el("section", "dj-timeline");
  let fit = 1;
  let snap = true;
  let playhead = 0;

  // ── Toolbar ──
  const bar = el("div", "dj-card dj-tl-bar");
  const zoomOut = button("dj-icon-btn", () => zoomTo(dj.pps / 1.5));
  zoomOut.append(icon("minus", 16));
  tx(zoomOut, "dj.tl.zoomOut", "label");
  const zoom = el("input", "dj-range dj-tl-zoom");
  zoom.type = "range";
  zoom.min = "0";
  zoom.max = "1000";
  tx(zoom, "dj.tl.zoom", "aria-label");
  zoom.addEventListener("input", () => zoomTo(fromSlider(Number(zoom.value))));
  const zoomIn = button("dj-icon-btn", () => zoomTo(dj.pps * 1.5));
  zoomIn.append(icon("plus", 16));
  tx(zoomIn, "dj.tl.zoomIn", "label");
  const fitBtn = button("dj-btn dj-btn-quiet", () => zoomTo(fit));
  fitBtn.append(icon("fit", 15), tx(el("span"), "dj.tl.fit"));
  const snapSw = makeSwitch("dj-tl-snap", "dj.tl.snap", snap, (on) => { snap = on; });
  const help = tx(el("span", "dj-tl-help"), "dj.tl.help");
  const clock = el("span", "dj-tl-clock");
  bar.append(zoomOut, zoom, zoomIn, fitBtn, snapSw.b, help, el("span", "dj-spacer"), clock);

  // ── Lanes: a fixed label column and a scrolling content column ──
  const frame = el("div", "dj-card dj-tl-frame");
  const labels = el("div", "dj-tl-labels");
  const scroller = el("div", "dj-tl-scroll");
  const content = el("div", "dj-tl-content");
  scroller.append(content);
  frame.append(labels, scroller);
  root.append(bar, frame);

  scroller.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const r = scroller.getBoundingClientRect();
    zoomTo(dj.pps * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX - r.left);
  }, { passive: false });

  function toSlider(pps) {
    const lo = Math.log(fit);
    const hi = Math.log(PPS_MAX);
    return Math.round(((Math.log(pps) - lo) / Math.max(0.001, hi - lo)) * 1000);
  }
  function fromSlider(v) {
    const lo = Math.log(fit);
    const hi = Math.log(PPS_MAX);
    return Math.exp(lo + (v / 1000) * (hi - lo));
  }

  /** Zoom to `pps`, keeping the time under `anchorX` (pixels into the view) in place. */
  function zoomTo(pps, anchorX) {
    const next = Math.min(PPS_MAX, Math.max(fit, pps));
    const ax = anchorX ?? scroller.clientWidth / 2;
    const timeAt = (scroller.scrollLeft + ax) / dj.pps;
    dj.pps = next;
    render();
    scroller.scrollLeft = Math.max(0, timeAt * next - ax);
    change("zoom");
  }

  function measureFit() {
    const lay = layout();
    // A few pixels short of the view, so a rounded width never adds a scrollbar.
    const w = Math.max(200, scroller.clientWidth - 32);
    fit = lay.total > 0 ? Math.floor((w / lay.total) * 1000) / 1000 : 1;
  }

  // ── Render ──

  function render() {
    const focus = focusedPoint();
    const lay = layout();
    const pps = dj.pps;
    const width = Math.floor(lay.total * pps) + 24;
    content.style.width = `${width}px`;
    content.replaceChildren();
    labels.replaceChildren();
    zoom.value = String(toSlider(pps));
    zoomOut.disabled = pps <= fit * 1.001;
    zoomIn.disabled = pps >= PPS_MAX * 0.999;

    // Ruler
    labels.append(tx(el("div", "dj-tl-label dj-tl-label-ruler"), "dj.tl.time"));
    const ruler = el("div", "dj-tl-ruler");
    const stepSec = TICK_STEPS.find((s) => s * pps >= 70) || TICK_STEPS[TICK_STEPS.length - 1];
    for (let s = 0; s <= lay.total; s += stepSec) {
      const tick = el("span", "dj-tl-tick", fmtClock(s));
      tick.style.left = `${s * pps}px`;
      ruler.append(tick);
    }
    ruler.addEventListener("pointerdown", (e) => {
      const r = content.getBoundingClientRect();
      playhead = Math.max(0, Math.min(lay.total, (e.clientX - r.left) / pps));
      paintPlayhead();
    });
    tx(ruler, "dj.tl.rulerAria", "aria-label");
    content.append(ruler);

    // Tempo
    const tempoLabel = el("div", "dj-tl-label dj-tl-label-tempo");
    tempoLabel.append(tx(el("span", "dj-tl-label-name"), "dj.tl.tempo"), el("span", "dj-tl-label-sub", t("dj.tl.tempoRange", { lo: TEMPO_MIN, hi: TEMPO_MAX })));
    labels.append(tempoLabel);
    const tempo = el("div", "dj-tl-tempo");
    tempo.dataset.env = "tempo";
    for (const g of [100, 120, 140, 160]) {
      const line = el("span", "dj-tl-grid", String(g));
      line.style.top = `${(1 - (g - TEMPO_MIN) / (TEMPO_MAX - TEMPO_MIN)) * 100}%`;
      tempo.append(line);
    }
    const lanesW = lay.total * pps;
    const tempoHost = el("div", "dj-tl-tempo-host");
    tempoHost.style.width = `${lanesW}px`;
    tempo.append(tempoHost);
    makeEnvelope({
      host: tempoHost,
      cls: "dj-env-tempo",
      lo: TEMPO_MIN,
      hi: TEMPO_MAX,
      labelKey: "dj.tl.tempoPoint",
      format: (v) => t("dj.bpm", { bpm: Math.round(v) }),
      get: () => dj.tempo,
      set: (pts, done) => {
        dj.tempo = pts.map((p) => ({ x: p.x, v: Math.round(p.v * 2) / 2 }));
        if (done) change("tempo");
      },
    });
    content.append(tempo);

    // Track rows
    for (const row of ["A", "B"]) {
      const lab = el("div", "dj-tl-label dj-tl-label-row");
      lab.append(el("span", "dj-tl-row-letter", row), tx(el("span", "dj-tl-label-name"), "dj.tl.row", "text", { row }));
      labels.append(lab);
    }
    const rows = el("div", "dj-tl-rows");
    lay.items.forEach((it, i) => rows.append(block(it, i, pps)));
    // Transitions over both rows
    for (let i = 0; i < dj.transitions.length; i++) rows.append(region(i, lay, pps));
    content.append(rows);

    // Per-stem envelopes of the selected track
    const selTr = dj.set[dj.selected];
    const selIt = lay.items[dj.selected];
    const stemHead = el("div", "dj-tl-label dj-tl-label-stems");
    stemHead.append(tx(el("span", "dj-tl-label-name"), "dj.tl.stemsOf", "text", { title: selTr?.title || "" }));
    labels.append(stemHead);
    const stemBand = el("div", "dj-tl-stems-head");
    content.append(stemBand);
    for (const s of TRANSITION_STEMS) {
      const lab = el("div", `dj-tl-label dj-tl-label-stem dj-stem-${s}`);
      lab.append(el("span", "dj-stem-chip"), el("span", "dj-tl-label-name", t(`stem.${s}`)));
      labels.append(lab);
      const lane = el("div", `dj-tl-stem dj-stem-${s}`);
      if (selTr && selIt) {
        const host = el("div", "dj-tl-stem-host");
        host.dataset.env = `stem-${s}`;
        host.style.left = `${selIt.start * pps}px`;
        host.style.width = `${(selIt.end - selIt.start) * pps}px`;
        const pk = peaksOf(selTr);
        if (pk) host.append(waveSvg(pk[s], 0, 1, "dj-wave dj-wave-stem"));
        makeEnvelope({
          host,
          cls: `dj-env-stem dj-env-${s}`,
          labelKey: "dj.tl.stemPoint",
          labelVars: () => ({ stem: t(`stem.${s}`), title: selTr.title }),
          get: () => dj.stemEnv.get(selTr.id)[s],
          set: (pts, done) => {
            dj.stemEnv.get(selTr.id)[s] = snapPoints(pts, selIt);
            if (done) change("envelope");
          },
        });
        lane.append(host);
      }
      content.append(lane);
    }

    const ph = el("div", "dj-tl-playhead");
    content.append(ph);
    paintPlayhead();
    restoreFocus(focus);
  }

  function block(it, i, pps) {
    const tr = dj.set[i];
    const b = el("div", `dj-tl-block dj-tl-row-${i % 2 ? "b" : "a"}`);
    b.classList.toggle("is-selected", i === dj.selected);
    b.style.left = `${it.start * pps}px`;
    b.style.width = `${Math.max(8, (it.end - it.start) * pps)}px`;
    const head = button("dj-tl-block-head", () => select(i));
    head.append(el("span", "dj-tl-block-num", String(i + 1)), el("span", "dj-tl-block-title", tr.title), camelotBadge(camelot(tr.key)), el("span", "dj-tl-block-bpm", t("dj.tl.blockBpm", { bpm: Math.round(it.mixBpm), pct: fmtPct((it.rate - 1) * 100) })));
    head.setAttribute("aria-label", t("dj.tl.blockAria", { n: i + 1, title: tr.title, start: fmtClock(it.start), end: fmtClock(it.end), bpm: Math.round(it.mixBpm) }));
    head.setAttribute("aria-pressed", String(i === dj.selected));
    const body = el("div", "dj-tl-block-body");
    body.dataset.env = `vol-${i}`;
    const pk = peaksOf(tr);
    if (pk) body.append(waveSvg(pk.all, 0, 1));
    else body.append(el("span", "dj-tl-loading"));
    // Fade shading at the block's ends, where it overlaps its neighbours.
    if (it.overlapIn > 0) {
      const f = el("span", "dj-tl-fade dj-tl-fade-in");
      f.style.width = `${(it.overlapIn / (it.end - it.start)) * 100}%`;
      body.append(f);
    }
    if (it.overlapOut > 0) {
      const f = el("span", "dj-tl-fade dj-tl-fade-out");
      f.style.width = `${(it.overlapOut / (it.end - it.start)) * 100}%`;
      body.append(f);
    }
    makeEnvelope({
      host: body,
      cls: "dj-env-vol",
      labelKey: "dj.tl.volPoint",
      labelVars: () => ({ title: tr.title }),
      editable: () => i === dj.selected,
      get: () => dj.volume.get(tr.id),
      set: (pts, done) => {
        dj.volume.set(tr.id, snapPoints(pts, it));
        if (done) change("envelope");
      },
    });
    body.addEventListener("pointerdown", (e) => {
      if (i !== dj.selected && !e.target.closest(".dj-env-dot")) select(i);
    });
    b.append(head, body);
    return b;
  }

  function region(i, lay, pps) {
    const a = lay.items[i];
    const nxt = lay.items[i + 1];
    const tr = dj.transitions[i];
    const h = transitionHint(dj.set[i], dj.set[i + 1]);
    const r = button(`dj-tl-region is-${h.overall}`);
    r.classList.toggle("is-selected", i === dj.join);
    r.style.left = `${nxt.start * pps}px`;
    const widthPx = Math.max(6, (a.end - nxt.start) * pps);
    r.style.width = `${widthPx}px`;
    // A narrow region (zoomed out) labels its length only; the full text is
    // its accessible name and its tooltip either way.
    const full = t("dj.tl.regionLabel", { bars: tr.bars, preset: t(`dj.preset.${tr.preset}`) });
    const label = el("span", "dj-tl-region-label", widthPx < 90 ? String(tr.bars) : full);
    r.append(label);
    r.setAttribute("aria-label", t("dj.tl.regionAria", { from: dj.set[i].title, to: dj.set[i + 1].title, bars: tr.bars, preset: t(`dj.preset.${tr.preset}`) }));
    r.title = `${full}. ${t("dj.tl.regionTitle")}`;
    r.addEventListener("click", () => selectJoin(i));
    r.addEventListener("dblclick", () => {
      selectJoin(i);
      setView("transition");
    });
    r.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        selectJoin(i);
        setView("transition");
      }
    });
    return r;
  }

  /** With Snap on, a track's points land on its bar lines. */
  function snapPoints(pts, it) {
    if (!snap) return pts;
    const len = it.end - it.start;
    const barSec = barsToSec(1, it.mixBpm);
    if (!(len > 0) || !(barSec > 0)) return pts;
    const last = pts.length - 1;
    return pts.map((p, k) => {
      if (k === 0 || k === last) return p;
      const x = (Math.round((p.x * len) / barSec) * barSec) / len;
      const lo = pts[k - 1].x + 0.002;
      const hi = pts[k + 1].x - 0.002;
      return { x: Math.min(hi, Math.max(lo, x)), v: p.v };
    });
  }

  function paintPlayhead() {
    const ph = content.querySelector(".dj-tl-playhead");
    if (ph) ph.style.left = `${playhead * dj.pps}px`;
    const lay = layout();
    const at = lay.items.findIndex((it) => playhead >= it.start && playhead < it.end);
    clock.textContent = t("dj.tl.clock", { time: fmtClock(playhead), total: fmtClock(lay.total), track: at >= 0 ? at + 1 : "-" });
  }

  // Focus survives a redraw: the same point of the same envelope.
  function focusedPoint() {
    const a = document.activeElement;
    if (!(a instanceof Element) || !content.contains(a)) return null;
    const host = a.closest("[data-env]");
    if (host && a.classList.contains("dj-env-dot")) return { env: host.dataset.env, i: a.dataset.i };
    if (a.classList.contains("dj-tl-region")) return { region: [...content.querySelectorAll(".dj-tl-region")].indexOf(a) };
    if (a.classList.contains("dj-tl-block-head")) return { head: [...content.querySelectorAll(".dj-tl-block-head")].indexOf(a) };
    return null;
  }
  function restoreFocus(f) {
    if (!f) return;
    let n = null;
    if (f.env) n = content.querySelector(`[data-env="${f.env}"] .dj-env-dot[data-i="${f.i}"]`);
    else if (f.region != null) n = content.querySelectorAll(".dj-tl-region")[f.region];
    else if (f.head != null) n = content.querySelectorAll(".dj-tl-block-head")[f.head];
    n?.focus({ preventScroll: true });
  }

  let shown = false;
  return {
    el: root,
    show() {
      const first = !shown;
      shown = true;
      measureFit();
      if (first || dj.pps < fit) dj.pps = fit;
      render();
    },
    hide() {},
    update(what) {
      if (what === "envelope" || what === "zoom") return;
      if (!shown) return;
      if (what === "set" || what === "tempo") {
        const old = fit;
        measureFit();
        if (Math.abs(dj.pps - old) < 1e-6) dj.pps = fit;
        dj.pps = Math.max(dj.pps, fit);
      }
      render();
    },
  };
}
