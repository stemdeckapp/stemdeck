// DJ Mode, Playlist: the set in play order.
//
// The set is the Queue under the decks (djSet.js, kept on the server): the
// same songs in the same order, and every change here is saved and shows
// there and on the Timeline at once.
//
// Each row is a song with its BPM, key and Camelot code, and A and B to put
// it on a deck. Between two rows, how well they join (key and tempo) and the
// transition there: its button opens the join editor (djJoin.js), its
// length in bars and its style, which Auto-mix plays. The order changes by
// dragging a row's grip, or from the keyboard: Alt+Up and Alt+Down on a row
// (or its Up and Down buttons); Delete takes a row out. A song dragged in
// from the side library lands where it is dropped. While a song of the set
// plays on a deck, its row says so and how far it is.
//
// Beside it, the set's numbers, the Camelot wheel with the set's path round
// it, and the library's other songs sorted by how well each would follow
// the selected one, each with + to add it after the selected song.

import { t } from "../i18n.js";
import { formatKey } from "../keyLabel.js";
import { el, button, tx, icon, svg, camelotBadge, camelotColor } from "./djUi.js";
import { dj, layout, suggestable, moveTrack, addTrack, removeTrack, select, joinAt, loadOnDeck } from "./djStore.js";
import { camelot, compatibleCodes, transitionHint, suggestNext, fmtClock, fmtPct as signed } from "./djModel.js";
import { ensureJoinEditor, toggleJoinEditor } from "./djJoin.js";
import { TRACK_DRAG_TYPE } from "../catalog.js";
import { dropIndex } from "../karaoke/karaokeModel.js";

const MATCH_KEY = {
  same: "dj.match.same",
  adjacent: "dj.match.adjacent",
  relative: "dj.match.relative",
  boost: "dj.match.boost",
  diagonal: "dj.match.diagonal",
  clash: "dj.match.clash",
  unknown: "dj.match.unknown",
};

