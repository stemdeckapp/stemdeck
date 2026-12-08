// DJ Mode, Timeline: the set laid out in time, the way MixMeister's
// timeline shows it.
//
// - The set is the Queue (djSet.js), the same songs as the Playlist, drawn
//   from the set's plan (djPlan.js, djStore.layout): the same plan Auto-mix
//   plays, so every time here is the time heard. Each song plays at its own
//   tempo; a block is the part of the song the set plays, from where it
//   comes in (its join's inFrom) to where its transition out ends.
// - Songs sit on two alternating rows, A and B, so each overlap (a
//   transition) is the stretch where both rows sound: the join's bars, its
//   tempo glide included. A cut (the style, or two tempos the faders cannot
//   reach) has no overlap: its transition is the outgoing song's last bars
//   before the jump. A transition is a button: it opens the join editor
//   (djJoin.js), the same one as the Playlist's. Dragged by its label, or
//   moved with the left and right arrow keys while focused, it moves along
//   the outgoing song (the join's outAt): on its bars with Snap on.
// - Play plays the set hands-free from the cursor (djStore.playSet, the
//   decks' playFrom); Stop stops both decks and Auto-mix.
// - While a song of the set plays on a deck, a live line shows where the
//   set is, and the view keeps it in sight.
// - The ruler is a slider for the cursor: a click, or the arrow keys (one
//   bar of the song under it with Snap on, one second with it off), Page Up
//   and Page Down (a song back or on), Home and End; Enter selects the song
//   under the cursor.
// - Zoom: the slider, the buttons, Fit, or Ctrl and the mouse wheel.

import { t } from "../i18n.js";
import { el, button, tx, icon, makeSwitch, waveSvg, camelotBadge } from "./djUi.js";
import { dj, layout, change, select, setJoinOut, playSet, stopSet } from "./djStore.js";
import { peaksOf } from "./djData.js";
import { camelot, transitionHint, fmtClock, BEATS_PER_BAR } from "./djModel.js";
import { songAt, songTimeAt, setTimeOf, snapToBar, stepBar, planBoxes } from "./djPlan.js";
import { ensureJoinEditor, toggleJoinEditor, joinEditorOpen } from "./djJoin.js";

const PPS_MAX = 40;
const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300, 600];
// The arrow keys' step with Snap off, in seconds.
const STEP_SEC = 1;
// A press on a transition's label that moves this many pixels is a drag.
const DRAG_PX = 4;

