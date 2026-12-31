// Toolbar wiring for the beat grid editor.
//
// Kept separate from beatgrid.js so that module stays pure grid logic and
// canvas rendering, with no knowledge of which buttons happen to drive it.

import {
  bgToolbar, bgUndoBtn, bgRedoBtn, bgResetBtn, bgDoneBtn, bgQuantizeBtn,
  bgRippleEl, bgSnapEl, bgBarLenEl, bgHintEl, bgTempoEl, bgLockEl, bgStatusEl, metroEditBtn,
  metroShowGridBtn,
} from "./state.js";
import {
  setBeatGridEditing, isBeatGridEditing, setBeatGridTool, getBeatGridTool,
  setBeatGridRipple, getBeatGridRipple, setBeatGridSnap, getBeatGridSnap,
  undoBeatGrid, redoBeatGrid, resetBeatGrid, canUndo, canRedo,
  barLengthAt, setBarLengthAt, beatGridTempo, hasBeatGrid, tempoReplacesHandWork,
  applyBeatGridTempo, nudgeBeatGrid, setBeatGridLock, getBeatGridLock, onBeatGridStatus,
  setBeatGridShown, getBeatGridShown,
} from "./beatgrid.js";
import { formatBpm, parseBpm, MAX_GRID_BEATS } from "./beatgridMath.js";
import { toggleMetronome, onMetronomeToggle } from "./transport.js";
import { t, onLanguageChange } from "./i18n.js";
import { storeGet, storeSet } from "./utils.js";
import { studioMayAct } from "./controller/appFocus.js";
import { canQuantize } from "./quantizeMath.js";
import { getCurrentTrackInfo } from "./catalog.js";
import { openQuantizeDialog, wireQuantizeDialog } from "./quantizeDialog.js";

const TOOL_BTNS = [
  ["bg-tool-move", "move", "beatgrid.hint"],
  ["bg-tool-insert", "insert", "beatgrid.hintAdd"],
  ["bg-tool-delete", "delete", "beatgrid.hintDelete"],
  ["bg-tool-bar", "bar", "beatgrid.hintBar"],
];
// How long a typed tempo that would replace hand-placed beats waits for its
// second Enter before the box goes back to the grid's tempo.
const TEMPO_ARMED_MS = 8000;
// Arrow-key nudge of the whole grid while the tempo is locked, in ms.
const NUDGE_FINE_MS = 1;
const NUDGE_COARSE_MS = 10;

let _available = false;

// ─── Show grid (#1426) ──────────────────────────────────────
//
// A saved view preference: keep the beat grid drawn with the editor closed.
// Like the loop Snap button, the choice is kept across a song with no grid and
// only the button is unavailable then.
const SHOW_GRID_KEY = "stemdeck:show-grid";

function _renderShowGrid() {
  if (!metroShowGridBtn) return;
  const grid = hasBeatGrid();
  const on = grid && getBeatGridShown();
  metroShowGridBtn.disabled = !grid;
  metroShowGridBtn.classList.toggle("active", on);
  metroShowGridBtn.setAttribute("aria-pressed", on ? "true" : "false");
  const label = t(grid ? "click.showGridTitle" : "click.showGridNoGrid");
  metroShowGridBtn.title = label;
  metroShowGridBtn.setAttribute("aria-label", label);
}

function _wireShowGrid() {
  if (!metroShowGridBtn) return;
  onLanguageChange(_renderShowGrid);
  // Drawn off first; the saved choice is applied when the store answers (on
  // desktop that promise may never resolve, so nothing waits on it).
  storeGet(SHOW_GRID_KEY, null).then((v) => {
    if (typeof v !== "boolean") return;
    setBeatGridShown(v);
    _renderShowGrid();
  }).catch((e) => console.warn("[beatgridUi] failed to load show grid pref:", e));
  metroShowGridBtn.addEventListener("click", () => {
    setBeatGridShown(!getBeatGridShown());
    _renderShowGrid();
    storeSet(SHOW_GRID_KEY, getBeatGridShown())
      .catch((e) => console.warn("[beatgridUi] failed to save show grid pref:", e));
  });
  _renderShowGrid();
}

// ─── the status line ────────────────────────────────────────
//
// One line under the tools for what the editor has to say back: a tempo it
// refused, the second Enter it is waiting for, a save that failed. Kept as a
// key so a language switch says it again in the new language.

