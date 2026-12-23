// The Extract row, drawn: All, then the chips stemRow.js groups the stems
// into. A view over `selectedStems` and the Vocals mode (state.js), never a
// second selection: a press is handed to main.js (initStemRow's handlers),
// which applies the rule and calls refreshStemChoiceVisuals (stemChoice.js),
// which paints the row through paintStemRow below.
//
// A plain chip is the classic chip: `.stem-choice[data-stem]`, painted
// aria-pressed true or false by stemChoice.js. A list chip looks the same and
// carries `data-group`; its list sits at the end of <body> (fixed, so the
// row's overflow: hidden cannot clip it, and above the "..." panel):
//
//   - a mouse or pen pointing at the chip opens its list at once; leaving
//     the chip and the list closes it 250 ms later, time to cross the gap;
//   - a press switches the whole group (Vocals: the vocals themselves);
//   - a touch held for LONG_PRESS_MS opens the list instead of switching;
//   - Enter or ArrowDown opens it and moves into it, Space still switches,
//     the arrows move inside it, Escape closes it, Tab leaves it;
//   - the badge says "3/5" while a group is part on, "L+B" while the vocals
//     come out as Lead + Backing. No caret: the badge is the only mark.
//
// Which chips exist follows the stems the models make (GET /api/config,
// constants.js ACTIVE_STEMS): read at load by main.js, and again whenever
// Settings changes the model choice or the device.

import { t, onLanguageChange } from "./i18n.js";
import { ACTIVE_STEMS, LOCKED_REASON, LOCKED_STEMS, syncStemNamesFromAPI } from "./constants.js";
import {
  STEM_ROW, badgeFor, decidesStemSet, groupState, groupsFor, listHead, modeChecked, rowStemIds,
} from "./stemRow.js";
import { STEM_MODELS_CHANGED_EVENT } from "./laneModelView.js";
import { SETTINGS_APPLIED_EVENT } from "./separationSettings.js";

// Pointing opens at once; leaving closes after this, so the pointer can
// cross the 4px gap between the chip and its list.
const CLOSE_DELAY_MS = 250;
// Touch has no hover: a press this long opens the list instead of switching.
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP_PX = 10;

const CHECK_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

const noop = () => {};
let handlers = {
  onStem: noop, onGroup: noop, onMember: noop, onMode: noop, onRebuilt: noop, onLayout: noop,
};

// What is drawn. `groups` is computed at load from the classic fallback, so
// the All rule and paint have an answer before the row is built.
const groupsNow = () => groupsFor(STEM_ROW, ACTIVE_STEMS, undefined, LOCKED_STEMS);
let groups = groupsNow();
let builtKey = "";
const ui = {
  row: null,
  allBtn: null,
  chips: [], // in row order, wherever each one is now (row or "..." panel)
  lists: new Map(), // group id -> { group, chip, label, list, head, items }
};

let openId = null;
let pinned = false; // opened by keyboard or a long press: stays open off hover
let closeTimer = 0;

// The locked parts and their reason are part of what is drawn.
const keyOf = (gs) =>
  gs
    .map((g) => `${g.kind}:${g.id}:${g.kind === "list" ? g.stems.join("+") : ""}`)
    .join(",") +
  `|${LOCKED_REASON}:${gs.flatMap((g) => (g.members || []).filter((m) => m.locked).map((m) => m.id)).join("+")}`;

// The one line under a list that holds greyed parts, and the longer text on
// each of them: the Settings sentences, so the wording is the same everywhere.
const LOCKED_NOTE_KEYS = {
  cannot_run: "settings.stemModels.deformerCannotRun",
  not_set_up: "settings.stemModels.deformerNotSetUp",
  no_fit: "extract.locked.noFit",
};
const LOCKED_TITLE_KEYS = { ...LOCKED_NOTE_KEYS, no_fit: "settings.stemModels.deformerNoFit" };

function el(tag, cls, attrs = {}) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

/** Every stem the row offers, in row order: what All and its rule count. */
export function stemRowIds() {
  return rowStemIds(groups);
}

/** All, then every chip, in the order the "..." fold keeps them in. */
export function stemRowOrder() {
  return ui.allBtn ? [ui.allBtn, ...ui.chips] : [...ui.chips];
}

// ─── Building ────────────────────────────────────────────────────────────────

function buildSingle(group) {
  const chip = el("button", "stem-choice", { type: "button", "data-stem": group.id, "aria-pressed": "false" });
  chip.style.setProperty("--color", group.color);
  const label = el("span", "stem-choice-label");
  label.dataset.labelKey = group.labelKey;
  chip.append(label);
  chip.addEventListener("click", () => handlers.onStem(group.id));
  return chip;
}

