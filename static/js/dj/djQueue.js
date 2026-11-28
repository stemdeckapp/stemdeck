// DJ Mode, Decks: the Queue under the decks, the songs to play next, and
// Auto-mix, which plays it from the top.
//
// Songs come from the side library: a row dragged in (catalog.js
// TRACK_DRAG_TYPE, as Karaoke's queue takes one, karaokeQueue.js), or the
// Queue button on a row. Rows are put in order by dragging them, or with
// Alt and the up and down arrows; X, Delete or Backspace takes one out. A
// song is in the Queue once, as in Karaoke's: adding it again moves it
// (karaokeModel.queueInsert).
//
// Each row has its cover, title and artist, BPM, how it goes with what the
// decks play (djFit.goesWith; "On A", "On B" or "On A and B" for a song on a
// deck) and its length, and loads on deck A or B. The Queue is kept on the
// server (GET and PUT /api/dj/queue, app/api/dj.py), so it is there after a
// reload.
//
// Auto-mix: its switch, the song it blends in next and when, and what is
// left, are in the Queue's header. With it on, djDecks.js loads the Queue's
// first song that is on no deck onto the idle deck in good time and blends
// it in over AUTO_FADE_BARS bars; the song leaves the Queue once its blend
// starts.

import { t } from "../i18n.js";
import { el, button, tx, icon, makeSwitch } from "./djUi.js";
import { fadeCountdown, fmtClock } from "./djModel.js";
import { goesWith, outgoingDeck, deckOf } from "./djFit.js";
import { queueInsert, queueRemove, queueClean, dropIndex } from "../karaoke/karaokeModel.js";
import { TRACK_DRAG_TYPE } from "../catalog.js";
import { fetchQueue, saveQueue } from "./djApi.js";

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

/**
 * `deck(letter)` gives what a deck plays ({track, bpm, key, pos, pct,
 * playing, rate}) or null; `track(id)` the deck copy of a library song or
 * null (djLibrary.js); `load(letter, id)` puts a song on a deck;
 * `lastDeck()` the deck Enter loads on; `autoState()` Auto-mix's blend in
 * progress; `onAuto(on)` the switch moved; `fadeBars` the blend's length.
 */