let _status = null; // { key, kind, vars }

function _renderStatus() {
  if (!bgStatusEl) return;
  bgStatusEl.textContent = _status ? t(_status.key, _status.vars) : "";
  bgStatusEl.className = `bg-status${_status?.kind ? ` ${_status.kind}` : ""}`;
}

function _setStatus(key, kind = "", vars = undefined) {
  _status = key ? { key, kind, vars } : null;
  _renderStatus();
}

// ─── tools and hint ─────────────────────────────────────────

function _hintKey() {
  if (!hasBeatGrid()) return "beatgrid.hintEmpty";
  const tool = getBeatGridTool();
  if (getBeatGridLock() && tool === "move") return "beatgrid.hintLocked";
  return TOOL_BTNS.find(([, name]) => name === tool)?.[2] || "beatgrid.hint";
}

function _syncTools() {
  const active = getBeatGridTool();
  const locked = getBeatGridLock();
  for (const [id, tool] of TOOL_BTNS) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    const on = tool === active;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
    // Adding or deleting one beat would break the spacing the lock keeps.
    btn.disabled = locked && (tool === "insert" || tool === "delete");
  }
  if (bgLockEl) bgLockEl.checked = locked;
  if (bgHintEl) bgHintEl.textContent = t(_hintKey());
}

/** Reflect the bar length in force at the current grid position. */
function _syncBarLen() {
  if (bgBarLenEl) bgBarLenEl.value = String(barLengthAt(0));
}

// ─── the tempo box ──────────────────────────────────────────

let _shownBpm = "";    // what the box was last filled with from the grid
let _armedBpm = null;  // a tempo waiting for its second Enter
let _armTimer = 0;

/** Fill the box with the grid's tempo, unless the user is typing in it. */
function _syncTempo() {
  if (!bgTempoEl || _armedBpm !== null || document.activeElement === bgTempoEl) return;
  const fit = beatGridTempo();
  _shownBpm = fit ? formatBpm(fit.bpm) : "";
  bgTempoEl.value = _shownBpm;
  bgTempoEl.classList.remove("invalid");
}

function _disarm({ restore } = { restore: true }) {
  clearTimeout(_armTimer);
  _armTimer = 0;
  if (_armedBpm === null) return;
  _armedBpm = null;
  bgTempoEl?.classList.remove("armed");
  if (_status?.key === "beatgrid.tempoConfirm") _setStatus(null);
  if (restore && bgTempoEl) {
    bgTempoEl.value = _shownBpm;
    bgTempoEl.classList.remove("invalid");
  }
}

function _arm(bpm) {
  _disarm({ restore: false });
  _armedBpm = bpm;
  bgTempoEl?.classList.add("armed");
  _setStatus("beatgrid.tempoConfirm", "warn");
  _armTimer = setTimeout(() => _disarm(), TEMPO_ARMED_MS);
}

const TEMPO_ERRORS = {
  invalid: "beatgrid.tempoInvalid",
  tooFew: "beatgrid.tempoTooFew",
  tooMany: "beatgrid.tempoTooMany",
};

/**
 * Apply the typed tempo. Enter always applies, so a detected grid that reads
 * 120 can be made exactly 120; leaving the box applies only a changed value.
 * A tempo that would replace beats the user placed by hand waits for a
 * second Enter, the way the app's other replacing actions ask for a second
 * press.
 */
function _requestTempo({ enter }) {
  if (_applyTempo({ enter }) && enter) {
    // Out of the box, so the arrow keys nudge the grid it just built.
    bgTempoEl.blur();
  }
}

