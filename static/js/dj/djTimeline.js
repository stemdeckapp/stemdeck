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
// - A transition that glides draws its two fades (each song's gain over the
//   overlap) and two handles on them: where the playing song's fade-out
//   starts and where the next song's fade-in ends, dragged (on beats with
//   Snap on) or moved a beat with the arrow keys. A bass swap and a cut
//   have no fades (their styles set the crossfader themselves). The
//   transition's right edge sets a Free length: dragged, or the arrow keys
//   on it (a bar with Snap on, a beat with it off; a cut's any length in
//   ms when dragged with Snap off). Each transition has an Audition button
//   (djStore.auditionJoin). Each of these is one edit of the set, one step
//   of Undo (the toolbar's Undo and Redo, or Ctrl+Z and Ctrl+Shift+Z).
// - Play plays the set hands-free from the cursor (djStore.playSet, the
//   decks' playFrom); Stop stops both decks and Auto-mix.
// - A song dragged in from the side library (the same drag the Playlist
//   takes) lands in the gap nearest where it is let go, shown by a marker
//   while it is held over the Timeline; on an empty Timeline it starts the
//   set. A song block dragged left or right (a press that moves less than
//   DRAG_PX is a click: it selects the song), or moved with Alt and the
//   left and right arrow keys, moves the song a place in the set. Both go
//   through the set's own edits (djStore.addTrack, moveTrack), and the
//   blocks and transitions are drawn again from the plan.
// - During a hands-free run the song playing and those before it stay in
//   place (djStore.lockedIndex): their blocks say so, refuse a drag and
//   Alt and the arrow keys, and nothing is put before or between them.
//   The songs after the playing one move freely; the decks plan and arm
//   the next join again when the set changes (djDecks rethinkArmed).
// - While a song of the set plays on a deck, a live line shows where the
//   set is, and the view keeps it in sight.
// - The ruler is a slider for the cursor: a click, or the arrow keys (one
//   bar of the song under it with Snap on, one second with it off), Page Up
//   and Page Down (a song back or on), Home and End; Enter selects the song
//   under the cursor.
// - Zoom: the slider, the buttons, Fit, or Ctrl and the mouse wheel.

import { t, plural } from "../i18n.js";
import { el, button, tx, icon, makeSwitch, waveSvg, camelotBadge } from "./djUi.js";
import {
  dj, layout, change, select, setJoinOut, playSet, stopSet, addTrack, moveTrack, lockedIndex,
  joinAt as joinOf, setJoinAt, undo, redo, canUndo, canRedo, auditionJoin, NOTE_MS,
} from "./djStore.js";
import { peaksOf } from "./djData.js";
import { camelot, transitionHint, fmtClock, BEATS_PER_BAR } from "./djModel.js";
import {
  songAt, songTimeAt, setTimeOf, snapToBar, stepBar, planBoxes, gapAt, gapTime, gapToIndex,
  joinGainsAt, joinTimeAtBeat, freeLengthAt, stepFreeLength, fadeTime, fadeFracAt, stepFade,
} from "./djPlan.js";
import { ensureJoinEditor, toggleJoinEditor, joinEditorOpen, lengthText } from "./djJoin.js";
import { TRACK_DRAG_TYPE } from "../catalog.js";