// One list row: dot, name (with a muted hint under it for a mode), tick.
function buildItem(spec, color, role, attrs) {
  const item = el("button", "stem-list-item", { type: "button", role, "aria-checked": "false", ...attrs });
  item.style.setProperty("--color", color);
  const name = el("span", "stem-list-name");
  const text = el("span", "stem-list-text");
  text.dataset.labelKey = spec.labelKey;
  name.append(text);
  if (spec.hintKey) {
    item.classList.add("has-hint");
    const hint = el("span", "stem-list-hint");
    hint.dataset.labelKey = spec.hintKey;
    name.append(hint);
  }
  const check = el("span", "stem-list-check");
  check.innerHTML = CHECK_SVG;
  item.append(el("span", "stem-list-dot"), name, check);
  return item;
}

function buildList(group) {
  const list = el("div", "stem-choice-list", {
    id: `stemList-${group.id}`,
    role: group.modes ? "radiogroup" : "group",
    "data-group": group.id,
  });
  list.style.setProperty("--color", group.color);
  const head = el("div", "stem-list-head");
  list.append(head);
  const items = new Map();
  if (group.modes) {
    for (const m of group.modes) {
      const item = buildItem(m, group.color, "radio", { "data-mode": m.id });
      item.addEventListener("click", () => handlers.onMode(m.id));
      items.set(m.id, item);
      list.append(item);
    }
  } else {
    let section = null;
    for (const m of group.members) {
      if (m.section && m.section !== section) {
        section = m.section;
        const sub = el("div", "stem-list-sub");
        sub.dataset.labelKey = section;
        list.append(sub);
      }
      const item = buildItem(m, m.color, "checkbox", { "data-stem": m.id });
      if (m.locked) {
        // Shown, not selectable: DeFormer cannot run here (stemRow.js lockedIds).
        item.setAttribute("aria-disabled", "true");
        item.classList.add("is-locked");
        item.dataset.titleKey = LOCKED_TITLE_KEYS[LOCKED_REASON] || LOCKED_TITLE_KEYS.no_fit;
        item.addEventListener("click", (e) => e.preventDefault());
      } else {
        item.addEventListener("click", () => handlers.onMember(m.id));
      }
      items.set(m.id, item);
      list.append(item);
    }
    if (group.members.some((m) => m.locked)) {
      const note = el("div", "stem-list-note");
      note.dataset.labelKey = LOCKED_NOTE_KEYS[LOCKED_REASON] || LOCKED_NOTE_KEYS.no_fit;
      list.append(note);
    }
  }
  // A press inside the list is a press on a control, not a click away from
  // the "..." panel a folded chip opened it from (main.js closes that panel
  // on any document click), nor from the list itself.
  list.addEventListener("click", (e) => e.stopPropagation());
  document.body.append(list);
  return { list, head, items };
}

function buildGroup(group) {
  const attrs = {
    type: "button",
    "data-group": group.id,
    "aria-haspopup": "true",
    "aria-expanded": "false",
    "aria-controls": `stemList-${group.id}`,
    "aria-pressed": "false",
  };
  // Vocals is a stem as well as a list: it keeps the stem chip's mark, so
  // it is painted, explained and pressed as the Vocals chip always was.
  if (group.modes) attrs["data-stem"] = group.stems[0];
  const chip = el("button", "stem-choice stem-group-chip", attrs);
  chip.style.setProperty("--color", group.color);
  // The badge is the chip's data-badge, drawn by CSS (::after): never part
  // of the chip's text, so its name stays the label alone, for a screen
  // reader (aria-pressed="mixed" says "part on") and for the Guide.
  chip.dataset.badge = "";
  const label = el("span", "stem-choice-label");
  label.dataset.labelKey = group.labelKey;
  chip.append(label);

  const { list, head, items } = buildList(group);
  const g = { group, chip, label, list, head, items };
  ui.lists.set(group.id, g);

  // A long press on touch has already opened the list, so its click is eaten.
  let swallowClick = false;
  chip.addEventListener("click", () => {
    if (swallowClick) {
      swallowClick = false;
      return;
    }
    if (group.modes) handlers.onStem(group.stems[0]);
    else handlers.onGroup(group);
  });
  chip.addEventListener("keydown", (e) => {
    // Enter and ArrowDown open the list; Space still switches the group.
    if (e.key === "Enter" || e.key === "ArrowDown") {
      e.preventDefault();
      openList(group.id, { pin: true, focusFirst: true });
    }
  });

  let pressTimer = 0;
  let pressAt = null;
  const cancelPress = () => {
    clearTimeout(pressTimer);
    pressAt = null;
  };
  chip.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    swallowClick = false;
    pressAt = { x: e.clientX, y: e.clientY };
    pressTimer = setTimeout(() => {
      swallowClick = true;
      pressAt = null;
      openList(group.id, { pin: true });
    }, LONG_PRESS_MS);
  });
  chip.addEventListener("pointermove", (e) => {
    if (pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) > LONG_PRESS_SLOP_PX) cancelPress();
  });
  chip.addEventListener("pointerup", cancelPress);
  chip.addEventListener("pointercancel", cancelPress);
  // The long press is the list's: no system menu on top of it.
  chip.addEventListener("contextmenu", (e) => {
    if (swallowClick || openId === group.id) e.preventDefault();
  });

  // A mouse or pen only: a touch "hover" is the tap itself.
  const isHover = (e) => e.pointerType === "mouse" || e.pointerType === "pen";
  const enter = (e) => {
    if (!isHover(e)) return;
    clearTimeout(closeTimer);
    if (openId !== group.id) openList(group.id);
  };
  const leave = (e) => {
    if (!isHover(e) || openId !== group.id || pinned) return;
    clearTimeout(closeTimer);
    closeTimer = setTimeout(closeList, CLOSE_DELAY_MS);
  };
  chip.addEventListener("pointerenter", enter);
  chip.addEventListener("pointerleave", leave);
  list.addEventListener("pointerenter", enter);
  list.addEventListener("pointerleave", leave);
  list.addEventListener("keydown", (e) => onListKey(e, g));
  return chip;
}