/** Returns whether a tempo was applied. */
function _applyTempo({ enter }) {
  if (!bgTempoEl) return false;
  const raw = bgTempoEl.value.trim();
  if (!enter && raw === _shownBpm && _armedBpm === null) return false;
  const bpm = parseBpm(raw);
  if (bpm === null) {
    if (!enter && raw === "") return false; // emptied and left: nothing asked for
    _disarm({ restore: false });
    bgTempoEl.classList.add("invalid");
    _setStatus("beatgrid.tempoInvalid", "error");
    return false;
  }
  if (tempoReplacesHandWork() && _armedBpm !== bpm) {
    _arm(bpm);
    return false;
  }
  // Armed, and the box was only left: the second press is Enter.
  if (_armedBpm !== null && !enter) return false;
  _disarm({ restore: false });
  const err = applyBeatGridTempo(bpm);
  if (err) {
    bgTempoEl.classList.add("invalid");
    _setStatus(TEMPO_ERRORS[err] || "beatgrid.tempoInvalid", "error", { max: MAX_GRID_BEATS });
    return false;
  }
  // The grid is even now, and a drag in ripple mode would undo that: lock
  // the tempo so the next move shifts the grid instead.
  setBeatGridLock(true);
  _shownBpm = formatBpm(bpm);
  bgTempoEl.value = _shownBpm;
  bgTempoEl.classList.remove("invalid");
  _setStatus("beatgrid.tempoApplied", "", { bpm: _shownBpm });
  syncBeatGridUi();
  return true;
}

// ─── the whole toolbar ──────────────────────────────────────

/** Bring every control in line with the grid: after an edit, undo, reset, load. */
export function syncBeatGridUi() {
  if (bgUndoBtn) bgUndoBtn.disabled = !canUndo();
  if (bgRedoBtn) bgRedoBtn.disabled = !canRedo();
  _syncTools();
  _syncTempo();
  _syncQuantize();
  _renderShowGrid();
}

/** Quantize is offered on a song with a grid, and not on a copy: the server
 *  refuses a copy of a copy, so the button never asks (#1423). */
function _syncQuantize() {
  if (!bgQuantizeBtn) return;
  const derivedFrom = getCurrentTrackInfo()?.derivedFrom ?? null;
  bgQuantizeBtn.hidden = !canQuantize({ hasGrid: hasBeatGrid(), derivedFrom });
}

export function setBeatGridAvailable(on) {
  _available = !!on;
  if (metroEditBtn) metroEditBtn.disabled = !_available;
  _renderShowGrid();
  if (!_available && isBeatGridEditing()) toggleBeatGridEditor(false);
}

export function toggleBeatGridEditor(force) {
  if (!bgToolbar) return;
  const next = force === undefined ? !isBeatGridEditing() : !!force;
  if (next && !_available) return;
  // The editor is a click-track tool: it edits the beats the click plays, and
  // the way to check an edit is to hear it. So opening it switches the click
  // on, the same way choosing a vocal mode switches vocals on, and switching
  // the click off closes it (see wireBeatGridUi). Otherwise Grid could stay
  // lit inside the panel of a feature that is off (#655). On a song with no
  // grid yet there is no click to switch on: it comes on with the first grid
  // (player.js).
  if (next) toggleMetronome(true);
  setBeatGridEditing(next);
  bgToolbar.classList.toggle("hidden", !next);
  // The Grid button is a press-to-open toggle like the click and count-in
  // buttons beside it, so its lit state is synced here -- the one place every
  // open and close runs through, including Done, Escape and losing the grid.
  if (metroEditBtn) {
    metroEditBtn.classList.toggle("active", next);
    metroEditBtn.setAttribute("aria-pressed", next ? "true" : "false");
  }
  if (next) {
    _setStatus(null);
    _syncBarLen();
    syncBeatGridUi();
    // Nothing to drag yet: the first thing to do is type a tempo.
    if (!hasBeatGrid()) bgTempoEl?.focus();
  } else {
    _disarm();
    _setStatus(null);
  }
}

/** Arrow keys while the tempo is locked: nudge the whole grid, not the playhead. */
function _onNudgeKey(e) {
  if (e.code !== "ArrowLeft" && e.code !== "ArrowRight") return;
  if (!isBeatGridEditing() || !getBeatGridLock() || !hasBeatGrid()) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const el = e.target;
  // A field keeps its arrows: they move the caret, step the value or pick
  // the next radio. A checkbox has no use for them, and Lock tempo is one:
  // the arrows work straight after it is ticked.
  const ownArrows = el instanceof HTMLInputElement
    ? !["checkbox", "button", "submit", "reset"].includes(el.type)
    : el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || el?.isContentEditable;
  if (ownArrows) return;
  // Not under a dialog, the Guide, MIDI Learn or another mode's view.
  if (!studioMayAct({ kind: "mix", target: el })) return;
  // Taken here, before the studio's own arrow handler (main.js) can seek.
  e.preventDefault();
  e.stopPropagation();
  const ms = e.shiftKey ? NUDGE_COARSE_MS : NUDGE_FINE_MS;
  nudgeBeatGrid(e.code === "ArrowLeft" ? -ms : ms);
  syncBeatGridUi();
}