export function createQueue({ deck, track, load, lastDeck, autoState, onAuto, fadeBars }) {
  const root = el("section", "dj-qbox");
  tx(root, "karaoke.tabQueue", "aria-label");
  let ids = [];
  let auto = false;
  let shownSig = "";
  let focusId = null;
  let draggingId = null;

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
  /** The songs shown: the Queue's ids the decks can play, in order. */
  const shown = () => ids.map((id) => track(id)).filter(Boolean);

  // ── Changing it ──
  //
  // The Queue shown is the server's, as last read or saved (`saved`, with
  // its revision), with the changes made here and not saved yet laid on
  // top (`pending`: each a function from a list to a list). A save sends
  // the list built on that revision; when another tab saved first the
  // server refuses it with the Queue as it is now, and the same changes
  // are laid on that and sent again. Saved whole with no revision, the
  // last tab to save undid the other's change.

  let saved = { songs: [], rev: null };
  let pending = [];
  let saving = false;
  const build = () => pending.reduce((list, op) => op(list), saved.songs);
  // Painted only when the list changed: a save answered with the list the
  // page already shows draws nothing again (the row in focus stays).
  function rebuild() {
    const next = build();
    if (next.length === ids.length && next.every((x, i) => x === ids[i])) return;
    ids = next;
    paint();
  }

  function change(op) {
    pending.push(op);
    rebuild();
    flush();
  }

  async function flush() {
    if (saving) return;
    saving = true;
    // A few rounds at most: each refusal means another tab saved meanwhile.
    for (let round = 0; pending.length && round < 5; round++) {
      const sent = pending.length;
      const r = await saveQueue(build(), saved.rev);
      if (r.ok) {
        // The server leaves out a song that cannot play any more (deleted or
        // put in the Trash, here or elsewhere): its list is the one kept.
        saved = { songs: r.songs, rev: r.rev };
        pending = pending.slice(sent);
      } else if (r.conflict) {
        saved = { songs: r.songs, rev: r.rev };
      } else break; // not saved: kept here, sent again with the next change
      rebuild();
    }
    saving = false;
  }

  // `id` right after `after` (first when null; last when `after` is gone),
  // taken out of wherever it was.
  const placeAfter = (list, id, after) => {
    const rest = list.filter((x) => x !== id);
    if (after === null) return [id, ...rest];
    const i = rest.indexOf(after);
    return i < 0 ? [...rest, id] : [...rest.slice(0, i + 1), id, ...rest.slice(i + 1)];
  };

  /** Put `id` in the Queue at `index` (the end when omitted); moves it if it is there. */
  function add(id, index) {
    if (!id) return;
    // Positions are among the rows shown: kept as "after that song", so the
    // change means the same laid on a list another tab changed.
    const placed = queueInsert(shown().map((tr) => tr.id), id, index);
    const at = placed.indexOf(id);
    const after = at > 0 ? placed[at - 1] : null;
    // Last: last of the list it lands on, whatever another tab put there.
    if (at === placed.length - 1) change((list) => [...list.filter((x) => x !== id), id]);
    else change((list) => placeAfter(list, id, after));
  }

  function remove(id) {
    if (!ids.includes(id)) return;
    change((list) => queueRemove(list, id));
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
  const indexAt = (e) => {
    const among = rowEls().filter((r) => r.dataset.id !== draggingId);
    return { among, index: dropIndex(among.map((r) => {
      const b = r.getBoundingClientRect();
      return { top: b.top, height: b.height };
    }), e.clientY) };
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
    draggingId = null;
    if (id) add(id, index);
  });
  document.addEventListener("dragend", clearMarks);

  // ── Rows ──

  function row(tr, position, total) {
    const now = decksNow();
    const r = el("tr");
    r.dataset.id = tr.id;
    r.draggable = true;
    r.tabIndex = 0;
    r.setAttribute("aria-label", t("dj.queue.rowAria", { title: tr.title, n: position + 1 }));
    const coverCell = el("td", "is-cover");
    coverCell.append(cover(tr, 30));
    const songCell = el("td", "is-song");
    songCell.append(el("span", "dj-songs-title", tr.title), el("span", "dj-songs-artist-sub", tr.artist || ""));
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
      focusId = ids[ids.indexOf(tr.id) + 1] ?? ids[ids.indexOf(tr.id) - 1] ?? null;
      remove(tr.id);
    });
    x.append(icon("x", 13, 1.6));
    x.setAttribute("aria-label", t("karaoke.queueRemove", { title: tr.title }));
    x.title = t("karaoke.queueRemove", { title: tr.title });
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
        focusId = ids[ids.indexOf(tr.id) + 1] ?? ids[ids.indexOf(tr.id) - 1] ?? null;
        remove(tr.id);
      } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const to = Math.max(0, Math.min(total - 1, position + (e.key === "ArrowUp" ? -1 : 1)));
        if (to !== position) {
          focusId = tr.id;
          add(tr.id, to);
        }
      }
    });
    r.addEventListener("dragstart", (e) => {
      draggingId = tr.id;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(QUEUE_DRAG_TYPE, tr.id);
      r.classList.add("is-dragging");
    });
    r.addEventListener("dragend", () => {
      draggingId = null;
      r.classList.remove("is-dragging");
      clearMarks();
    });
    return r;
  }

  function paintRows() {
    const list = shown();
    const now = decksNow();
    const sig = [now.A?.track.id, now.A?.bpm?.toFixed(1), now.B?.track.id, now.B?.bpm?.toFixed(1), list.map((tr) => tr.id).join(",")].join("|");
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
    left.textContent = fmtClock(list.reduce((s, tr) => s + (tr.duration || 0), 0));
    if (focusId) {
      tbody.querySelector(`tr[data-id="${CSS.escape(focusId)}"]`)?.focus();
      focusId = null;
    }
  }

  // ── Auto-mix ──

  /** The song Auto-mix blends in next: the Queue's first that is on no deck. */
  function nextSong() {
    const now = decksNow();
    return shown().find((tr) => tr.id !== now.A?.track.id && tr.id !== now.B?.track.id) || null;
  }

  /** Every frame while a deck plays: the next blend's countdown, written only when it changes. */
  function tick() {
    const a = autoState?.();
    const how = t("dj.auto.how.blend", { bars: fadeBars });
    let text;
    if (a?.phase === "blend") text = t("dj.queue.blending", { title: a.track.title });
    else if (a?.phase === "loading" || a?.phase === "ready") text = t("dj.queue.loading", { title: a.track.title });
    else {
      const song = nextSong();
      if (!song) text = t(ids.length ? "dj.queue.noneLeft" : "dj.queue.nothing");
      else if (!auto) text = t("dj.queue.nextOff", { title: song.title, how });
      else {
        const out = outgoing();
        const wait = out ? fadeCountdown({ duration: out.track.duration, pos: out.pos, bpm: out.bpm / (out.rate || 1), pct: out.pct }, fadeBars) : 0;
        text = t("dj.queue.next", { title: song.title, how, time: fmtClock(wait) });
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

  /** The Queue as the server has it now, with the changes not saved yet on top. */
  async function refresh() {
    const stored = await fetchQueue();
    // A read answered after a save that went past it is older than `saved`.
    if (!stored || (saved.rev !== null && stored.rev < saved.rev)) return;
    saved = { songs: queueClean(stored.songs), rev: stored.rev };
    rebuild();
  }

  refresh();
  paint();
  return {
    el: root,
    paint,
    tick,
    add,
    autoOn: () => auto,
    next: nextSong,
    /** Read the Queue again (another tab may have changed it). */
    refresh,
    /** Auto-mix started to blend `id` in: it leaves the Queue. */
    take(id) {
      if (ids.includes(id)) remove(id);
    },
    /** Take `id` out of the Queue (it went to the Trash), saved as any removal is. */
    remove,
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