function onListKey(e, g) {
  const items = [...g.items.values()];
  const i = items.indexOf(document.activeElement);
  if (e.key === "Escape") {
    e.preventDefault();
    closeList();
    g.chip.focus();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const step = e.key === "ArrowDown" ? 1 : -1;
    items[(i + step + items.length) % items.length]?.focus();
  } else if (e.key === "Tab") {
    // The list lives at the end of <body>. Focus goes back to the chip first,
    // so the browser's own Tab carries on from the row, not from the page end.
    closeList();
    g.chip.focus();
  }
}

function placeList(g) {
  const r = g.chip.getBoundingClientRect();
  const w = g.list.offsetWidth;
  g.list.style.left = `${Math.max(8, Math.min(Math.round(r.left), window.innerWidth - w - 8))}px`;
  g.list.style.top = `${Math.round(r.bottom + 4)}px`;
}

function openList(id, { pin = false, focusFirst = false } = {}) {
  clearTimeout(closeTimer);
  if (openId && openId !== id) closeList();
  const g = ui.lists.get(id);
  if (!g) return;
  openId = id;
  pinned = pinned || pin;
  g.list.classList.add("open");
  g.chip.setAttribute("aria-expanded", "true");
  placeList(g);
  if (focusFirst) g.items.values().next().value?.focus();
}

function closeList() {
  clearTimeout(closeTimer);
  const g = openId && ui.lists.get(openId);
  openId = null;
  pinned = false;
  if (!g) return;
  g.list.classList.remove("open");
  g.chip.setAttribute("aria-expanded", "false");
}

function build(next) {
  closeList();
  for (const chip of ui.chips) chip.remove();
  for (const g of ui.lists.values()) g.list.remove();
  ui.chips = [];
  ui.lists.clear();
  groups = next;
  builtKey = keyOf(next);
  for (const group of next) {
    const chip = group.kind === "list" ? buildGroup(group) : buildSingle(group);
    ui.chips.push(chip);
    ui.row.append(chip);
  }
}

// ─── Painting ────────────────────────────────────────────────────────────────

function relabel(node) {
  const key = node.dataset.labelKey;
  if (!key) return;
  const text = t(key);
  if (node.textContent !== text) node.textContent = text;
}

/**
 * Paint every chip's label, every list, badge and tick from the selection.
 * The plain chips' and the Vocals chip's aria-pressed, and All, are painted
 * by refreshStemChoiceVisuals (stemChoice.js), which calls this.
 *
 * @param {{selected: Set<string>, mode: string, splitUnavailable: string|null}} s
 *   `mode` is the Vocals mode in force; `splitUnavailable` is why Lead +
 *   Backing cannot be made here, or null when it can.
 */
