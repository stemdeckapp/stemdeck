// DJ Mode, Decks: the row under the decks. The library's lists, its songs
// rated against what the decks play now ("Goes with"), Load to A and B, and
// Auto-mix with the songs it blends in next.
//
// The lists: All songs, Favorites (the library's own favourites), Unsorted
// (in no list and not a favourite), the person's own lists and Recently
// played, kept on the server (app/api/dj.py, djApi.js). Every song's "+"
// button puts it in a list or takes it out, and marks it a favourite.
//
// Auto-mix plays from the list on screen: the songs not on a deck and not
// played in this visit, best fit first. djDecks.js runs the blend.

import { t } from "../i18n.js";
import { el, button, tx, icon, makeSwitch } from "./djUi.js";
import { dj } from "./djStore.js";
import { goesWith, GOES_RANK, fadeCountdown, fmtClock } from "./djModel.js";
import { fetchCrates, createCrate as apiCreate, renameCrate, deleteCrate, addToCrate, removeFromCrate, setFavorite } from "./djApi.js";

const FIXED = ["all", "favorites", "unsorted"];
const CRATE_ICON = { all: "music", favorites: "heart", unsorted: "folder", list: "setlist", recent: "history" };
// The fade Auto-mix plans, in bars (djDecks.js AUTO_FADE_BARS).
const FADE_BARS = 16;
const QUEUE_SHOWN = 3;
const NAME_MAX = 60;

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
 * `deck(letter)` gives {track, bpm, key, pos, pct, playing, rate} of a loaded
 * deck or null; `load(letter, track)` puts a song on a deck; `played()` the
 * ids played in this visit; `autoState()` Auto-mix's blend in progress.
 */
