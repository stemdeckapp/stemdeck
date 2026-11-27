// DJ Mode (preview mockup), Decks: the row under the decks. The library's
// crates, its songs rated against what the decks play now ("Goes with"),
// Load to A and B, and Auto-mix with the songs it would blend in next.
//
// MOCKUP: Auto-mix shows its queue and counts down to the next fade, but
// does not take over the decks. Its queue, "Recently played", "Unsorted"
// and some favourites are invented (djData.js marks them FAKE).

import { t } from "../i18n.js";
import { el, button, tx, icon, makeSwitch } from "./djUi.js";
import { dj } from "./djStore.js";
import { CRATES, crateSongs, defaultQueue, AUTO_HOW, AUTO_FADE_BARS } from "./djData.js";
import { goesWith, GOES_RANK, fadeCountdown, fmtClock } from "./djModel.js";

const CRATE_ICON = { all: "music", favorites: "heart", unsorted: "folder", set: "setlist", recent: "history" };

// A cover's tint from its title, for songs with no picture: the reference's
// dark tints, one per song.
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
    c.append(icon("vinyl", size > 30 ? 17 : 16, 1));
  }
  return c;
}

/**
 * `deck(letter)` gives {track, bpm, key, pos, pct, playing} of a loaded deck
 * or null; `load(letter, track)` puts a song on a deck.
 */