export function paintStemRow({ selected, mode, splitUnavailable }) {
  if (!ui.row) return;
  let resized = false;
  for (const chip of ui.chips) {
    const label = chip.querySelector(".stem-choice-label");
    const before = label?.textContent;
    if (label) relabel(label);
    if (label && label.textContent !== before) resized = true;
  }
  for (const g of ui.lists.values()) {
    const { group, chip, list, head, items } = g;
    const groupLabel = t(group.labelKey);
    if (!group.modes) {
      const { state } = groupState(group, selected);
      chip.setAttribute("aria-pressed", state === "all" ? "true" : state === "some" ? "mixed" : "false");
    }
    const b = badgeFor(group, selected, mode);
    const text = b ? (b.key ? t(b.key) : b.text) : "";
    if (chip.dataset.badge !== text) {
      chip.dataset.badge = text;
      resized = true;
    }
    list.setAttribute(
      "aria-label",
      group.modes ? t("vocalMode.groupAria") : t("extract.list.aria", { group: groupLabel }),
    );
    const h = listHead(group, selected, mode);
    head.textContent = t(h.key, { ...h.vars, group: groupLabel, mode: h.modeKey ? t(h.modeKey) : "" });
    for (const node of list.querySelectorAll("[data-label-key]")) relabel(node);
    for (const [id, item] of items) {
      const checked = group.modes ? modeChecked(selected, id, mode) : selected.has(id);
      item.setAttribute("aria-checked", String(checked));
      if (item.dataset.titleKey) item.title = t(item.dataset.titleKey);
      if (!group.modes || id !== "split") continue;
      // Lead + Backing on an install that cannot make it (#832): shown, off,
      // with its reason, the way OGG is in the export menu without its encoder.
      item.setAttribute("aria-disabled", String(Boolean(splitUnavailable)));
      if (splitUnavailable) item.title = splitUnavailable;
      else item.removeAttribute("title");
    }
  }
  // A badge or a label changing width changes what fits in the row.
  if (resized) handlers.onLayout();
}

// ─── Following the models ────────────────────────────────────────────────────

/**
 * Draw the chips for the stems the models make now (constants.js), if they
 * differ from what is drawn. Returns whether the row was rebuilt.
 */
export function applyActiveStems() {
  if (!ui.row) return false;
  const next = groupsNow();
  if (keyOf(next) === builtKey) return false;
  build(next);
  handlers.onRebuilt();
  return true;
}

let reloadSeq = 0;
/** Read /api/config again and redraw the row if its stems changed. */
export async function reloadActiveStems() {
  const seq = ++reloadSeq;
  await syncStemNamesFromAPI();
  // An earlier read answering late must not undo a later one.
  if (seq === reloadSeq) applyActiveStems();
}

/**
 * Follow a settings answer. Any answer that carries a field the server's stem
 * set is worked out from (stemRow.js decidesStemSet) reads /api/config again,
 * and the row is redrawn only when what it offers changed (applyActiveStems
 * compares the drawn key). The page does not work the stem set out itself
 * from the resolved plan: a DeFormer that does not fit leaves that plan as it
 * was while the stem set gains its greyed parts and its reason, and a folder,
 * the terms or a memory limit change the reason without moving the plan.
 * Any other settings answer leaves the row as it is.
 */
export function followSettings(detail) {
  if (!detail || typeof detail !== "object" || decidesStemSet(detail)) reloadActiveStems();
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

/**
 * Build the row into #stemChips, after #stemAllBtn, and wire it. Each handler
 * is main.js's: onStem(id) for a plain chip or Vocals, onGroup(group) for a
 * list chip, onMember(id) for a tick in a list, onMode(mode) for a Vocals
 * mode, onRebuilt() after the chips changed, onLayout() when a chip's width
 * may have.
 */
export function initStemRow(h) {
  ui.row = document.getElementById("stemChips");
  ui.allBtn = document.getElementById("stemAllBtn");
  if (!ui.row) return;
  handlers = { ...handlers, ...h };
  build(groupsNow());

  // A click away from the open chip and its list closes the list.
  document.addEventListener("click", (e) => {
    const g = openId && ui.lists.get(openId);
    if (g && !g.chip.contains(e.target) && !g.list.contains(e.target)) closeList();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !openId) return;
    const g = ui.lists.get(openId);
    closeList();
    g?.chip.focus();
  });
  window.addEventListener("resize", closeList);
  onLanguageChange(() => handlers.onLayout());

  // A model or the device chosen in Settings: the stems the row offers may
  // follow. The overlay dispatches its settings answers on itself and they do
  // not bubble, hence the capture.
  document.addEventListener(STEM_MODELS_CHANGED_EVENT, (e) => followSettings(e.detail));
  document.addEventListener(SETTINGS_APPLIED_EVENT, (e) => followSettings(e.detail), true);
}