export function createCrate({ deck, load, played, autoState, onAuto }) {
  const root = el("div", "dj-crate");
  const state = { crate: "all", query: "", fits: true, auto: false, lists: [], editing: null, confirmDelete: null, menu: null };
  let shownSig = "";

  const real = () => dj.library.filter((tr) => tr.real);
  const byId = (id) => dj.library.find((tr) => tr.id === id && tr.real) || null;
  const userLists = () => state.lists.filter((c) => c.kind === "list");
  const recent = () => state.lists.find((c) => c.kind === "recent") || { id: "recent", songs: [] };

  // ── Crates ──
  const nav = el("nav", "dj-crates");
  tx(nav, "dj.lib.navAria", "aria-label");
  const crateList = el("div", "dj-crate-list");
  const newBtn = button("dj-crate-btn dj-crate-new", () => { state.editing = { id: null, name: "" }; paintCrates(); });
  newBtn.append(icon("plus", 16, 1.5), tx(el("span"), "dj.lib.newList"));
  tx(newBtn, "dj.lib.newListTitle", "title");
  nav.append(tx(el("span", "dj-cap dj-crates-head"), "dj.lib.title"), crateList, newBtn);

  function crateButton(id, labelNode, iconName) {
    const b = button("dj-crate-btn", () => {
      state.crate = id;
      paintCrates();
      paint();
    });
    b.dataset.crate = id;
    b.append(icon(iconName, 16, 1.5), labelNode);
    b.setAttribute("aria-current", String(state.crate === id));
    return b;
  }

  function nameInput(initial, done) {
    const input = el("input", "dj-crate-input");
    input.type = "text";
    input.maxLength = NAME_MAX;
    input.value = initial;
    tx(input, "dj.lib.listName", "aria-label");
    tx(input, "dj.lib.listName", "placeholder");
    let finished = false;
    const finish = (save) => {
      if (finished) return;
      finished = true;
      done(save ? input.value.trim() : null);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
    queueMicrotask(() => input.focus());
    return input;
  }

  function paintCrates() {
    const rows = FIXED.map((c) => crateButton(c, tx(el("span"), `dj.lib.crate.${c}`), CRATE_ICON[c]));
    for (const list of userLists()) {
      if (state.editing?.id === list.id) {
        rows.push(nameInput(list.name, async (name) => {
          state.editing = null;
          if (name && name !== list.name) {
            const r = await renameCrate(list.id, name);
            if (!r.error) list.name = r.name;
          }
          paintCrates();
        }));
        continue;
      }
      const wrap = el("div", "dj-crate-row");
      const label = el("span", "", list.name);
      const b = crateButton(list.id, label, CRATE_ICON.list);
      const more = button("dj-icon-btn dj-crate-more", () => toggleListMenu(list, more));
      more.append(icon("more", 14, 1.5));
      more.setAttribute("aria-label", t("dj.lib.listMenu", { name: list.name }));
      more.setAttribute("aria-haspopup", "menu");
      wrap.append(b, more);
      rows.push(wrap);
    }
    if (state.editing && !state.editing.id) {
      rows.push(nameInput("", async (name) => {
        state.editing = null;
        if (name) {
          const r = await apiCreate(name);
          if (!r.error) {
            state.lists.push(r);
            state.crate = r.id;
          }
        }
        paintCrates();
        paint();
      }));
    }
    rows.push(crateButton("recent", tx(el("span"), "dj.lib.crate.recent"), CRATE_ICON.recent));
    crateList.replaceChildren(...rows);
  }

  // A list's menu: Rename, Delete (asks once more; the songs stay in the library).
  function toggleListMenu(list, anchor) {
    closeMenu();
    const menu = el("div", "dj-menu dj-crate-menu");
    menu.setAttribute("role", "menu");
    const rename = button("dj-menu-item", () => { closeMenu(); state.editing = { id: list.id }; paintCrates(); });
    rename.setAttribute("role", "menuitem");
    rename.append(tx(el("span"), "dj.lib.rename"));
    const del = button("dj-menu-item", async () => {
      if (state.confirmDelete !== list.id) {
        state.confirmDelete = list.id;
        delText.textContent = t("dj.lib.deleteConfirm", { name: list.name });
        return;
      }
      state.confirmDelete = null;
      closeMenu();
      if (await deleteCrate(list.id)) {
        state.lists = state.lists.filter((c) => c.id !== list.id);
        if (state.crate === list.id) state.crate = "all";
      }
      paintCrates();
      paint();
    });
    del.setAttribute("role", "menuitem");
    const delText = tx(el("span"), "dj.lib.delete");
    del.append(delText);
    menu.append(rename, del);
    openMenu(menu, anchor);
  }

  function openMenu(menu, anchor) {
    state.menu = { menu, anchor };
    anchor.setAttribute("aria-expanded", "true");
    anchor.after(menu);
    menu.querySelector("[role^=menuitem]")?.focus();
    menu.addEventListener("keydown", (e) => {
      const items = [...menu.querySelectorAll("[role^=menuitem]")];
      const i = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown") items[(i + 1) % items.length].focus();
      else if (e.key === "ArrowUp") items[(i - 1 + items.length) % items.length].focus();
      else if (e.key === "Escape") { closeMenu(); anchor.focus(); }
      else if (e.key === "Tab") { closeMenu(); return; }
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
  }

  function closeMenu() {
    if (!state.menu) return;
    state.menu.anchor.setAttribute("aria-expanded", "false");
    state.menu.menu.remove();
    state.menu = null;
    state.confirmDelete = null;
  }

  document.addEventListener("pointerdown", (e) => {
    if (!state.menu) return;
    if (e.target instanceof Node && (state.menu.menu.contains(e.target) || state.menu.anchor.contains(e.target))) return;
    closeMenu();
  }, true);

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
  const fitsBtn = button("dj-seg-btn dj-show-fits", () => { state.fits = true; paint(); });
  tx(fitsBtn, "dj.lib.fits");
  const allBtn = button("dj-seg-btn dj-show-all", () => { state.fits = false; paint(); });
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
  const empty = el("p", "dj-songs-empty");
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
  const sw = makeSwitch("dj-auto-switch", null, state.auto, (on) => { state.auto = on; onAuto?.(on); paintAuto(); });
  tx(sw.b, "dj.auto.switchAria", "aria-label");
  aHead.append(aTitles, sw.b);
  const queue = el("ol", "dj-queue");
  tx(queue, "dj.auto.queueAria", "aria-label");
  const aEmpty = tx(el("p", "dj-auto-empty"), "dj.auto.empty");
  const aFoot = el("div", "dj-auto-foot");
  const aLeft = el("span", "dj-auto-left");
  aFoot.append(tx(el("span"), "dj.auto.left"), aLeft);
  auto.append(aHead, queue, aEmpty, aFoot);

  root.append(nav, songs, auto);

  const decksNow = () => ({ A: deck("A"), B: deck("B") });

  /** The songs of the list on screen, in its own order. */
  function crateSongs() {
    const c = state.crate;
    const all = real();
    if (c === "all") return all;
    if (c === "favorites") return all.filter((tr) => tr.favorite);
    if (c === "unsorted") {
      const listed = new Set(userLists().flatMap((l) => l.songs));
      return all.filter((tr) => !tr.favorite && !listed.has(tr.id));
    }
    const list = c === "recent" ? recent() : state.lists.find((l) => l.id === c);
    return (list?.songs || []).map(byId).filter(Boolean);
  }

  function rows() {
    const now = decksNow();
    const onDeck = new Map();
    if (now.A) onDeck.set(now.A.track, "A");
    if (now.B && !onDeck.has(now.B.track)) onDeck.set(now.B.track, "B");
    const q = state.query.trim().toLowerCase();
    let list = crateSongs()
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

  function listMenu(tr, anchor) {
    closeMenu();
    const menu = el("div", "dj-menu dj-song-menu");
    menu.setAttribute("role", "menu");
    const item = (labelText, on, act) => {
      const b = button("dj-menu-item", async () => { await act(); closeMenu(); shownSig = ""; paint(); });
      b.setAttribute("role", "menuitemcheckbox");
      b.setAttribute("aria-checked", String(on));
      b.append(el("span", "dj-menu-check", on ? "✓" : ""), el("span", "", labelText));
      return b;
    };
    menu.append(item(t("dj.lib.crate.favorites"), tr.favorite, async () => {
      const next = !tr.favorite;
      if (await setFavorite(tr.id, next)) tr.favorite = next;
    }));
    for (const list of userLists()) {
      const inList = list.songs.includes(tr.id);
      menu.append(item(list.name, inList, async () => {
        const ok = inList ? await removeFromCrate(list.id, tr.id) : await addToCrate(list.id, tr.id);
        if (ok) list.songs = inList ? list.songs.filter((id) => id !== tr.id) : [...list.songs, tr.id];
      }));
    }
    if (!userLists().length) menu.append(el("p", "dj-menu-note", t("dj.lib.noLists")));
    openMenu(menu, anchor);
  }

  function paintRows() {
    const list = rows();
    const now = decksNow();
    const sig = [state.crate, state.query, state.fits, now.A?.track.id, now.A?.bpm?.toFixed(1), now.B?.track.id, now.B?.bpm?.toFixed(1),
      JSON.stringify(state.lists.map((l) => [l.id, l.name, l.songs.length])), real().filter((tr) => tr.favorite).length]
      .join("|") + list.map((r) => r.tr.id).join(",");
    if (sig === shownSig) return;
    shownSig = sig;
    tbody.replaceChildren();
    for (const { tr, goes, on } of list) {
      const r = el("tr");
      r.dataset.id = tr.id;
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
        b.dataset.deck = L;
        b.setAttribute("aria-label", t("dj.lib.loadTo", { title: tr.title, letter: L }));
        b.title = t("dj.lib.loadTo", { title: tr.title, letter: L });
        loads.append(b);
      }
      const add = button("dj-load-btn dj-add-btn", () => listMenu(tr, add));
      add.append(icon("plus", 13, 1.6));
      add.setAttribute("aria-label", t("dj.lib.addMenu", { title: tr.title }));
      add.title = t("dj.lib.addMenu", { title: tr.title });
      add.setAttribute("aria-haspopup", "menu");
      loads.append(add);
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
    empty.textContent = t(real().length ? "dj.lib.empty" : "dj.lib.noSongs");
    empty.hidden = list.length > 0;
    table.hidden = list.length === 0;
    fitsBtn.setAttribute("aria-pressed", String(state.fits));
    allBtn.setAttribute("aria-pressed", String(!state.fits));
  }

  // ── Auto-mix ──

  // The deck playing out: a playing one, else the one with less left.
  function outgoing() {
    const now = Object.values(decksNow()).filter(Boolean);
    const left = (d) => (d.track.duration - d.pos) / (d.rate || 1);
    now.sort((x, y) => Number(y.playing) - Number(x.playing) || left(x) - left(y));
    return now[0] || null;
  }

  /** What Auto-mix blends in next, best first: the list on screen, less the decks and what was played. */
  function autoQueue() {
    const now = decksNow();
    const out = outgoing();
    const skip = new Set([now.A?.track.id, now.B?.track.id, ...played()].filter(Boolean));
    const a = autoState?.();
    if (a?.track) skip.add(a.track.id);
    const ref = out ? { bpm: out.bpm, key: out.track.key } : null;
    return crateSongs()
      .filter((tr) => !skip.has(tr.id))
      .map((tr, i) => ({ tr, i, g: goesWith(tr, ref, null) }))
      .sort((x, y) => GOES_RANK[x.g.kind] - GOES_RANK[y.g.kind] || x.i - y.i)
      .map((x) => x.tr);
  }

  let shownQueueSig = "";
  function paintAuto() {
    sw.set(state.auto);
    auto.classList.toggle("is-off", !state.auto);
    aSub.textContent = t(state.auto ? "dj.auto.sub" : "dj.auto.subOff");
    const list = autoQueue();
    const a = autoState?.();
    const shown = [...(a?.track ? [a.track] : []), ...list].slice(0, QUEUE_SHOWN);
    const sig = shown.map((tr) => tr.id).join(",");
    if (sig !== shownQueueSig) {
      shownQueueSig = sig;
      queue.replaceChildren();
      shown.forEach((tr, i) => {
        const li = el("li", "dj-queue-row");
        const names = el("span", "dj-queue-names");
        const how = el("span", "dj-queue-how");
        names.append(el("span", "dj-queue-title", tr.title), how);
        li.append(el("span", "dj-queue-num", String(i + 1)), cover(tr, 32), names, el("span", "dj-queue-len", fmtClock(tr.duration)));
        queue.append(li);
      });
      aLeft.textContent = fmtClock(list.reduce((s, tr) => s + (tr.duration || 0), 0));
    }
    aEmpty.hidden = shown.length > 0;
    tick();
  }

  /** Every frame while a deck plays: the countdown to the next blend. */
  function tick() {
    const out = outgoing();
    const a = autoState?.();
    const how = t("dj.auto.how.blend", { bars: FADE_BARS });
    const wait = out ? fadeCountdown({ duration: out.track.duration, pos: out.pos, bpm: out.bpm / (out.rate || 1), pct: out.pct }, FADE_BARS) : 0;
    [...queue.children].forEach((li, i) => {
      let text;
      if (i === 0 && a?.phase === "blend") text = t("dj.auto.blending");
      else if (i === 0 && a?.phase === "loading") text = t("dj.auto.loading");
      else if (i === 0) text = state.auto ? t("dj.auto.next", { how, time: fmtClock(wait) }) : t("dj.auto.nextOff", { how });
      else text = t("dj.auto.then", { how });
      const node = li.querySelector(".dj-queue-how");
      if (node.textContent !== text) node.textContent = text;
    });
  }

  function paint() {
    paintRows();
    paintAuto();
  }

  async function refreshCrates() {
    const lists = await fetchCrates();
    if (!lists) return;
    state.lists = lists;
    if (!FIXED.includes(state.crate) && state.crate !== "recent" && !lists.some((l) => l.id === state.crate)) state.crate = "all";
    paintCrates();
    shownSig = "";
    paint();
  }

  paintCrates();
  refreshCrates();
  return {
    el: root,
    paint,
    tick,
    refreshCrates,
    autoOn: () => state.auto,
    autoQueue,
    /** The language changed: rebuild the rows, the lists and the queue. */
    relabel() {
      shownSig = "";
      shownQueueSig = "";
      paintCrates();
      paint();
    },
  };
}