export function createCrate({ deck, load }) {
  const root = el("div", "dj-crate");
  const state = { crate: "all", query: "", fits: true, auto: true, queue: null };
  let shownSig = "";

  // ── Crates ──
  const nav = el("nav", "dj-crates");
  tx(nav, "dj.lib.navAria", "aria-label");
  nav.append(tx(el("span", "dj-cap dj-crates-head"), "dj.lib.title"));
  const crateBtns = {};
  for (const c of CRATES) {
    const b = button("dj-crate-btn", () => {
      state.crate = c;
      paintCrates();
      paint();
    });
    const label = el("span");
    if (c === "set") tx(label, "dj.setName");
    else tx(label, `dj.lib.crate.${c}`);
    b.append(icon(CRATE_ICON[c], 16, 1.5), label);
    nav.append(b);
    crateBtns[c] = b;
  }

  // ── Songs ──
  const songs = el("section", "dj-songs");
  tx(songs, "dj.lib.songsAria", "aria-label");
  const bar = el("div", "dj-songs-bar");
  const search = el("label", "dj-search");
  const input = el("input", "dj-search-input");
  input.type = "search";
  tx(input, "dj.lib.search", "placeholder");
  tx(input, "dj.lib.search", "aria-label");
  input.addEventListener("input", () => { state.query = input.value; paint(); });
  search.append(icon("search", 16, 1.5), input);
  const show = el("div", "dj-seg-group");
  show.setAttribute("role", "group");
  tx(show, "dj.lib.showAria", "aria-label");
  const fitsBtn = button("dj-seg-btn", () => { state.fits = true; paint(); });
  tx(fitsBtn, "dj.lib.fits");
  const allBtn = button("dj-seg-btn", () => { state.fits = false; paint(); });
  tx(allBtn, "dj.lib.all");
  show.append(fitsBtn, allBtn);
  bar.append(search, show);

  const table = el("table", "dj-songs-table");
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
  const empty = tx(el("p", "dj-songs-empty"), "dj.lib.empty");
  const scroll = el("div", "dj-songs-scroll");
  scroll.append(table, empty);
  songs.append(bar, scroll);

  // ── Auto-mix ──
  const auto = el("aside", "dj-auto");
  tx(auto, "dj.auto.title", "aria-label");
  const aHead = el("div", "dj-auto-head");
  const aTitles = el("div", "dj-auto-titles");
  const aSub = el("span", "dj-auto-sub");
  aTitles.append(tx(el("span", "dj-auto-title"), "dj.auto.title"), aSub);
  const sw = makeSwitch("dj-auto-switch", null, state.auto, (on) => { state.auto = on; paintAuto(); });
  tx(sw.b, "dj.auto.switchAria", "aria-label");
  aHead.append(aTitles, sw.b);
  const queue = el("ol", "dj-queue");
  tx(queue, "dj.auto.queueAria", "aria-label");
  const aFoot = el("div", "dj-auto-foot");
  const aLeft = el("span", "dj-auto-left");
  aFoot.append(tx(el("span"), "dj.auto.left"), aLeft);
  auto.append(aHead, queue, aFoot);

  root.append(nav, songs, auto);

  function paintCrates() {
    for (const c of CRATES) crateBtns[c].setAttribute("aria-current", String(state.crate === c));
  }

  const decksNow = () => ({ A: deck("A"), B: deck("B") });

  function rows() {
    const now = decksNow();
    const onDeck = new Map();
    if (now.A) onDeck.set(now.A.track, "A");
    if (now.B && !onDeck.has(now.B.track)) onDeck.set(now.B.track, "B");
    const q = state.query.trim().toLowerCase();
    let list = crateSongs(state.crate, dj.library, dj.set)
      .filter((tr) => !q || tr.title.toLowerCase().includes(q) || (tr.artist || "").toLowerCase().includes(q))
      .map((tr) => ({ tr, goes: goesWith(tr, now.A, now.B), on: onDeck.get(tr) || null }));
    if (state.fits) {
      // Fits now: what could come next, best first; the songs already on a
      // deck are not candidates.
      list = list.filter((r) => !r.on);
      list = list.map((r, i) => ({ ...r, i })).sort((x, y) => GOES_RANK[x.goes.kind] - GOES_RANK[y.goes.kind] || x.i - y.i);
    }
    return list;
  }

  function paintRows() {
    const list = rows();
    const now = decksNow();
    const sig = [state.crate, state.query, state.fits, now.A?.track.id, now.A?.bpm?.toFixed(1), now.B?.track.id, now.B?.bpm?.toFixed(1), dj.set.length]
      .join("|") + list.map((r) => r.tr.id).join(",");
    if (sig === shownSig) return;
    shownSig = sig;
    tbody.replaceChildren();
    for (const { tr, goes, on } of list) {
      const r = el("tr");
      if (!tr.real) r.title = t("dj.fakeTagTitle");
      const goesCell = el("td", "is-goes");
      const tag = el("span", `dj-goes is-${on ? "on" : goes.level}`);
      tag.append(el("span", "dj-dot"), el("span", "", on ? t(`dj.goes.on${on}`) : t(`dj.goes.${goes.kind}`)));
      goesCell.append(tag);
      const coverCell = el("td", "is-cover");
      coverCell.append(cover(tr, 30));
      const songCell = el("td", "is-song");
      songCell.append(el("span", "dj-songs-title", tr.title), el("span", "dj-songs-artist-sub", tr.artist || ""));
      const loadCell = el("td", "is-load");
      const loads = el("span", "dj-load");
      for (const L of ["A", "B"]) {
        const b = button(`dj-load-btn dj-side-${L.toLowerCase()}`, () => load(L, tr));
        b.textContent = L;
        b.setAttribute("aria-label", t("dj.lib.loadTo", { title: tr.title, letter: L }));
        b.title = t("dj.lib.loadTo", { title: tr.title, letter: L });
        loads.append(b);
      }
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
      tbody.append(r);
    }
    empty.hidden = list.length > 0;
    table.hidden = list.length === 0;
    fitsBtn.setAttribute("aria-pressed", String(state.fits));
    allBtn.setAttribute("aria-pressed", String(!state.fits));
  }

  // ── Auto-mix ──

  // The deck playing out: the one that ends first (a playing one first).
  function outgoing() {
    const now = Object.values(decksNow()).filter(Boolean);
    const left = (d) => (d.track.duration - d.pos) / (1 + d.pct / 100);
    now.sort((x, y) => Number(y.playing) - Number(x.playing) || left(x) - left(y));
    return now[0] || null;
  }

  let shownQueueSig = "";
  function paintAuto() {
    if (!state.queue) {
      const now = decksNow();
      state.queue = defaultQueue(dj.library, [now.A?.track, now.B?.track]);
    }
    sw.set(state.auto);
    auto.classList.toggle("is-off", !state.auto);
    aSub.textContent = t(state.auto ? "dj.auto.sub" : "dj.auto.subOff");
    const sig = state.queue.map((tr) => tr.id).join(",");
    if (sig !== shownQueueSig) {
      shownQueueSig = sig;
      queue.replaceChildren();
      state.queue.forEach((tr, i) => {
        const li = el("li", "dj-queue-row");
        if (!tr.real) li.title = t("dj.fakeTagTitle");
        const names = el("span", "dj-queue-names");
        const how = el("span", "dj-queue-how");
        names.append(el("span", "dj-queue-title", tr.title), how);
        li.append(el("span", "dj-queue-num", String(i + 1)), cover(tr, 32), names, el("span", "dj-queue-len", fmtClock(tr.duration)));
        queue.append(li);
      });
      aLeft.textContent = fmtClock(state.queue.reduce((s, tr) => s + (tr.duration || 0), 0));
    }
    tick();
  }

  /** Every frame while a deck plays: the countdown to the next fade. */
  function tick() {
    if (!state.queue) return;
    const out = outgoing();
    const wait = out ? fadeCountdown({ duration: out.track.duration, pos: out.pos, bpm: out.track.bpm, pct: out.pct }, AUTO_FADE_BARS) : 0;
    [...queue.children].forEach((li, i) => {
      const how = t(`dj.auto.how.${AUTO_HOW[i % AUTO_HOW.length]}`);
      const text = i === 0
        ? (state.auto ? t("dj.auto.next", { how, time: fmtClock(wait) }) : t("dj.auto.nextOff", { how }))
        : t("dj.auto.then", { how });
      const node = li.querySelector(".dj-queue-how");
      if (node.textContent !== text) node.textContent = text;
    });
  }

  function paint() {
    paintRows();
    paintAuto();
  }

  paintCrates();
  return {
    el: root,
    paint,
    tick,
    /** The language changed: rebuild the rows and the queue. */
    relabel() {
      shownSig = "";
      shownQueueSig = "";
      paint();
    },
  };
}