export function wireBeatGridUi() {
  _wireShowGrid();
  if (!bgToolbar) return;

  for (const [id, tool] of TOOL_BTNS) {
    document.getElementById(id)?.addEventListener("click", () => {
      setBeatGridTool(tool);
      _syncTools();
    });
  }

  if (bgRippleEl) {
    bgRippleEl.checked = getBeatGridRipple();
    bgRippleEl.addEventListener("change", () => setBeatGridRipple(bgRippleEl.checked));
  }
  if (bgSnapEl) {
    bgSnapEl.checked = getBeatGridSnap();
    bgSnapEl.addEventListener("change", () => setBeatGridSnap(bgSnapEl.checked));
  }
  bgBarLenEl?.addEventListener("change", () => {
    const n = parseInt(bgBarLenEl.value, 10);
    if (Number.isFinite(n)) {
      setBarLengthAt(0, n);
      bgBarLenEl.value = String(barLengthAt(0));
    }
  });

  // Turning the lock on or off never moves a beat: it only changes what a
  // drag and the arrow keys do from here on.
  bgLockEl?.addEventListener("change", () => {
    setBeatGridLock(bgLockEl.checked);
    _syncTools();
  });

  if (bgTempoEl) {
    bgTempoEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        _requestTempo({ enter: true });
      } else if (e.key === "Escape") {
        // Back to the grid's tempo, and the editor stays open.
        e.preventDefault();
        e.stopPropagation();
        _disarm();
        bgTempoEl.value = _shownBpm;
        bgTempoEl.classList.remove("invalid");
        if (_status?.kind === "error") _setStatus(null);
      }
    });
    bgTempoEl.addEventListener("change", () => _requestTempo({ enter: false }));
    bgTempoEl.addEventListener("input", () => {
      bgTempoEl.classList.remove("invalid");
      if (_status?.kind === "error") _setStatus(null);
    });
  }

  metroEditBtn?.addEventListener("click", () => toggleBeatGridEditor());
  onMetronomeToggle((on) => {
    if (!on && isBeatGridEditing()) toggleBeatGridEditor(false);
  });

  bgQuantizeBtn?.addEventListener("click", () => openQuantizeDialog());
  wireQuantizeDialog();
  bgUndoBtn?.addEventListener("click", () => { undoBeatGrid(); syncBeatGridUi(); });
  bgRedoBtn?.addEventListener("click", () => { redoBeatGrid(); syncBeatGridUi(); });
  bgDoneBtn?.addEventListener("click", () => toggleBeatGridEditor(false));

  // The reset grid reaches the click through the editor's onChange
  // (player.js), the same path as every other edit.
  bgResetBtn?.addEventListener("click", async () => {
    _disarm();
    if (await resetBeatGrid()) _setStatus(null);
    _syncBarLen();
    syncBeatGridUi();
  });

  onBeatGridStatus((key, kind) => {
    // A save that worked clears only the failure it follows, never a message
    // about something else.
    if (key === null) {
      if (_status?.key === "beatgrid.saveFailed") _setStatus(null);
      return;
    }
    _setStatus(key, kind);
  });
  onLanguageChange(() => {
    if (!isBeatGridEditing()) return;
    _syncTools();
    _renderStatus();
  });

  // Undo/redo while the editor is open. Scoped to the editor so it cannot
  // shadow anything else the app binds these to.
  document.addEventListener("keydown", (e) => {
    if (!isBeatGridEditing()) return;
    if (e.target instanceof HTMLInputElement) return;
    const meta = e.metaKey || e.ctrlKey;
    if (meta && e.code === "KeyZ") {
      e.preventDefault();
      if (e.shiftKey) redoBeatGrid();
      else undoBeatGrid();
      syncBeatGridUi();
    } else if (e.code === "Escape") {
      e.preventDefault();
      toggleBeatGridEditor(false);
    }
  });
  // Capture phase, so the nudge is decided before any bubbling handler sees
  // the key, whichever module registered first.
  document.addEventListener("keydown", _onNudgeKey, true);
}
