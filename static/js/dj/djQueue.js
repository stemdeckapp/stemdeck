// DJ Mode, Decks: the Queue under the decks, the set in play order, and
// Auto-mix, which plays it.
//
// The Queue is DJ Mode's one set (djSet.js): the Playlist and the Timeline
// show the same songs in the same order, and an edit in any of the three is
// an edit of all three.
//
// Songs come from the side library: a row dragged in (catalog.js
// TRACK_DRAG_TYPE, as Karaoke's queue takes one, karaokeQueue.js), or the
// Queue button on a row. Rows are put in order by dragging them, or with
// Alt and the up and down arrows; X, Delete or Backspace takes one out. A
// song is in the Queue once, as in Karaoke's: adding it again moves it
// (djStore.addTrack: a drop goes into the gap under the pointer, the same
// maths as the Playlist's and the Timeline's). During a hands-free run the
// song playing and those before it stay in place (djStore's set edits
// refuse it): their rows show a lock and cannot be dragged or taken out.
//
// Each row has its cover, title and artist, BPM, how it goes with what the
// decks play (djFit.goesWith; "On A", "On B" or "On A and B" for a song on a
// deck) and its length, and loads on deck A or B. The set is kept on the
// server (GET and PUT /api/dj/queue, app/api/dj.py), so it is there after a
// reload.
//
// Auto-mix: its switch, the song it brings in next, how and when, and what
// is left, are in the Queue's header. With it on, djDecks.js plays the set
// hands-free: the song after the playing one (djModel.nextInSet) goes on
// the idle deck in good time and comes in as the set's plan has it
// (djPlan.js: where, its bars and style, the tempo glide). The songs stay
// in the set as it plays it: the Playlist and the Timeline show where it
// is.

import { t } from "../i18n.js";
import { el, button, tx, icon, makeSwitch } from "./djUi.js";
import { fmtClock, nextInSet, joinFor, BEATS_PER_BAR } from "./djModel.js";
import { goesWith, outgoingDeck, deckOf } from "./djFit.js";
import { dropIndex } from "../karaoke/karaokeModel.js";
import { TRACK_DRAG_TYPE } from "../catalog.js";
import { dj, onChange, setIds, addTrack, moveTrack, removeTrack, lockedIndex, layout } from "./djStore.js";
import { refreshSet } from "./djSet.js";

// What a Queue row carries while it is dragged inside the Queue. Not
// text/plain: the library's own drop targets read that as a track id.
const QUEUE_DRAG_TYPE = "application/x-stemdeck-dj-queue";

/** "On A", "On B", "On A and B" (an i18n key), or null: where a song is loaded. */
function onDeckKey(id, A, B) {
  const where = deckOf(id, A, B);
  return where ? `dj.on.${where}` : null;
}