export function createPlaylistView() {
  const root = el("section", "dj-playlist");

  // ── The set ──
  const main = el("div", "dj-card dj-pl-main");
  const mainHead = el("div", "dj-card-head");
  mainHead.append(tx(el("h3", "dj-card-title"), "dj.pl.title"), tx(el("p", "dj-card-hint"), "dj.pl.hint"));
  const cols = el("div", "dj-pl-cols");
  cols.setAttribute("aria-hidden", "true");
  for (const k of ["dj.pl.col.num", "", "dj.pl.col.song", "dj.pl.col.bpm", "dj.pl.col.key", "dj.pl.col.camelot", "dj.pl.col.length", "dj.pl.col.stems", ""]) {
    const c = el("span");
    if (k) tx(c, k);
    cols.append(c);
  }
  const list = el("ol", "dj-pl-list");
  tx(list, "dj.pl.listAria", "aria-label");
  const empty = tx(el("p", "dj-pl-empty"), "dj.pl.empty");
  const drop = el("div", "dj-pl-drop");
  drop.hidden = true;
  const scroller = el("div", "dj-pl-scroll");
  scroller.append(list, empty, drop);
  main.append(mainHead, cols, scroller);

  // ── Side column ──
  const side = el("aside", "dj-pl-side");
  const stats = el("div", "dj-card dj-pl-stats");
  const wheelCard = el("div", "dj-card dj-pl-wheel");
  const wheelHead = el("div", "dj-card-head");
  wheelHead.append(tx(el("h3", "dj-card-title"), "dj.wheel.title"));
  const wheelBox = el("div", "dj-wheel-box");
  const wheelLegend = el("p", "dj-wheel-legend");
  wheelCard.append(wheelHead, wheelBox, wheelLegend);
  const suggest = el("div", "dj-card dj-pl-suggest");
  const sugHead = el("div", "dj-card-head");
  const sugTitle = el("h3", "dj-card-title");
  sugHead.append(sugTitle);
  const sugList = el("ul", "dj-sug-list");
  suggest.append(sugHead, sugList);
  side.append(stats, wheelCard, suggest);

  root.append(main, side);
  // The join editor exists before it is first opened, so the Guide finds it.
  ensureJoinEditor();

  // ── Rows ──

  function row(tr, i) {
    const li = el("li", "dj-pl-row");
    li.tabIndex = 0;
    li.dataset.i = String(i);
    li.dataset.id = tr.id;
    if (i === dj.selected) li.classList.add("is-selected");
    li.setAttribute("aria-current", i === dj.selected ? "true" : "false");
    const cam = camelot(tr.key);

    const num = el("span", "dj-pl-num", String(i + 1));
    const grip = button("dj-pl-grip");
    grip.append(icon("grip", 16));
    grip.setAttribute("aria-label", t("dj.pl.drag", { title: tr.title }));
    grip.title = t("dj.pl.dragTitle");
    grip.tabIndex = -1;
    grip.addEventListener("pointerdown", (e) => startDrag(e, i, li));
    // The click that ends a drag is not a click on the row (whose index is old by then).
    grip.addEventListener("click", (e) => e.stopPropagation());

    const song = el("span", "dj-pl-song");
    const cover = el("span", "dj-pl-cover");
    if (tr.thumb) {
      const img = el("img");
      img.src = tr.thumb;
      img.alt = "";
      img.loading = "lazy";
      cover.append(img);
    } else {
      cover.style.setProperty("--cover", camelotColor(cam, 0.35));
      cover.textContent = (tr.artist || tr.title || "?").slice(0, 1).toUpperCase();
    }
    const names = el("span", "dj-pl-names");
    const title = el("span", "dj-pl-title", tr.title);
    const artist = el("span", "dj-pl-artist", tr.artist || "");
    // While it plays on a deck: which, and how far (paintNow).
    const now = el("span", "dj-pl-now");
    now.hidden = true;
    names.append(title, artist, now);
    song.append(cover, names);

    const bpm = el("span", "dj-pl-bpm");
    bpm.append(el("b", "", tr.bpm ? String(Math.round(tr.bpm)) : "-"));
    const key = el("span", "dj-pl-key", formatKey(tr.key, null, t) || "-");
    const camCell = el("span", "dj-pl-cam");
    camCell.append(camelotBadge(cam));
    const len = el("span", "dj-pl-len", fmtClock(tr.duration));
    const stems = el("span", "dj-pl-stems");
    for (const s of ["vocals", "drums", "bass", "other"]) {
      const has = s === "other" ? tr.stems.some((n) => ["other", "guitar", "piano"].includes(n)) : tr.stems.some((n) => n === s || (s === "vocals" && n.endsWith("_vocals")));
      const d = el("span", `dj-stem-dot dj-stem-${s}`);
      d.classList.toggle("is-off", !has);
      d.title = t(`stem.${s}`);
      stems.append(d);
    }
    const acts = el("span", "dj-pl-acts");
    const up = button("dj-icon-btn dj-icon-sm dj-pl-up", (e) => { e.stopPropagation(); move(i, i - 1); });
    up.append(icon("up", 14));
    tx(up, "dj.pl.moveUp", "label");
    up.disabled = i === 0;
    const down = button("dj-icon-btn dj-icon-sm dj-pl-down", (e) => { e.stopPropagation(); move(i, i + 1); });
    down.append(icon("down", 14));
    tx(down, "dj.pl.moveDown", "label");
    down.disabled = i === dj.set.length - 1;
    const rm = button("dj-icon-btn dj-icon-sm dj-pl-remove", (e) => {
      e.stopPropagation();
      remove(i);
    });
    rm.append(icon("trash", 14));
    tx(rm, "dj.pl.remove", "label");
    // A and B: the song on that deck, as the Queue's and the library's A and B.
    const loads = el("span", "dj-load dj-pl-loads");
    for (const L of ["A", "B"]) {
      const b = button(`dj-load-btn dj-pl-load dj-side-${L.toLowerCase()}`, (e) => {
        e.stopPropagation();
        loadOnDeck(L, tr.id);
      });
      b.textContent = L;
      b.dataset.deck = L;
      b.setAttribute("aria-label", t("dj.lib.loadTo", { title: tr.title, letter: L }));
      b.title = t("dj.lib.loadTo", { title: tr.title, letter: L });
      loads.append(b);
    }
    acts.append(loads, up, down, rm);

    li.append(num, grip, song, bpm, key, camCell, len, stems, acts);
    li.setAttribute("aria-label", t("dj.pl.rowAria", { n: i + 1, title: tr.title, artist: tr.artist || "", bpm: tr.bpm ? Math.round(tr.bpm) : "-", key: formatKey(tr.key, null, t) || "-", camelot: cam?.code || "-" }));
    li.addEventListener("click", () => select(i));
    li.addEventListener("keydown", (e) => {
      if (e.target !== li) return;
      if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        move(i, e.key === "ArrowUp" ? i - 1 : i + 1);
      } else if (!e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const j = e.key === "ArrowUp" ? i - 1 : i + 1;
        if (dj.set[j]) {
          select(j);
          focusRow(j);
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(i);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        remove(i);
      }
    });
    return li;
  }

  // A row leaves: the focus goes to the row now in its place (or the last).
  // (The list is drawn again inside removeTrack, so the place is set first.)
  function remove(i) {
    if (!dj.set[i]) return;
    refocus = Math.min(i, dj.set.length - 2);
    if (!removeTrack(i)) refocus = null;
  }
  let refocus = null;

  function joinRow(i) {
    const a = dj.set[i];
    const b = dj.set[i + 1];
    const h = transitionHint(a, b);
    const join = joinAt(i);
    const li = el("li", `dj-pl-join is-${h.overall}`);
    const ca = camelot(a.key);
    const cb = camelot(b.key);
    const keyHint = el("span", `dj-hint is-${h.harmonic}`);
    keyHint.append(icon("wheel", 13), el("span", "", t(MATCH_KEY[h.match], { from: ca?.code || "-", to: cb?.code || "-" })));
    const tempoHint = el("span", `dj-hint is-${h.tempo}`);
    const jumpText = h.jump
      ? t(h.jump.half ? "dj.tempo.jumpHalf" : "dj.tempo.jump", { pct: signed(h.jump.pct) })
      : t("dj.tempo.unknown");
    tempoHint.append(icon("sync", 13), el("span", "", jumpText));
    // The transition here: its button opens the join editor.
    const plan = button("dj-btn dj-btn-quiet dj-join-plan dj-pl-join-edit", () => toggleJoinEditor(i, plan));
    plan.dataset.join = String(i);
    plan.append(icon("sync", 13), el("span", "", t("dj.pl.joinPlan", { bars: join.bars, preset: t(`dj.preset.${join.style}`) })));
    plan.setAttribute("aria-label", t("dj.pl.joinEdit", { from: a.title, to: b.title, bars: join.bars, preset: t(`dj.preset.${join.style}`) }));
    plan.setAttribute("aria-haspopup", "dialog");
    li.append(el("span", "dj-join-line"), keyHint, tempoHint, plan);
    return li;
  }

  function focusRow(i) {
    list.querySelector(`.dj-pl-row[data-i="${i}"]`)?.focus({ preventScroll: false });
  }

  function move(from, to) {
    if (!dj.set[to]) return;
    moveTrack(from, to);
    focusRow(to);
  }

  // ── Drag to reorder ──

  function startDrag(e, from, li) {
    if (e.button !== 0) return;
    e.preventDefault();
    const grip = e.currentTarget;
    // Selecting now would redraw the list and drop the grip holding the
    // pointer: the dragged song is selected when it lands.
    grip.setPointerCapture(e.pointerId);
    const rowEl = list.querySelector(`.dj-pl-row[data-i="${from}"]`) || li;
    rowEl.classList.add("is-dragging");
    const rows = () => [...list.querySelectorAll(".dj-pl-row")];
    const onMove = (ev) => {
      const rs = rows();
      // The slot is the number of row middles above the pointer.
      let k = rs.findIndex((r) => ev.clientY < r.getBoundingClientRect().top + r.offsetHeight / 2);
      if (k < 0) k = rs.length;
      const box = scroller.getBoundingClientRect();
      const y = k < rs.length ? rs[k].getBoundingClientRect().top - 3 : rs[rs.length - 1].getBoundingClientRect().bottom + 3;
      drop.hidden = false;
      drop.style.top = `${y - box.top + scroller.scrollTop}px`;
      drop.dataset.dest = String(k > from ? k - 1 : k);
      // Near an edge of a list taller than its card, the list scrolls.
      if (ev.clientY < box.top + 28) scroller.scrollTop -= 10;
      else if (ev.clientY > box.bottom - 28) scroller.scrollTop += 10;
    };
    const onUp = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onUp);
      rowEl.classList.remove("is-dragging");
      const dest = drop.hidden ? from : Number(drop.dataset.dest);
      drop.hidden = true;
      if (dest !== from) move(from, dest);
      select(dest);
      focusRow(dest);
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onUp);
  }

  // ── A song dragged in from the side library ──
  // It lands where it is dropped (between the rows it is dropped between),
  // or moves there when it is in the set already.

  const fromLibrary = (e) => [...(e.dataTransfer?.types || [])].includes(TRACK_DRAG_TYPE);
  const libraryIndex = (e) => dropIndex([...list.querySelectorAll(".dj-pl-row")].map((r) => {
    const b = r.getBoundingClientRect();
    return { top: b.top, height: b.height };
  }), e.clientY);
  scroller.addEventListener("dragover", (e) => {
    if (!fromLibrary(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    const rs = [...list.querySelectorAll(".dj-pl-row")];
    const k = libraryIndex(e);
    const box = scroller.getBoundingClientRect();
    const y = k < rs.length ? rs[k].getBoundingClientRect().top - 3 : (rs.length ? rs[rs.length - 1].getBoundingClientRect().bottom + 3 : box.top + 8);
    drop.hidden = false;
    drop.style.top = `${y - box.top + scroller.scrollTop}px`;
  });
  scroller.addEventListener("dragleave", (e) => {
    if (!scroller.contains(e.relatedTarget)) drop.hidden = true;
  });
  scroller.addEventListener("drop", (e) => {
    if (!fromLibrary(e)) return;
    e.preventDefault();
    drop.hidden = true;
    const id = e.dataTransfer.getData(TRACK_DRAG_TYPE);
    if (id) addTrack(id, libraryIndex(e));
  });

  // ── Where the set plays ──
  // The row of the song heard on a deck: "Playing on A, 1:23 of 4:56",
  // written only when it changes (the decks tell every 50 ms).

  function paintNow() {
    const n = dj.now;
    for (const li of list.querySelectorAll(".dj-pl-row")) {
      const i = Number(li.dataset.i);
      const on = !!n && n.index === i && dj.set[i]?.id === n.id;
      li.classList.toggle("is-playing", on);
      const tag = li.querySelector(".dj-pl-now");
      if (!tag) continue;
      const text = on ? t("dj.pl.playing", { letter: n.deck, time: fmtClock(n.pos), length: fmtClock(dj.set[i].duration) }) : "";
      if (tag.textContent !== text) tag.textContent = text;
      tag.hidden = !on;
    }
  }

  // ── Side ──

  function paintStats() {
    const lay = layout();
    const hints = dj.set.slice(1).map((b, i) => transitionHint(dj.set[i], b));
    const good = hints.filter((h) => h.harmonic === "good").length;
    const smooth = hints.filter((h) => h.tempo !== "bad").length;
    const bpms = dj.set.map((tr) => tr.bpm).filter(Boolean);
    stats.replaceChildren();
    const items = [
      ["dj.stats.length", fmtClock(lay.total)],
      ["dj.stats.harmonic", t("dj.stats.ofJoins", { n: good, of: hints.length })],
      ["dj.stats.tempo", t("dj.stats.ofJoins", { n: smooth, of: hints.length })],
      ["dj.stats.range", bpms.length ? t("dj.head.tempoRange", { from: Math.round(Math.min(...bpms)), to: Math.round(Math.max(...bpms)) }) : "-"],
    ];
    for (const [k, v] of items) {
      const cell = el("div", "dj-stat");
      cell.append(el("span", "dj-stat-label", t(k)), el("span", "dj-stat-value", v));
      stats.append(cell);
    }
  }

  function paintWheel() {
    wheelBox.replaceChildren(drawWheel());
    const tr = dj.set[dj.selected];
    const c = camelot(tr?.key);
    wheelLegend.textContent = c
      ? t("dj.wheel.legend", { title: tr.title, code: c.code, codes: compatibleCodes(tr.key).slice(1).join(", ") })
      : t("dj.wheel.noKey");
  }

  function drawWheel() {
    const size = 260;
    const cx = size / 2;
    const s = svg("svg", { class: "dj-wheel", viewBox: `0 0 ${size} ${size}`, role: "img" });
    s.setAttribute("aria-label", t("dj.wheel.aria"));
    const sel = camelot(dj.set[dj.selected]?.key);
    const good = new Set(compatibleCodes(dj.set[dj.selected]?.key));
    const inSet = new Set(dj.set.map((tr) => camelot(tr.key)?.code).filter(Boolean));
    const rings = { B: [86, 124], A: [50, 86] };
    const angle = (num) => ((num % 12) * 30 - 90 - 15) * (Math.PI / 180);
    const pt = (r, a) => [cx + r * Math.cos(a), cx + r * Math.sin(a)];
    for (const letter of ["B", "A"]) {
      const [r0, r1] = rings[letter];
      for (let num = 1; num <= 12; num++) {
        const code = `${num}${letter}`;
        const a0 = angle(num);
        const a1 = a0 + (30 * Math.PI) / 180;
        const [x0, y0] = pt(r1, a0);
        const [x1, y1] = pt(r1, a1);
        const [x2, y2] = pt(r0, a1);
        const [x3, y3] = pt(r0, a0);
        const c = { num, letter };
        const state = sel?.code === code ? "sel" : good.has(code) ? "good" : inSet.has(code) ? "set" : "off";
        const alpha = { sel: 0.95, good: 0.55, set: 0.32, off: 0.1 }[state];
        const seg = svg("path", {
          d: `M${x0} ${y0} A${r1} ${r1} 0 0 1 ${x1} ${y1} L${x2} ${y2} A${r0} ${r0} 0 0 0 ${x3} ${y3} Z`,
          fill: camelotColor(c, alpha),
          class: `dj-wheel-seg is-${state}`,
        });
        s.append(seg);
        const [tx0, ty0] = pt((r0 + r1) / 2, a0 + (15 * Math.PI) / 180);
        const label = svg("text", { x: tx0, y: ty0 + 3.5, class: `dj-wheel-label is-${state}`, "text-anchor": "middle" });
        label.textContent = code;
        s.append(label);
      }
    }
    // The set's path round the wheel, in play order.
    const centres = dj.set.map((tr) => {
      const c = camelot(tr.key);
      if (!c) return null;
      const [r0, r1] = rings[c.letter];
      return pt((r0 + r1) / 2, angle(c.num) + (15 * Math.PI) / 180);
    });
    let d = "";
    for (const p of centres) if (p) d += `${d ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`;
    if (d) s.append(svg("path", { d, class: "dj-wheel-path" }));
    centres.forEach((p, i) => {
      if (!p) return;
      const g = svg("g", { class: `dj-wheel-step${i === dj.selected ? " is-sel" : ""}` });
      g.append(svg("circle", { cx: p[0], cy: p[1], r: 7.5 }));
      const n = svg("text", { x: p[0], y: p[1] + 3.2, "text-anchor": "middle" });
      n.textContent = String(i + 1);
      g.append(n);
      s.append(g);
    });
    const centre = svg("text", { x: cx, y: cx - 4, class: "dj-wheel-centre", "text-anchor": "middle" });
    centre.textContent = sel?.code || "-";
    const sub = svg("text", { x: cx, y: cx + 14, class: "dj-wheel-centre-sub", "text-anchor": "middle" });
    sub.textContent = formatKey(dj.set[dj.selected]?.key, null, t) || "";
    s.append(centre, sub);
    return s;
  }

  function paintSuggest() {
    const from = dj.set[dj.selected];
    sugTitle.textContent = from ? t("dj.sug.title", { title: from.title }) : t("dj.sug.titleNone");
    sugList.replaceChildren();
    const cands = suggestNext(from, suggestable());
    if (!cands.length) {
      sugList.append(el("li", "dj-sug-empty", t("dj.sug.empty")));
      return;
    }
    for (const c of cands) {
      const h = transitionHint(from, c);
      const li = el("li", "dj-sug-row");
      const cam = camelotBadge(camelot(c.key));
      const names = el("span", "dj-sug-names");
      const title = el("span", "dj-sug-title", c.title);
      title.title = `${c.title}${c.artist ? `, ${c.artist}` : ""}`;
      // How it would join: the key (short) and the tempo change, each in
      // its own colour, so a good key with a far tempo reads as both.
      const meta = el("span", "dj-sug-meta");
      const bpm = el("span", "dj-sug-bpm", c.bpm ? t("dj.bpm", { bpm: Math.round(c.bpm) }) : "-");
      const keyChip = el("span", `dj-hint dj-hint-sm is-${h.harmonic}`, t(`dj.matchShort.${h.match}`));
      keyChip.title = t(MATCH_KEY[h.match], { from: camelot(from?.key)?.code || "-", to: camelot(c.key)?.code || "-" });
      const tempoChip = el("span", `dj-hint dj-hint-sm is-${h.tempo}`, h.jump ? `${signed(h.jump.pct)}%` : "-");
      tempoChip.title = h.jump ? t(h.jump.half ? "dj.tempo.jumpHalf" : "dj.tempo.jump", { pct: signed(h.jump.pct) }) : t("dj.tempo.unknown");
      meta.append(bpm, keyChip, tempoChip);
      names.append(title, meta);
      const add = button("dj-icon-btn dj-icon-sm dj-add", () => addTrack(c.id, dj.set.length ? dj.selected + 1 : 0));
      add.append(icon("plus", 14));
      add.setAttribute("aria-label", t("dj.sug.add", { title: c.title }));
      add.title = t("dj.sug.addTitle");
      li.append(cam, names, add);
      sugList.append(li);
    }
  }

  function render() {
    const focused = document.activeElement?.closest?.(".dj-pl-row")?.dataset.i;
    const joinFocused = document.activeElement?.closest?.(".dj-pl-join-edit")?.dataset.join;
    list.replaceChildren();
    dj.set.forEach((tr, i) => {
      list.append(row(tr, i));
      if (i < dj.set.length - 1) list.append(joinRow(i));
    });
    empty.hidden = dj.set.length > 0;
    if (refocus != null) {
      if (refocus >= 0) focusRow(refocus);
      refocus = null;
    } else if (focused != null && root.contains(document.activeElement) === false) focusRow(Number(focused));
    else if (joinFocused != null && root.contains(document.activeElement) === false) list.querySelector(`.dj-pl-join-edit[data-join="${joinFocused}"]`)?.focus({ preventScroll: true });
    paintNow();
    paintStats();
    paintWheel();
    paintSuggest();
  }

  render();
  return {
    el: root,
    update(what) {
      if (what === "now") paintNow();
      else if (what !== "peaks" && what !== "zoom" && what !== "run") render();
    },
  };
}