export function createTimelineView() {
  const root = el("section", "dj-timeline");
  let fit = 1;
  let snap = true;
  // The cursor, in seconds of the set: where the ruler puts it.
  let cursor = 0;

  // ── Toolbar ──
  const bar = el("div", "dj-card dj-tl-bar");
  const zoomOut = button("dj-icon-btn dj-tl-zoomout", () => zoomTo(dj.pps / 1.5));
  zoomOut.append(icon("minus", 16));
  tx(zoomOut, "dj.tl.zoomOut", "label");
  const zoom = el("input", "dj-range dj-tl-zoom");
  zoom.type = "range";
  zoom.min = "0";
  zoom.max = "1000";
  tx(zoom, "dj.tl.zoom", "aria-label");
  zoom.addEventListener("input", () => zoomTo(fromSlider(Number(zoom.value))));
  const zoomIn = button("dj-icon-btn dj-tl-zoomin", () => zoomTo(dj.pps * 1.5));
  zoomIn.append(icon("plus", 16));
  tx(zoomIn, "dj.tl.zoomIn", "label");
  const fitBtn = button("dj-btn dj-btn-quiet dj-tl-fit", () => zoomTo(fit));
  fitBtn.append(icon("fit", 15), tx(el("span"), "dj.tl.fit"));
  const snapSw = makeSwitch("dj-tl-snap", "dj.tl.snap", snap, (on) => { snap = on; });
  const help = tx(el("span", "dj-tl-help"), "dj.tl.help");
  const clock = el("span", "dj-tl-clock");
  clock.setAttribute("aria-live", "off");
  // Play from the cursor, hands-free; Stop while the set runs.
  const playBtn = button("dj-btn dj-tl-play", () => {
    if (dj.run) stopSet();
    else playSet(cursor);
  });
  const playIcon = el("span", "dj-tl-play-icon");
  const playText = el("span");
  playBtn.append(playIcon, playText);
  function paintPlay() {
    playIcon.replaceChildren(icon(dj.run ? "stopFill" : "playFill", 14, 1.5));
    playText.textContent = t(dj.run ? "dj.tl.stop" : "dj.tl.play");
    playBtn.setAttribute("aria-pressed", String(dj.run));
    playBtn.disabled = !dj.set.length;
  }
  bar.append(playBtn, zoomOut, zoom, zoomIn, fitBtn, snapSw.b, help, el("span", "dj-spacer"), clock);

  // ── Lanes: a fixed label column and a scrolling content column ──
  const frame = el("div", "dj-card dj-tl-frame");
  const labels = el("div", "dj-tl-labels");
  const scroller = el("div", "dj-tl-scroll");
  const content = el("div", "dj-tl-content");
  scroller.append(content);
  const empty = tx(el("p", "dj-tl-empty"), "dj.tl.empty");
  frame.append(labels, scroller);
  root.append(bar, frame, empty);
  ensureJoinEditor();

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

  let ruler = null;

  function render() {
    const focus = focusedItem();
    const lay = layout();
    const pps = dj.pps;
    const has = dj.set.length > 0;
    empty.hidden = has;
    frame.hidden = !has;
    content.replaceChildren();
    labels.replaceChildren();
    cursor = Math.min(cursor, lay.total);
    const width = Math.floor(lay.total * pps) + 24;
    content.style.width = `${width}px`;
    zoom.value = String(toSlider(pps));
    zoomOut.disabled = pps <= fit * 1.001;
    zoomIn.disabled = pps >= PPS_MAX * 0.999;

    // Ruler: the cursor's slider.
    labels.append(tx(el("div", "dj-tl-label dj-tl-label-ruler"), "dj.tl.time"));
    ruler = el("div", "dj-tl-ruler");
    ruler.tabIndex = 0;
    ruler.setAttribute("role", "slider");
    tx(ruler, "dj.tl.rulerAria", "aria-label");
    ruler.setAttribute("aria-valuemin", "0");
    ruler.setAttribute("aria-valuemax", String(Math.round(lay.total)));
    const stepSec = TICK_STEPS.find((s) => s * pps >= 70) || TICK_STEPS[TICK_STEPS.length - 1];
    for (let s = 0; s <= lay.total; s += stepSec) {
      const tick = el("span", "dj-tl-tick", fmtClock(s));
      tick.style.left = `${s * pps}px`;
      ruler.append(tick);
    }
    ruler.addEventListener("pointerdown", (e) => {
      const r = content.getBoundingClientRect();
      moveCursor((e.clientX - r.left) / dj.pps, snap);
    });
    ruler.addEventListener("keydown", onRulerKey);
    content.append(ruler);

    // Song rows
    for (const row of ["A", "B"]) {
      const lab = el("div", "dj-tl-label dj-tl-label-row");
      lab.append(el("span", "dj-tl-row-letter", row), tx(el("span", "dj-tl-label-name"), "dj.tl.row", "text", { row }));
      labels.append(lab);
    }
    const rows = el("div", "dj-tl-rows");
    const boxes = planBoxes(lay);
    lay.items.forEach((it, i) => rows.append(block(it, i, boxes.blocks[i], pps)));
    // Transitions over both rows
    for (let i = 0; i < dj.set.length - 1; i++) rows.append(region(i, lay, boxes.regions[i], pps));
    content.append(rows);

    content.append(el("div", "dj-tl-playhead"), el("div", "dj-tl-live"));
    paintPlay();
    paintCursor();
    paintLive(false);
    restoreFocus(focus);
  }

  function block(it, i, box, pps) {
    const tr = dj.set[i];
    const b = el("div", `dj-tl-block dj-tl-row-${i % 2 ? "b" : "a"}`);
    b.classList.toggle("is-selected", i === dj.selected);
    b.dataset.i = String(i);
    b.style.left = `${box.left * pps}px`;
    b.style.width = `${Math.max(8, box.width * pps)}px`;
    const bpm = it.bpm ? t("dj.bpm", { bpm: Math.round(it.bpm) }) : "-";
    const head = button("dj-tl-block-head", () => select(i));
    head.append(el("span", "dj-tl-block-num", String(i + 1)), el("span", "dj-tl-block-title", tr.title), camelotBadge(camelot(tr.key)), el("span", "dj-tl-block-bpm", bpm));
    head.setAttribute("aria-label", t("dj.tl.blockAria", { n: i + 1, title: tr.title, start: fmtClock(it.start), end: fmtClock(it.end), bpm: it.bpm ? Math.round(it.bpm) : "-" }));
    head.setAttribute("aria-pressed", String(i === dj.selected));
    const body = el("div", "dj-tl-block-body");
    // The part of the song the set plays, from where it comes in to where it goes out.
    const pk = peaksOf(tr);
    const dur = tr.duration > 0 ? tr.duration : 1;
    if (pk) body.append(waveSvg(pk.all, Math.max(0, it.from / dur), Math.min(1, it.to / dur)));
    else body.append(el("span", "dj-tl-loading"));
    // Fade shading at the block's ends, where it overlaps its neighbours.
    const len = it.end - it.start;
    if (it.overlapIn > 0 && len > 0) {
      const f = el("span", "dj-tl-fade dj-tl-fade-in");
      f.style.width = `${(it.overlapIn / len) * 100}%`;
      body.append(f);
    }
    if (it.overlapOut > 0 && len > 0) {
      const f = el("span", "dj-tl-fade dj-tl-fade-out");
      f.style.width = `${(it.overlapOut / len) * 100}%`;
      body.append(f);
    }
    body.addEventListener("pointerdown", () => select(i));
    b.append(head, body);
    return b;
  }

  function region(i, lay, box, pps) {
    const pj = lay.joins[i];
    const bars = Math.round((pj.beats / BEATS_PER_BAR) * 10) / 10;
    const preset = t(`dj.preset.${pj.playStyle}`);
    const h = transitionHint(dj.set[i], dj.set[i + 1]);
    const r = button(`dj-tl-region is-${h.overall}`);
    r.classList.toggle("is-cut", !pj.glide);
    r.dataset.join = String(i);
    r.classList.toggle("is-selected", joinEditorOpen() === i);
    r.style.left = `${box.left * pps}px`;
    const widthPx = Math.max(6, box.width * pps);
    r.style.width = `${widthPx}px`;
    // A narrow region (zoomed out) labels its length only; the full text is
    // its accessible name and its tooltip either way. A join played as a
    // cut although another style was chosen says why.
    const full = t("dj.tl.regionLabel", { bars, preset });
    const label = el("span", "dj-tl-region-label", widthPx < 90 ? String(bars) : full);
    r.append(label);
    const whyKey = { far: "dj.tl.whyFar", noTempo: "dj.tl.whyNoTempo", grid: "dj.tl.whyGrid" }[pj.why];
    const why = whyKey ? t(whyKey) : "";
    r.setAttribute("aria-label", t("dj.tl.regionAria", { from: dj.set[i].title, to: dj.set[i + 1].title, bars, preset }) + (why ? ` ${why}` : ""));
    r.setAttribute("aria-haspopup", "dialog");
    r.title = [`${full}.`, why, t("dj.tl.regionTitle")].filter(Boolean).join(" ");
    r.addEventListener("click", (e) => {
      // The click that ends a drag is the drag's.
      if (dragged) { dragged = false; e.preventDefault(); return; }
      toggleJoinEditor(i, r);
      for (const x of content.querySelectorAll(".dj-tl-region")) x.classList.toggle("is-selected", joinEditorOpen() === Number(x.dataset.join));
    });
    r.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      moveOut(i, e.key === "ArrowLeft" ? -1 : 1);
    });
    bindDrag(label, r, i);
    return r;
  }

  // ── Moving a transition along the outgoing song (its join's outAt) ──

  let dragged = false;

  // Where in song i a transition that starts at set second `sec` starts:
  // the song plays at its own tempo up to its transition, so a second of
  // the set is a second of the song there.
  function outAtFor(i, sec) {
    const it = layout().items[i];
    let pos = it.solo + (sec - it.soloAt);
    if (snap) pos = snapToBar(it.g, pos);
    return Math.max(it.solo, Math.min(dj.set[i].duration || it.to, pos));
  }

  function bindDrag(handle, r, i) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const x0 = e.clientX;
      const start = layout().joins[i].start;
      const left0 = parseFloat(r.style.left) || 0;
      let moving = false;
      let to = null;
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const dx = ev.clientX - x0;
        if (!moving && Math.abs(dx) < DRAG_PX) return;
        moving = true;
        r.classList.add("is-dragging");
        const it = layout().items[i];
        to = outAtFor(i, start + dx / dj.pps);
        const shown = it.soloAt + (to - it.solo);
        r.style.left = `${left0 + (shown - start) * dj.pps}px`;
        handle.textContent = t("dj.tl.dragAt", { time: fmtClock(to) });
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", up);
        r.classList.remove("is-dragging");
        if (moving) {
          dragged = true;
          // A click may not follow (released outside): the flag is for this press only.
          setTimeout(() => { dragged = false; }, 0);
          if (to !== null) setJoinOut(i, to);
          // Drawn from the plan again (also when it lands where it was).
          render();
        }
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", up);
    });
  }

  // The arrow keys on a focused transition: a bar of the outgoing song
  // earlier or later (a join starts on a bar; Snap is for the pointer).
  function moveOut(i, dir) {
    const lay = layout();
    const it = lay.items[i];
    const pj = lay.joins[i];
    let to = stepBar(it.g, pj.outAt, dir);
    to = Math.max(it.solo, Math.min(dj.set[i].duration || it.to, to));
    if (Math.abs(to - pj.outAt) < 1e-3) return;
    setJoinOut(i, to);
  }

  // ── The cursor ──

  /** Put the cursor at `sec`, on the nearest bar of the song under it with `snapIt`. */
  function moveCursor(sec, snapIt) {
    const lay = layout();
    let at = Math.max(0, Math.min(lay.total, sec));
    if (snapIt) {
      // The nearest bar of the song under it.
      const i = songAt(lay, at);
      const here = i >= 0 ? songTimeAt(lay, i, at) : null;
      if (here) at = setTimeOf(lay, i, snapToBar(lay.items[i].g, here.pos));
    }
    cursor = at;
    paintCursor();
    keepInSight(cursor);
  }

  function onRulerKey(e) {
    const lay = layout();
    const i = songAt(lay, cursor);
    let to = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const dir = e.key === "ArrowLeft" ? -1 : 1;
      if (snap && i >= 0) {
        // One bar of the song under the cursor.
        const here = songTimeAt(lay, i, cursor);
        to = setTimeOf(lay, i, stepBar(lay.items[i].g, here.pos, dir));
        // At the song's edge the bar is the next song's.
        if (Math.abs(to - cursor) < 1e-3) to = cursor + dir * STEP_SEC;
      } else to = cursor + dir * STEP_SEC;
    } else if (e.key === "PageUp" || e.key === "PageDown") {
      // The start of the song before or after the one under the cursor.
      const k = i < 0 ? 0 : i;
      const it = lay.items[k];
      if (e.key === "PageUp") to = it && cursor > it.start + 0.5 ? it.start : lay.items[Math.max(0, k - 1)]?.start ?? 0;
      else to = lay.items[k + 1]?.start ?? lay.total;
    } else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = lay.total;
    else if (e.key === "Enter" || e.key === " ") {
      if (i >= 0) select(i);
      e.preventDefault();
      return;
    } else return;
    e.preventDefault();
    moveCursor(to, false);
  }

  function paintCursor() {
    const lay = layout();
    const ph = content.querySelector(".dj-tl-playhead");
    if (ph) ph.style.left = `${cursor * dj.pps}px`;
    const at = songAt(lay, cursor);
    const text = t("dj.tl.clock", { time: fmtClock(cursor), total: fmtClock(lay.total), track: at >= 0 ? at + 1 : "-" });
    if (ruler) {
      ruler.setAttribute("aria-valuenow", String(Math.round(cursor)));
      ruler.setAttribute("aria-valuetext", at >= 0 ? t("dj.tl.rulerValue", { time: fmtClock(cursor), n: at + 1, title: dj.set[at].title }) : fmtClock(cursor));
    }
    if (!dj.now && clock.textContent !== text) clock.textContent = text;
  }

  // ── Where the set plays (the decks, every 50 ms) ──

  let liveIndex = -1;
  function paintLive(follow = true) {
    const line = content.querySelector(".dj-tl-live");
    const n = dj.now;
    const lay = layout();
    if (line) {
      line.hidden = !n;
      if (n) line.style.left = `${n.at * dj.pps}px`;
    }
    const index = n ? n.index : -1;
    if (index !== liveIndex) {
      liveIndex = index;
      for (const b of content.querySelectorAll(".dj-tl-block")) b.classList.toggle("is-playing", Number(b.dataset.i) === index);
    }
    if (n) {
      const text = t("dj.tl.clockLive", { letter: n.deck, time: fmtClock(n.at), total: fmtClock(lay.total), track: n.index + 1 });
      if (clock.textContent !== text) clock.textContent = text;
      if (follow) keepInSight(n.at);
    } else paintCursor();
  }

  // A time scrolled into view when it is outside it: a third of the way in.
  function keepInSight(sec) {
    const x = sec * dj.pps;
    const w = scroller.clientWidth;
    if (!w) return;
    if (x < scroller.scrollLeft + 8 || x > scroller.scrollLeft + w - 24) scroller.scrollLeft = Math.max(0, x - w / 3);
  }

  // Focus survives a redraw: the same transition, the same song, the ruler.
  function focusedItem() {
    const a = document.activeElement;
    if (!(a instanceof Element) || !content.contains(a)) return null;
    if (a.classList.contains("dj-tl-region")) return { region: a.dataset.join };
    if (a.classList.contains("dj-tl-block-head")) return { head: [...content.querySelectorAll(".dj-tl-block-head")].indexOf(a) };
    if (a.classList.contains("dj-tl-ruler")) return { ruler: true };
    return null;
  }
  function restoreFocus(f) {
    if (!f) return;
    let n = null;
    if (f.region != null) n = content.querySelector(`.dj-tl-region[data-join="${f.region}"]`);
    else if (f.head != null) n = content.querySelectorAll(".dj-tl-block-head")[f.head];
    else if (f.ruler) n = ruler;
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
      if (!shown) return;
      if (what === "now") {
        paintLive();
        return;
      }
      if (what === "run") {
        paintPlay();
        return;
      }
      if (what === "zoom") return;
      if (what === "set" || what === "library" || what === "all" || what === "grid") {
        const old = fit;
        measureFit();
        if (Math.abs(dj.pps - old) < 1e-6) dj.pps = fit;
        dj.pps = Math.max(dj.pps, fit);
      }
      render();
    },
  };
}