// A cover's tint from its title, for songs with no picture.
function coverTint(text) {
  let h = 0;
  for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 16%, 15%)`;
}

function cover(tr, size) {
  const c = el("span", "dj-cover");
  c.style.setProperty("--cover-size", `${size}px`);
  if (tr.thumb) {
    const img = el("img");
    img.src = tr.thumb;
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    c.append(img);
  } else {
    c.style.setProperty("--cover", coverTint(tr.title));
    c.append(icon("vinyl", 16, 1));
  }
  return c;
}

/** What Auto-mix says it does at a join: "blend over 16 bars" (a Free length to a tenth of a bar). */
export function howText(join) {
  return t(`dj.auto.how.${join.style}`, { bars: Math.round(join.bars * 10) / 10 });
}

/**
 * `deck(letter)` gives what a deck plays ({track, bpm, key, pos, pct,
 * playing, rate}) or null; `load(letter, id)` puts a song on a deck;
 * `lastDeck()` the deck Enter loads on; `autoState()` Auto-mix's join in
 * progress; `nextJoin()` when and how the next join goes ({until (seconds),
 * style, bars} as the plan plays it, or null); `onAuto(on)` the switch
 * moved.
 */
export function createQueue({ deck, load, lastDeck, autoState, nextJoin, onAuto }) {
  const root = el("section", "dj-qbox");
  tx(root, "karaoke.tabQueue", "aria-label");
  let auto = false;
  let shownSig = "";
  let focusId = null;

  // ── Header: the title, Auto-mix, what is next, what is left ──
  const head = el("div", "dj-qbox-head");
  const titles = el("div", "dj-qbox-titles");
  const count = el("span", "dj-qbox-count");
  titles.append(tx(el("h3", "dj-qbox-title"), "karaoke.tabQueue"), count);
  const sw = makeSwitch("dj-auto-switch", "dj.auto.title", auto, (on) => { auto = on; onAuto?.(on); paint(); });
  tx(sw.b, "dj.auto.switchAria", "aria-label");
  const next = el("p", "dj-qbox-next");
  next.setAttribute("aria-live", "off");
  const left = el("span", "dj-qbox-left");
  const leftWrap = el("span", "dj-qbox-leftwrap");
  leftWrap.append(tx(el("span"), "dj.auto.left"), left);
  head.append(titles, sw.b, next, leftWrap);

  // ── The rows ──
  const table = el("table", "dj-songs-table dj-qbox-table");
  const thead = el("thead");
  const hr = el("tr");
  for (const [key, cls] of [["dj.lib.col.cover", "is-cover"], ["dj.lib.col.song", "is-song"], ["dj.lib.col.artist", "is-artist"], ["dj.lib.col.bpm", "is-bpm"], ["dj.lib.col.goes", "is-goes"], ["dj.lib.col.length", "is-len"], ["dj.lib.col.load", "is-load"]]) {
    const th = el("th", cls);
    th.scope = "col";
    const span = tx(el("span"), key);
    if (cls === "is-cover") span.className = "dj-sr";
    th.append(span);
    hr.append(th);
  }
  thead.append(hr);
  const tbody = el("tbody");
  table.append(thead, tbody);
  const empty = tx(el("p", "dj-qbox-empty"), "dj.queue.empty");
  const scroll = el("div", "dj-qbox-scroll");
  scroll.append(table, empty);
  root.append(head, scroll);

  const decksNow = () => ({ A: deck("A"), B: deck("B") });
  /** The songs shown: the set's songs the decks can play, in order. */
  const shown = () => dj.set;

  // ── Changing it ──
  // Through the store, which keeps the set on the server (djSet.js).

  /** Put `id` into gap `gap` among the rows shown (the end when omitted); moves it if it is there. */
  function add(id, gap) {
    if (id) addTrack(id, gap);
  }

  function remove(id) {
    const i = dj.set.findIndex((tr) => tr.id === id);
    if (i >= 0) removeTrack(i);
  }

  // ── Drag and drop ──

  const rowEls = () => [...tbody.querySelectorAll("tr[data-id]")];
  const accepts = (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    return types.includes(QUEUE_DRAG_TYPE) || types.includes(TRACK_DRAG_TYPE);
  };
  function clearMarks() {
    for (const r of rowEls()) r.classList.remove("is-before");
    root.classList.remove("is-drop", "is-drop-end");
  }
  // The gap under the pointer among all the rows (a row dragged inside the
  // Queue too: djStore.addTrack counts its own place out), never before or
  // between the songs a run holds in place.
  const indexAt = (e) => {
    const among = rowEls();
    return { among, index: Math.max(lockedIndex() + 1, dropIndex(among.map((r) => {
      const b = r.getBoundingClientRect();
      return { top: b.top, height: b.height };
    }), e.clientY)) };
  };
  root.addEventListener("dragover", (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = [...e.dataTransfer.types].includes(QUEUE_DRAG_TYPE) ? "move" : "copy";
    const { among, index } = indexAt(e);
    clearMarks();
    root.classList.add("is-drop");
    if (index < among.length) among[index].classList.add("is-before");
    else root.classList.add("is-drop-end");
  });
  root.addEventListener("dragleave", (e) => {
    if (!root.contains(e.relatedTarget)) clearMarks();
  });
  root.addEventListener("drop", (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    const id = e.dataTransfer.getData(QUEUE_DRAG_TYPE) || e.dataTransfer.getData(TRACK_DRAG_TYPE);
    const { index } = indexAt(e);
    clearMarks();
    if (id) add(id, index);
  });
  document.addEventListener("dragend", clearMarks);

  // ── Rows ──

  function row(tr, position, total) {
    const now = decksNow();
    const r = el("tr");
    r.dataset.id = tr.id;
    r.classList.toggle("is-now", dj.now?.id === tr.id);
    // Held in place by the run (the song playing, or one before it).
    const held = position <= lockedIndex();
    r.classList.toggle("is-locked", held);
    r.draggable = !held;
    r.tabIndex = 0;
    const aria = t("dj.queue.rowAria", { title: tr.title, n: position + 1 });
    r.setAttribute("aria-label", held ? `${aria} ${t("dj.set.locked")}` : aria);
    if (held) r.title = t("dj.set.locked");
    const coverCell = el("td", "is-cover");
    coverCell.append(cover(tr, 30));
    const songCell = el("td", "is-song");
    const titleEl = el("span", "dj-songs-title", tr.title);
    if (held) titleEl.prepend(icon("lock", 12));
    songCell.append(titleEl, el("span", "dj-songs-artist-sub", tr.artist || ""));
    const goesCell = el("td", "is-goes");
    const on = onDeckKey(tr.id, now.A, now.B);
    const goes = on ? null : goesWith(tr, now.A, now.B);
    const tag = el("span", `dj-goes is-${on ? "on" : goes.level}`);
    tag.append(el("span", "dj-dot"), el("span", "", on ? t(on) : t(`dj.goes.${goes.kind}`)));
    goesCell.append(tag);
    const loadCell = el("td", "is-load");
    const loads = el("span", "dj-load");
    for (const L of ["A", "B"]) {
      const b = button(`dj-load-btn dj-side-${L.toLowerCase()}`, () => load(L, tr.id));
      b.textContent = L;
      b.dataset.deck = L;
      b.setAttribute("aria-label", t("dj.lib.loadTo", { title: tr.title, letter: L }));
      b.title = t("dj.lib.loadTo", { title: tr.title, letter: L });
      loads.append(b);
    }
    const x = button("dj-load-btn dj-qbox-remove", () => {
      focusId = neighbour(tr.id);
      remove(tr.id);
    });
    x.append(icon("x", 13, 1.6));
    x.setAttribute("aria-label", t("karaoke.queueRemove", { title: tr.title }));
    x.title = t("karaoke.queueRemove", { title: tr.title });
    x.disabled = held;
    loads.append(x);
    loadCell.append(loads);
    r.append(
      coverCell,
      songCell,
      el("td", "is-artist", tr.artist || ""),
      el("td", "is-bpm", tr.bpm ? String(Math.round(tr.bpm)) : "-"),
      goesCell,
      el("td", "is-len", fmtClock(tr.duration)),
      loadCell,
    );
    r.addEventListener("keydown", (e) => {
      if (e.target !== r) return;
      if (e.key === "Enter") {
        e.preventDefault();
        load(lastDeck(), tr.id);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        if (held) return;
        focusId = neighbour(tr.id);
        remove(tr.id);
      } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const to = Math.max(0, Math.min(total - 1, position + (e.key === "ArrowUp" ? -1 : 1)));
        if (to !== position) {
          focusId = tr.id;
          if (!moveTrack(position, to)) focusId = null;
        }
      }
    });
    r.addEventListener("dragstart", (e) => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(QUEUE_DRAG_TYPE, tr.id);
      r.classList.add("is-dragging");
    });
    r.addEventListener("dragend", () => {
      r.classList.remove("is-dragging");
      clearMarks();
    });
    return r;
  }

  // The row the focus goes to when one leaves: the next, else the one before.
  function neighbour(id) {
    const ids = setIds();
    const i = ids.indexOf(id);
    return ids[i + 1] ?? ids[i - 1] ?? null;
  }

  function paintRows() {
    const list = shown();
    const now = decksNow();
    const sig = [now.A?.track.id, now.A?.bpm?.toFixed(1), now.B?.track.id, now.B?.bpm?.toFixed(1), dj.now?.id, lockedIndex(), list.map((tr) => tr.id).join(",")].join("|");
    if (sig === shownSig) return;
    shownSig = sig;
    // The rows are made again (a deck's tempo moving changes them too): a
    // row that had the focus has it again, so the keys go on working there.
    const held = document.activeElement;
    if (!focusId && held instanceof HTMLElement && held.matches("tr[data-id]") && tbody.contains(held)) focusId = held.dataset.id;
    tbody.replaceChildren(...list.map((tr, i) => row(tr, i, list.length)));
    empty.hidden = list.length > 0;
    table.hidden = !list.length;
    count.textContent = list.length ? String(list.length) : "";
    // What is left: the songs after the one heard (all of them when none of the set is).
    const from = dj.now ? dj.now.index + 1 : 0;
    left.textContent = fmtClock(list.slice(from).reduce((s, tr) => s + (tr.duration || 0), 0));
    if (focusId) {
      tbody.querySelector(`tr[data-id="${CSS.escape(focusId)}"]`)?.focus();
      focusId = null;
    }
  }

  // ── Auto-mix ──

  /**
   * The song Auto-mix brings in next after the song on deck `outId` (the
   * playing deck's when omitted): the one after it in the set, or, when it
   * is not in the set, the set's first song on no deck.
   */
  function nextSong(outId) {
    const now = decksNow();
    const out = outId === undefined ? outgoing()?.track.id : outId;
    const id = nextInSet(setIds(), out ?? null, [now.A?.track.id, now.B?.track.id].filter(Boolean));
    return id ? dj.set.find((tr) => tr.id === id) || null : null;
  }

  /** Every frame while a deck plays: the next blend's countdown, written only when it changes. */
  function tick() {
    const a = autoState?.();
    let text;
    const plan = nextJoin?.();
    if (a?.phase === "blend") text = t("dj.queue.blending", { title: a.track.title });
    else if (a?.phase === "loading") text = t("dj.queue.loading", { title: a.track.title });
    else {
      const out = outgoing();
      // A song waiting on the other deck (the set's, or one put there by
      // hand) is the one Auto-mix brings in, and `plan` is the join into it.
      const waiting = a?.track && (a.phase === "ready" || a.phase === "armed");
      const song = waiting ? a.track : nextSong();
      if (!song) {
        const ids = setIds();
        text = t(!ids.length ? "dj.queue.nothing" : out && ids.includes(out.track.id) ? "dj.queue.end" : "dj.queue.noneLeft");
      } else {
        // As the plan plays it (a join out of the faders' reach is a cut,
        // and one held to a short song has fewer bars); the set's own join
        // before Auto-mix has planned it.
        // The set's own join is read from its plan, so a Free length says
        // how long it plays.
        const ids = setIds();
        const k = ids.indexOf(song.id) - 1;
        const pj = k >= 0 && ids[k] === out?.track.id ? layout().joins[k] : null;
        const join = auto && plan ? { style: plan.style, bars: plan.bars } : pj ? { style: pj.playStyle, bars: pj.beats / BEATS_PER_BAR } : joinFor(ids, dj.joins, out?.track.id, song.id);
        const how = howText(join);
        if (!auto) text = t("dj.queue.nextOff", { title: song.title, how });
        else text = t("dj.queue.next", { title: song.title, how, time: fmtClock(Math.max(0, plan?.until ?? 0)) });
      }
    }
    if (next.textContent !== text) next.textContent = text;
  }

  const outgoing = () => {
    const now = decksNow();
    return outgoingDeck([now.A, now.B]);
  };

  function paint() {
    sw.set(auto);
    root.classList.toggle("is-auto", auto);
    paintRows();
    tick();
  }

  // The set changed (here, in the Playlist or the Timeline, or another
  // tab), a song became readable, or the song heard moved on.
  onChange((what) => {
    if (what === "set" || what === "library") {
      shownSig = "";
      paint();
    } else if (what === "now" || what === "run") paintRows();
  });

  paint();
  return {
    el: root,
    paint,
    tick,
    add,
    autoOn: () => auto,
    /** Auto-mix on or off, as its switch does (the Timeline's Play and Stop, a hand taking over). */
    setAuto(on) {
      if (auto === Boolean(on)) return;
      auto = Boolean(on);
      onAuto?.(auto);
      paint();
    },
    next: nextSong,
    /** Read the set again (another tab may have changed it). */
    refresh: refreshSet,
    /** A song became readable (djLibrary.js read it): show it. */
    invalidate() {
      shownSig = "";
      paint();
    },
    relabel() {
      shownSig = "";
      paint();
    },
  };
}
