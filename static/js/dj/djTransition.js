// DJ Mode (preview mockup), Transition: one join of the set, a crossfade
// lane per stem.
//
// MixMeister fades whole tracks (with EQ to make room). With stems, each
// part fades on its own: the outgoing vocals can leave before the incoming
// ones start, the basslines can swap on one beat, the drums can carry on
// under both. For each stem, the outgoing track's lane (A, out) sits above
// the incoming track's (B, in), each with its gain envelope across the
// transition, and four bars of each song around it for context.
//
// The clash strip under the lanes marks where both tracks' bass or vocals
// are loud at once, the two overlaps a stem mix exists to avoid.

import { t } from "../i18n.js";
import { formatKey } from "../keyLabel.js";
import { el, button, tx, icon, makeSwitch, makeSelect, makeEnvelope, waveSvg, camelotBadge } from "./djUi.js";
import { dj, layout, change, selectJoin } from "./djStore.js";
import { peaksOf } from "./djData.js";
import {
  camelot, transitionHint, presetLanes, mirror, envValue, barsToSec, fmtPct,
  TRANSITION_PRESETS, TRANSITION_STEMS, TRANSITION_BARS,
} from "./djModel.js";

// Bars of each song shown either side of the transition.
const CONTEXT_BARS = 4;
// A stem "clashes" where both tracks play it above this gain.
const CLASH_GAIN = 0.45;
const CLASH_STEMS = ["bass", "vocals"];
const MATCH_KEY = {
  same: "dj.match.same", adjacent: "dj.match.adjacent", relative: "dj.match.relative", boost: "dj.match.boost",
  diagonal: "dj.match.diagonal", clash: "dj.match.clash", unknown: "dj.match.unknown",
};