const PPS_MAX = 40;
const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300, 600];
// The arrow keys' step with Snap off, in seconds.
const STEP_SEC = 1;
// A press on a transition's label or a song block that moves this many
// pixels is a drag.
const DRAG_PX = 4;
// While something is dragged this close to the view's left or right edge,
// the view scrolls.
const EDGE_PX = 32;
// A transition narrower than this draws no fade handles (they would cover
// each other), and one narrower than AUDITION_PX no Audition button; the
// join editor has both.
const HANDLES_PX = 40;
const AUDITION_PX = 28;
// Points of a fade curve drawn across a transition.
const CURVE_POINTS = 48;
const SVG_NS = "http://www.w3.org/2000/svg";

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
  // Undo and Redo: the set's edits, one step each (djStore.undo, redo).
  const undoBtn = button("dj-icon-btn dj-tl-undo", () => undo());
  undoBtn.append(icon("undo", 16));
  tx(undoBtn, "dj.undo.undo", "label");
  const redoBtn = button("dj-icon-btn dj-tl-redo", () => redo());
  redoBtn.append(icon("redo", 16));
  tx(redoBtn, "dj.undo.redo", "label");
  function paintHistory() {
    undoBtn.disabled = !canUndo();
    redoBtn.disabled = !canRedo();
  }
  // A short note (dj.note): an undo step skipped, an audition refused.
  const noteEl = el("span", "dj-tl-note");
  noteEl.setAttribute("role", "status");
  let noteTimer = 0;
  function paintNote() {
    const n = dj.note;
    const left = n ? NOTE_MS - (Date.now() - n.at) : 0;
    noteEl.textContent = left > 0 ? t(n.key, n.vars) : "";
    clearTimeout(noteTimer);
    if (left > 0) noteTimer = setTimeout(paintNote, left);
  }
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
  bar.append(playBtn, undoBtn, redoBtn, zoomOut, zoom, zoomIn, fitBtn, snapSw.b, help, noteEl, el("span", "dj-spacer"), clock);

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
  // Where a song dropped or dragged now would land: drawn over both rows.
  const marker = el("div", "dj-tl-insert");
  marker.hidden = true;
  marker.setAttribute("aria-hidden", "true");
  // A drag under way (a block or a transition): a change that would draw
  // the Timeline again waits for its end (the element holding the pointer
  // would go), and is drawn then.
  let busy = false;
  let stale = false;
  // The lock the blocks were drawn with (lockedIndex).
  let drawnLock = -1;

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

  // The set's length may have changed: the zoom that fits it is measured
  // again (a view zoomed to fit stays fitted).
  function refit() {
    const old = fit;
    measureFit();
    if (Math.abs(dj.pps - old) < 1e-6) dj.pps = fit;
    dj.pps = Math.max(dj.pps, fit);
  }

  // A drag ended: what changed while it was under way is drawn now.
  function catchUp() {
    if (!stale) return;
    refit();
    render();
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
    drawnLock = lockedIndex();
    stale = false;
    lay.items.forEach((it, i) => rows.append(block(it, i, boxes.blocks[i], pps, i <= drawnLock)));
    // Transitions over both rows, each with its edge, its fade handles and Audition.
    for (let i = 0; i < dj.set.length - 1; i++) {
      rows.append(region(i, lay, boxes.regions[i], pps));
      rows.append(...joinTools(i, lay.joins[i], boxes.regions[i], pps));
    }
    content.append(rows);

    marker.hidden = true;
    content.append(marker, el("div", "dj-tl-playhead"), el("div", "dj-tl-live"));
    paintPlay();
    paintHistory();
    paintAudition();
    paintCursor();
    paintLive(false);
    restoreFocus(focus);
  }

  function block(it, i, box, pps, locked) {
    const tr = dj.set[i];
    const b = el("div", `dj-tl-block dj-tl-row-${i % 2 ? "b" : "a"}`);
    b.classList.toggle("is-selected", i === dj.selected);
    b.classList.toggle("is-locked", locked);
    b.dataset.i = String(i);
    b.style.left = `${box.left * pps}px`;
    b.style.width = `${Math.max(8, box.width * pps)}px`;
    b.title = t(locked ? "dj.set.locked" : "dj.tl.blockTitle");
    const bpm = it.bpm ? t("dj.bpm", { bpm: Math.round(it.bpm) }) : "-";
    // A click that ends a drag is the drag's (with the pointer held by the
    // block, it is the block's; from the keyboard it is the head's).
    const head = button("dj-tl-block-head", () => { if (!blockDragged) select(i); });
    head.dataset.i = String(i);
    head.append(el("span", "dj-tl-block-num", String(i + 1)));
    if (locked) head.append(icon("lock", 12));
    head.append(el("span", "dj-tl-block-title", tr.title), camelotBadge(camelot(tr.key)), el("span", "dj-tl-block-bpm", bpm));
    const aria = t("dj.tl.blockAria", { n: i + 1, title: tr.title, start: fmtClock(it.start), end: fmtClock(it.end), bpm: it.bpm ? Math.round(it.bpm) : "-" });
    head.setAttribute("aria-label", locked ? `${aria} ${t("dj.set.locked")}` : aria);
    head.setAttribute("aria-pressed", String(i === dj.selected));
    head.addEventListener("keydown", (e) => {
      if (!e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      e.preventDefault();
      shift(i, e.key === "ArrowLeft" ? -1 : 1);
    });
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
    b.append(head, body);
    bindBlockDrag(b, i);
    return b;
  }

  // ── Moving a song in the set ──

  let blockDragged = false;

  // Set seconds under client x.
  const secAt = (clientX) => (clientX - content.getBoundingClientRect().left) / dj.pps;

  function showMarker(k) {
    marker.style.left = `${gapTime(planBoxes(layout()).blocks, k) * dj.pps}px`;
    marker.hidden = false;
  }

  // Near the view's left or right edge, a drag scrolls it.
  function edgeScroll(clientX) {
    const r = scroller.getBoundingClientRect();
    if (clientX < r.left + EDGE_PX) scroller.scrollLeft -= 12;
    else if (clientX > r.right - EDGE_PX) scroller.scrollLeft += 12;
  }

  // A press on a block: moved DRAG_PX or more, it drags the song along the
  // set; less, it is a click and selects the song. A locked block (a run
  // holds it in place) is only ever a click.
  function bindBlockDrag(b, i) {
    b.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const x0 = e.clientX;
      let moving = false;
      let dest = i;
      b.setPointerCapture(e.pointerId);
      busy = true;
      const move = (ev) => {
        const dx = ev.clientX - x0;
        if (!moving && Math.abs(dx) < DRAG_PX) return;
        const locked = lockedIndex();
        if (i <= locked) return;
        moving = true;
        b.classList.add("is-dragging");
        b.style.transform = `translateX(${dx}px)`;
        const k = gapAt(planBoxes(layout()).blocks, secAt(ev.clientX), locked + 1);
        dest = gapToIndex(i, k);
        if (dest === i) marker.hidden = true;
        else showMarker(k);
        edgeScroll(ev.clientX);
      };
      const up = (ev) => {
        b.removeEventListener("pointermove", move);
        b.removeEventListener("pointerup", up);
        b.removeEventListener("pointercancel", up);
        busy = false;
        b.classList.remove("is-dragging");
        b.style.transform = "";
        marker.hidden = true;
        if (!moving) {
          if (ev.type === "pointerup") select(i);
          catchUp();
          return;
        }
        blockDragged = true;
        // A click may not follow (released outside): the flag is for this press only.
        setTimeout(() => { blockDragged = false; }, 0);
        // Let go, or cancelled: a run may have reached the song meanwhile.
        const locked = lockedIndex();
        if (ev.type === "pointerup" && dest !== i && i > locked && dest > locked) {
          moveTrack(i, dest);
          select(dest);
        }
        catchUp();
      };
      b.addEventListener("pointermove", move);
      b.addEventListener("pointerup", up);
      b.addEventListener("pointercancel", up);
    });
  }

  // Alt and the left or right arrow key on a block: the song a place
  // earlier or later; the focus stays on it, and its name says its new
  // place (as the Playlist's Alt and Up or Down).
  function shift(i, dir) {
    const j = i + dir;
    const locked = lockedIndex();
    if (!dj.set[j] || i <= locked || j <= locked) return;
    moveTrack(i, j);
    content.querySelector(`.dj-tl-block-head[data-i="${j}"]`)?.focus();
  }

  // ── A song dragged in from the side library ──
  // It lands in the gap nearest where it is let go (the marker shows it),
  // or moves there when it is in the set already; on an empty Timeline it
  // starts the set. djStore.addTrack places it (the same gap maths as the
  // Playlist's and the Queue's drops), and refuses a song not finished and
  // a place the run's lock holds.

  const fromLibrary = (e) => [...(e.dataTransfer?.types || [])].includes(TRACK_DRAG_TYPE);
  const libraryGap = (e) => (dj.set.length ? gapAt(planBoxes(layout()).blocks, secAt(e.clientX), lockedIndex() + 1) : 0);
  function clearDrop() {
    marker.hidden = true;
    root.classList.remove("is-drop");
  }
  for (const zone of [frame, empty]) {
    zone.addEventListener("dragover", (e) => {
      if (!fromLibrary(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      root.classList.add("is-drop");
      if (dj.set.length) {
        showMarker(libraryGap(e));
        edgeScroll(e.clientX);
      }
    });
    zone.addEventListener("dragleave", (e) => {
      if (!frame.contains(e.relatedTarget) && !empty.contains(e.relatedTarget)) clearDrop();
    });
    zone.addEventListener("drop", (e) => {
      if (!fromLibrary(e)) return;
      e.preventDefault();
      const k = libraryGap(e);
      clearDrop();
      const id = e.dataTransfer.getData(TRACK_DRAG_TYPE);
      if (id) addTrack(id, k);
    });
  }
  // A drag let go elsewhere, or cancelled with Escape, leaves no marker.
  document.addEventListener("dragend", clearDrop);

  function region(i, lay, box, pps) {
    const pj = lay.joins[i];
    const bars = Math.round((pj.beats / BEATS_PER_BAR) * 10) / 10;
    const len = lengthText(pj);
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
    const full = t("dj.tl.regionLabelLen", { len, preset });
    const label = el("span", "dj-tl-region-label", widthPx < 90 ? (pj.free && pj.style === "cut" ? len : String(bars)) : full);
    if (pj.glide) r.append(fadeCurves(pj, i));
    r.append(label);
    const whyKey = { far: "dj.tl.whyFar", noTempo: "dj.tl.whyNoTempo", grid: "dj.tl.whyGrid" }[pj.why];
    const why = whyKey ? t(whyKey) : "";
    r.setAttribute("aria-label", t("dj.tl.regionAriaLen", { from: dj.set[i].title, to: dj.set[i + 1].title, len, preset }) + (why ? ` ${why}` : ""));
    r.setAttribute("aria-haspopup", "dialog");
    r.title = [`${full}.`, why, t("dj.tl.regionTitle")].filter(Boolean).join(" ");
    r.addEventListener("click", (e) => {
      // The click that ends a drag is the drag's.
      if (dragged) { dragged = false; e.preventDefault(); return; }
      toggleJoinEditor(i, r, (j) => content.querySelector(`.dj-tl-region[data-join="${j}"]`));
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

  // ── A transition's fades, its length edge and its Audition ──

  // Each song's gain over the overlap, as two lines across the transition
  // (the playing song's in its row's colour, the next song's in its own).
  function fadeCurves(pj, i) {
    const svgEl = document.createElementNS(SVG_NS, "svg");
    svgEl.setAttribute("class", "dj-tl-curves");
    svgEl.setAttribute("viewBox", "0 0 100 100");
    svgEl.setAttribute("preserveAspectRatio", "none");
    svgEl.setAttribute("aria-hidden", "true");
    for (const side of ["out", "in"]) {
      const line = document.createElementNS(SVG_NS, "polyline");
      const row = (side === "out" ? i : i + 1) % 2 ? "b" : "a";
      line.setAttribute("class", `dj-tl-curve dj-tl-curve-${side} dj-tl-curve-${row}`);
      line.setAttribute("vector-effect", "non-scaling-stroke");
      svgEl.append(line);
    }
    drawCurves(svgEl, pj);
    return svgEl;
  }

  function drawCurves(svgEl, pj) {
    const [outLine, inLine] = svgEl.querySelectorAll("polyline");
    const o = [];
    const n = [];
    for (let k = 0; k <= CURVE_POINTS; k++) {
      const x = (k / CURVE_POINTS) * 100;
      const g = joinGainsAt(pj, (k / CURVE_POINTS) * pj.dur);
      o.push(`${x.toFixed(2)},${(96 - g.out * 92).toFixed(2)}`);
      n.push(`${x.toFixed(2)},${(96 - g.in * 92).toFixed(2)}`);
    }
    outLine.setAttribute("points", o.join(" "));
    inLine.setAttribute("points", n.join(" "));
  }

  // The tools beside transition i, over its region: its fade handles (a
  // glide with fades, wide enough), its right edge (the length), Audition.
  function joinTools(i, pj, box, pps) {
    const out = [];
    const widthPx = box.width * pps;
    if (pj.glide && pj.fade && widthPx >= HANDLES_PX) {
      for (const which of ["out", "in"]) out.push(fadeHandle(i, pj, box, which));
    }
    out.push(edgeHandle(i, pj, box));
    if (widthPx >= AUDITION_PX) {
      const a = button("dj-icon-btn dj-icon-sm dj-tl-audition", () => auditionJoin(i));
      a.dataset.join = String(i);
      a.style.left = `${(box.left + box.width / 2) * pps}px`;
      out.push(a);
    }
    return out;
  }

  function paintAudition() {
    for (const a of content.querySelectorAll(".dj-tl-audition")) {
      const on = dj.audition?.i === Number(a.dataset.join);
      a.replaceChildren(icon(on ? "stopFill" : "playFill", 12, 1.5));
      a.setAttribute("aria-pressed", String(on));
      const from = dj.set[Number(a.dataset.join)]?.title ?? "";
      const to = dj.set[Number(a.dataset.join) + 1]?.title ?? "";
      a.setAttribute("aria-label", t(on ? "dj.tl.auditionStopAria" : "dj.tl.auditionAria", { from, to }));
      a.title = t(on ? "dj.join.auditionStop" : dj.run && !dj.audition ? "dj.audition.busy" : "dj.join.auditionTitle");
    }
  }

  const pct = (f) => `${Math.round(f * 100)}%`;

  // A fade handle: where the playing song's fade-out starts ("out") or the
  // next song's fade-in ends ("in"), as a fraction of the overlap.
  function fadeHandle(i, pj, box, which) {
    const key = which === "out" ? "fadeOut" : "fadeIn";
    // On its own song's row: the playing song's (i) or the next song's (i + 1).
    const row = (which === "out" ? i : i + 1) % 2 ? "b" : "a";
    const h = el("div", `dj-tl-fade-handle dj-tl-fadeh-${which} dj-tl-on-${row}`);
    h.tabIndex = 0;
    h.dataset.join = String(i);
    h.dataset.fade = which;
    h.setAttribute("role", "slider");
    h.setAttribute("aria-valuemin", "0");
    h.setAttribute("aria-valuemax", "100");
    const place = (frac) => {
      h.style.left = `${(box.left + fadeTime(pj, frac)) * dj.pps}px`;
      h.setAttribute("aria-valuenow", String(Math.round(frac * 100)));
      h.setAttribute("aria-valuetext", pct(frac));
      h.setAttribute("aria-label", t(`dj.tl.fade${which === "out" ? "Out" : "In"}Aria`, { from: dj.set[i].title, to: dj.set[i + 1].title, at: pct(frac) }));
      h.title = t(`dj.tl.fade${which === "out" ? "Out" : "In"}Title`, { at: pct(frac) });
    };
    place(pj.fade[key]);
    h.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const next = stepFade(pj, pj.fade[key], which, e.key === "ArrowLeft" ? -1 : 1);
      if (Math.abs(next - pj.fade[key]) > 1e-9) setJoinAt(i, { ...joinOf(i), [key]: next });
    });
    h.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      h.setPointerCapture(e.pointerId);
      busy = true;
      h.classList.add("is-dragging");
      let frac = pj.fade[key];
      const curves = content.querySelector(`.dj-tl-region[data-join="${i}"] .dj-tl-curves`);
      const move = (ev) => {
        frac = fadeFracAt(pj, secAt(ev.clientX) - pj.start, which, snap);
        place(frac);
        // The curves follow the handle while it moves.
        if (curves) drawCurves(curves, { ...pj, fade: { ...pj.fade, [key]: frac } });
        edgeScroll(ev.clientX);
      };
      const up = (ev) => {
        h.removeEventListener("pointermove", move);
        h.removeEventListener("pointerup", up);
        h.removeEventListener("pointercancel", up);
        busy = false;
        h.classList.remove("is-dragging");
        // One drag, one edit (one step of Undo).
        if (ev.type === "pointerup" && Math.abs(frac - pj.fade[key]) > 1e-9) setJoinAt(i, { ...joinOf(i), [key]: frac });
        render();
      };
      h.addEventListener("pointermove", move);
      h.addEventListener("pointerup", up);
      h.addEventListener("pointercancel", up);
    });
    return h;
  }

  // Seconds into the join where a Free length `len` would end it (the edge
  // drawn while it is dragged).
  function lengthEnd(pj, len) {
    if (len.ms !== undefined) return len.ms / 1000;
    if (len.beats <= pj.beats) return joinTimeAtBeat(pj, len.beats);
    const last = pj.glide ? pj.steps[pj.steps.length - 1].dur : pj.beats > 0 ? pj.dur / pj.beats : 0.5;
    return pj.dur + (len.beats - pj.beats) * last;
  }

  // The transition's right edge: its length. Dragged or moved with the
  // arrow keys, it makes the length Free.
  function edgeHandle(i, pj, box) {
    // On the playing song's row: where its part of the set ends.
    const h = el("div", `dj-tl-edge dj-tl-on-${i % 2 ? "b" : "a"}`);
    h.tabIndex = 0;
    h.dataset.join = String(i);
    h.setAttribute("role", "slider");
    h.setAttribute("aria-valuemin", "0");
    const g = layout().items[i]?.g;
    const text = lengthText(pj);
    h.setAttribute("aria-valuenow", String(Math.round(pj.style === "cut" ? pj.dur * 1000 : pj.beats)));
    h.setAttribute("aria-valuetext", text);
    h.setAttribute("aria-label", t("dj.tl.edgeAria", { from: dj.set[i].title, to: dj.set[i + 1].title, len: text }));
    h.title = t("dj.tl.edgeTitle", { len: text });
    h.style.left = `${(box.left + box.width) * dj.pps}px`;
    const set = (len) => {
      const j = { ...joinOf(i) };
      if (len.ms !== undefined) j.ms = len.ms;
      else j.beats = len.beats;
      setJoinAt(i, j);
    };
    const same = (len) => (len.ms !== undefined ? pj.free && Math.abs(len.ms - pj.dur * 1000) < 0.5 : pj.free && len.beats === Math.round(pj.beats));
    h.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const len = stepFreeLength(pj, e.key === "ArrowLeft" ? -1 : 1, snap, g);
      if (!same(len)) set(len);
    });
    h.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      h.setPointerCapture(e.pointerId);
      busy = true;
      h.classList.add("is-dragging");
      const r = content.querySelector(`.dj-tl-region[data-join="${i}"]`);
      const label = r?.querySelector(".dj-tl-region-label");
      let len = null;
      const move = (ev) => {
        len = freeLengthAt(pj, secAt(ev.clientX) - pj.start, snap, g);
        const end = lengthEnd(pj, len);
        h.style.left = `${(box.left + end) * dj.pps}px`;
        if (r) r.style.width = `${Math.max(6, end * dj.pps)}px`;
        if (label) label.textContent = len.ms !== undefined ? t("dj.join.secN", { sec: (len.ms / 1000).toFixed(2) }) : plural("dj.join.beatsN", len.beats);
        edgeScroll(ev.clientX);
      };
      const up = (ev) => {
        h.removeEventListener("pointermove", move);
        h.removeEventListener("pointerup", up);
        h.removeEventListener("pointercancel", up);
        busy = false;
        h.classList.remove("is-dragging");
        // One drag, one edit (one step of Undo).
        if (ev.type === "pointerup" && len && !same(len)) set(len);
        render();
      };
      h.addEventListener("pointermove", move);
      h.addEventListener("pointerup", up);
      h.addEventListener("pointercancel", up);
    });
    return h;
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
      busy = true;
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
        busy = false;
        r.classList.remove("is-dragging");
        // Drawn after the click this press may still give (it opens the editor).
        if (!moving) setTimeout(catchUp, 0);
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
    if (a.classList.contains("dj-tl-fade-handle")) return { fade: a.dataset.fade, join: a.dataset.join };
    if (a.classList.contains("dj-tl-edge")) return { edge: a.dataset.join };
    if (a.classList.contains("dj-tl-audition")) return { audition: a.dataset.join };
    if (a.classList.contains("dj-tl-block-head")) return { head: Number(a.dataset.i) };
    if (a.classList.contains("dj-tl-ruler")) return { ruler: true };
    return null;
  }
  function restoreFocus(f) {
    if (!f) return;
    let n = null;
    if (f.region != null) n = content.querySelector(`.dj-tl-region[data-join="${f.region}"]`);
    else if (f.fade != null) n = content.querySelector(`.dj-tl-fade-handle[data-join="${f.join}"][data-fade="${f.fade}"]`);
    else if (f.edge != null) n = content.querySelector(`.dj-tl-edge[data-join="${f.edge}"]`);
    else if (f.audition != null) n = content.querySelector(`.dj-tl-audition[data-join="${f.audition}"]`);
    else if (f.head != null) n = content.querySelector(`.dj-tl-block-head[data-i="${f.head}"]`);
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
      if (what === "history") return paintHistory();
      if (what === "note") return paintNote();
      if (what === "audition") return paintAudition();
      if (what === "now" || what === "run") {
        if (what === "run") paintAudition();
        if (what === "now") paintLive();
        else paintPlay();
        // The run's lock moved on (the next song began): the blocks show it.
        if (lockedIndex() === drawnLock) return;
      } else if (what === "zoom") return;
      if (busy) {
        stale = true;
        return;
      }
      if (what === "set" || what === "library" || what === "all" || what === "grid") refit();
      render();
    },
  };
}