export function createTransitionView() {
  const root = el("section", "dj-transition");

  // ── Head: which join, the two songs, the controls ──
  const head = el("div", "dj-card dj-tr-head");
  const nav = el("div", "dj-tr-nav");
  const prev = button("dj-icon-btn", () => selectJoin(dj.join - 1));
  prev.append(icon("up", 16));
  prev.firstChild.style.transform = "rotate(-90deg)";
  tx(prev, "dj.tr.prev", "label");
  const joinSel = el("select", "dj-sel dj-tr-joinsel");
  tx(joinSel, "dj.tr.joinAria", "aria-label");
  joinSel.addEventListener("change", () => selectJoin(Number(joinSel.value)));
  const next = button("dj-icon-btn", () => selectJoin(dj.join + 1));
  next.append(icon("up", 16));
  next.firstChild.style.transform = "rotate(90deg)";
  tx(next, "dj.tr.next", "label");
  nav.append(prev, joinSel, next);

  const pair = el("div", "dj-tr-pair");
  const hints = el("div", "dj-tr-hints");

  const ctl = el("div", "dj-tr-ctl");
  const preset = makeSelect("dj-tr-preset", "dj.tr.preset", TRANSITION_PRESETS.map((p) => [p, `dj.preset.${p}`]), "blend", (v) => {
    const tr = dj.transitions[dj.join];
    tr.preset = v;
    tr.lanes = presetLanes(v);
    change("transition");
  });
  const lenWrap = el("div", "dj-tr-len");
  lenWrap.setAttribute("role", "radiogroup");
  tx(lenWrap, "dj.tr.lengthAria", "aria-label");
  const lenLabel = tx(el("span", "dj-select-label"), "dj.tr.length");
  const lenBtns = TRANSITION_BARS.map((n) => {
    const b = button("dj-seg", () => {
      dj.transitions[dj.join].bars = n;
      change("transition");
    });
    b.setAttribute("role", "radio");
    b.dataset.bars = String(n);
    b.textContent = String(n);
    tx(b, "dj.tr.bars", "aria-label", { n });
    return b;
  });
  const segs = el("div", "dj-segs");
  segs.append(...lenBtns);
  lenWrap.append(lenLabel, segs);
  const mirrorSw = makeSwitch("dj-tr-mirror", "dj.tr.mirror", false, (on) => {
    dj.transitions[dj.join].mirror = on;
    if (on) {
      const lanes = dj.transitions[dj.join].lanes;
      for (const s of TRANSITION_STEMS) lanes[s].in = mirror(lanes[s].out);
      change("transition");
    }
  });
  const reset = button("dj-btn dj-btn-quiet", () => {
    const tr = dj.transitions[dj.join];
    tr.lanes = presetLanes(tr.preset);
    change("transition");
  });
  reset.append(icon("wand", 15), tx(el("span"), "dj.tr.reset"));
  const preview = button("dj-btn dj-btn-primary");
  preview.append(icon("headphones", 15), tx(el("span"), "dj.tr.preview"));
  preview.disabled = true;
  tx(preview, "dj.tr.previewOff", "title");
  ctl.append(preset.wrap, lenWrap, mirrorSw.b, reset, el("span", "dj-spacer"), preview);
  head.append(nav, pair, hints, ctl);

  // ── Lanes ──
  const frame = el("div", "dj-card dj-tr-frame");
  const lanesHead = el("div", "dj-tr-lanes-head");
  const lanes = el("div", "dj-tr-lanes");
  const clash = el("div", "dj-tr-clash");
  frame.append(lanesHead, lanes, clash);
  root.append(head, frame);

  function paintHead() {
    const i = dj.join;
    const a = dj.set[i];
    const b = dj.set[i + 1];
    const tr = dj.transitions[i];
    joinSel.replaceChildren();
    dj.transitions.forEach((_, k) => {
      const o = el("option", "", t("dj.tr.joinOption", { a: k + 1, b: k + 2, from: dj.set[k].title, to: dj.set[k + 1].title }));
      o.value = String(k);
      joinSel.append(o);
    });
    joinSel.value = String(i);
    prev.disabled = i <= 0;
    next.disabled = i >= dj.transitions.length - 1;

    pair.replaceChildren(side(a, "out", i), arrow(), side(b, "in", i + 1));
    const h = transitionHint(a, b);
    hints.replaceChildren();
    const k = el("span", `dj-hint is-${h.harmonic}`);
    k.append(icon("wheel", 13), el("span", "", t(MATCH_KEY[h.match], { from: camelot(a.key)?.code || "-", to: camelot(b.key)?.code || "-" })));
    const tp = el("span", `dj-hint is-${h.tempo}`);
    tp.append(icon("sync", 13), el("span", "", h.jump ? t(h.jump.half ? "dj.tempo.jumpHalf" : "dj.tempo.jump", { pct: fmtPct(h.jump.pct) }) : t("dj.tempo.unknown")));
    const it = layout().items[i];
    const at = el("span", "dj-hint is-unknown");
    at.append(icon("timeline", 13), el("span", "", t("dj.tr.at", { bpm: Math.round(it.mixBpm), seconds: Math.round(it.overlapOut) })));
    hints.append(k, tp, at);

    preset.sel.value = tr.preset;
    for (const btn of lenBtns) btn.setAttribute("aria-checked", String(Number(btn.dataset.bars) === tr.bars));
    mirrorSw.set(tr.mirror);
  }

  function side(tr, dir, n) {
    const box = el("div", `dj-tr-side dj-tr-${dir}`);
    const tag = el("span", "dj-tr-dir", t(dir === "out" ? "dj.tr.outTag" : "dj.tr.inTag"));
    const names = el("div", "dj-tr-names");
    names.append(el("span", "dj-tr-title", `${n + 1}. ${tr.title}`), el("span", "dj-tr-artist", `${tr.artist || ""}${tr.real ? "" : ` (${t("dj.fakeTag")})`}`));
    const meta = el("div", "dj-tr-meta");
    meta.append(camelotBadge(camelot(tr.key)), el("span", "", formatKey(tr.key, null, t) || "-"), el("span", "", tr.bpm ? t("dj.bpm", { bpm: Math.round(tr.bpm) }) : "-"));
    box.append(tag, names, meta);
    return box;
  }

  function arrow() {
    const a = el("span", "dj-tr-arrow");
    a.append(icon("transition", 22));
    return a;
  }

  function paintLanes() {
    const focus = focusedPoint();
    const i = dj.join;
    const a = dj.set[i];
    const b = dj.set[i + 1];
    const tr = dj.transitions[i];
    const it = layout().items[i];
    const overlapMix = it.overlapOut;
    // The window: CONTEXT_BARS before, the transition, CONTEXT_BARS after, in bars.
    const totalBars = tr.bars + CONTEXT_BARS * 2;
    const pre = CONTEXT_BARS / totalBars;
    const mid = tr.bars / totalBars;
    root.style.setProperty("--tr-pre", `${pre * 100}%`);
    root.style.setProperty("--tr-mid", `${mid * 100}%`);

    // Song fractions: A's transition is its last overlap seconds (in its own
    // time), B's its first.
    const itB = layout().items[i + 1];
    const aOver = overlapMix * it.rate;
    const bOver = overlapMix * itB.rate;
    const aCtx = barsToSec(CONTEXT_BARS, a.bpm || 120);
    const bCtx = barsToSec(CONTEXT_BARS, b.bpm || 120);
    const aFrom = Math.max(0, (a.duration - aOver - aCtx) / a.duration);
    const bTo = Math.min(1, (bOver + bCtx) / b.duration);

    // Bar ruler
    lanesHead.replaceChildren();
    const lab = el("div", "dj-tr-lab dj-tr-lab-ruler");
    lab.append(tx(el("span"), "dj.tr.bar"));
    const ruler = el("div", "dj-tr-ruler");
    const every = tr.bars > 32 ? 8 : tr.bars > 16 ? 4 : tr.bars > 8 ? 2 : 1;
    for (let k = 0; k <= totalBars; k++) {
      const rel = k - CONTEXT_BARS;
      const major = rel === 0 || rel === tr.bars;
      if (!major && rel % every !== 0) continue;
      // Bars before are -4 to -1, the transition's own bars 1 to n, then
      // its end, then +1 to +4 after it.
      const text = rel < 0 ? String(rel) : rel < tr.bars ? String(rel + 1) : rel === tr.bars ? t("dj.tr.end") : `+${rel - tr.bars}`;
      const tick = el("span", `dj-tr-tick${major ? " is-edge" : ""}`, text);
      tick.style.left = `${(k / totalBars) * 100}%`;
      ruler.append(tick);
    }
    lanesHead.append(lab, ruler);

    lanes.replaceChildren();
    const pk = { a: peaksOf(a), b: peaksOf(b) };
    for (const s of TRANSITION_STEMS) {
      for (const dir of ["out", "in"]) {
        const tr2 = dir === "out" ? a : b;
        const row = el("div", `dj-tr-row dj-stem-${s} is-${dir}`);
        const label = el("div", "dj-tr-lab");
        label.append(el("span", "dj-stem-chip"), el("span", "dj-tr-lab-name", t(`stem.${s}`)), el("span", "dj-tr-lab-dir", t(dir === "out" ? "dj.tr.outShort" : "dj.tr.inShort")));
        const lane = el("div", "dj-tr-lane");
        // Bar lines
        for (let k = 0; k <= totalBars; k++) {
          const rel = k - CONTEXT_BARS;
          if (rel % every !== 0 && rel !== tr.bars) continue;
          const g = el("span", `dj-tr-gridline${rel === 0 || rel === tr.bars ? " is-edge" : ""}`);
          g.style.left = `${(k / totalBars) * 100}%`;
          lane.append(g);
        }
        // The waveform: A up to the transition's end, B from its start.
        const wave = el("div", `dj-tr-wave is-${dir}`);
        const p = dir === "out" ? pk.a : pk.b;
        if (p) wave.append(waveSvg(p[s], dir === "out" ? aFrom : 0, dir === "out" ? 1 : bTo, "dj-wave dj-wave-stem"));
        lane.append(wave);
        const host = el("div", "dj-tr-env");
        host.dataset.env = `${s}-${dir}`;
        lane.append(host);
        const ed = makeEnvelope({
          host,
          cls: `dj-env-stem dj-env-${s}`,
          labelKey: "dj.tr.point",
          labelVars: () => ({ stem: t(`stem.${s}`), title: tr2.title }),
          get: () => dj.transitions[dj.join].lanes[s][dir],
          set: (pts, done) => {
            const tx2 = dj.transitions[dj.join];
            tx2.lanes[s][dir] = pts;
            if (tx2.mirror) {
              tx2.lanes[s][dir === "out" ? "in" : "out"] = mirror(pts);
              editors.get(`${s}-${dir === "out" ? "in" : "out"}`)?.paint();
            }
            paintClash();
            if (done) change("envelope");
          },
        });
        editors.set(`${s}-${dir}`, ed);
        row.append(label, lane);
        lanes.append(row);
      }
    }
    paintClash();
    restoreFocus(focus);
  }

  // The lane editors of the join on screen, by "stem-dir", so "B follows
  // A" can redraw the other lane of a stem while one is dragged.
  const editors = new Map();

  function paintClash() {
    const tr = dj.transitions[dj.join];
    clash.replaceChildren();
    const head2 = el("div", "dj-tr-lab");
    head2.append(tx(el("span"), "dj.tr.clashLabel"));
    const strip = el("div", "dj-tr-clash-strip");
    const notes = [];
    const STEPS = 200;
    for (const s of CLASH_STEMS) {
      const runs = [];
      let startX = null;
      for (let k = 0; k <= STEPS; k++) {
        const x = k / STEPS;
        const both = envValue(tr.lanes[s].out, x) > CLASH_GAIN && envValue(tr.lanes[s].in, x) > CLASH_GAIN;
        if (both && startX == null) startX = x;
        if ((!both || k === STEPS) && startX != null) {
          runs.push([startX, x]);
          startX = null;
        }
      }
      for (const [x0, x1] of runs) {
        const m = el("span", `dj-tr-clash-mark dj-stem-${s}`);
        m.style.left = `calc(var(--tr-pre) + var(--tr-mid) * ${x0})`;
        m.style.width = `calc(var(--tr-mid) * ${Math.max(0.005, x1 - x0)})`;
        strip.append(m);
      }
      const bars = runs.reduce((n, [x0, x1]) => n + (x1 - x0) * tr.bars, 0);
      if (bars >= 0.5) notes.push(t(`dj.tr.clash.${s}`, { bars: Math.round(bars) }));
    }
    const note = el("p", `dj-tr-clash-note ${notes.length ? "is-warn" : "is-ok"}`);
    note.textContent = notes.length ? notes.join(" ") : t("dj.tr.clashNone");
    clash.append(head2, strip, note);
  }

  function focusedPoint() {
    const a = document.activeElement;
    if (!(a instanceof Element) || !lanes.contains(a) || !a.classList.contains("dj-env-dot")) return null;
    return { env: a.closest("[data-env]")?.dataset.env, i: a.dataset.i };
  }
  function restoreFocus(f) {
    if (!f?.env) return;
    lanes.querySelector(`[data-env="${f.env}"] .dj-env-dot[data-i="${f.i}"]`)?.focus({ preventScroll: true });
  }

  function render() {
    if (!dj.transitions.length) return;
    dj.join = Math.min(dj.join, dj.transitions.length - 1);
    editors.clear();
    paintHead();
    paintLanes();
  }

  render();
  return {
    el: root,
    update(what) {
      if (what === "envelope" || what === "zoom") return;
      render();
    },
  };
}
