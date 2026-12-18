// The Extract row's visual state, in one place.
//
// Three kinds of control describe the same fact, "which stems will be
// extracted": the chips (plain ones, and list chips that group stems, drawn
// by stemRowView.js from stemRow.js), the All button beside them, and the
// Combined / Lead + Backing modes in the Vocals list, which only mean
// something while Vocals is among them. All are painted from `selectedStems`
// and `vocalSplitMode`, and none of them stores anything of its own.
//
// They used to be refreshed by whoever happened to change the selection, and
// the paths did not agree. The All button was synced from a closure inside
// main.js's wireAllButton, reachable only from a click, so both paths that set
// the selection without one left it stale: the restore on load, which arrives
// asynchronously after the wiring has already synced once against the
// all-stems default, and catalog.js opening a library track, which set
// `aria-pressed` on each chip by hand and never touched All. Two stems
// selected, All lit, on every page load (#658).
//
// So the refresh lives here, outside both modules, and every path calls the
// same function. main.js imports catalog.js, so catalog.js cannot import back
// into main.js; a shared module is what lets the two of them agree without a
// cycle.
import { selectedStems } from "./state.js";
import { isAllOn } from "./stemRow.js";
import { paintStemRow, stemRowIds } from "./stemRowView.js";
import { effectiveVocalSplitMode, vocalSplitUnavailable, vocalSplitUnavailableText } from "./vocalSplitState.js";

/**
 * Point every control in the Extract row at the current selection.
 *
 * Safe to call before the DOM those controls live in exists: each lookup is
 * optional, so an early call is a no-op rather than a throw.
 */
export function refreshStemChoiceVisuals() {
  // The plain chips and the Vocals chip; the list chips are part on or off
  // as well, and paintStemRow below paints those.
  for (const btn of document.querySelectorAll(".stem-choice[data-stem]")) {
    btn.setAttribute("aria-pressed", String(selectedStems.has(btn.dataset.stem)));
  }

  // Derived, never stored: All is pressed when every stem the row offers is,
  // and that is the only thing that makes it true. Reading it from the
  // selection each time is what stops it drifting from the chips beside it.
  document
    .getElementById("stemAllBtn")
    ?.setAttribute("aria-pressed", String(isAllOn(selectedStems, stemRowIds())));

  // Nothing selected is a real state the row can be left in, and the server
  // reads an empty list as "all of them" (app/api/jobs.py). Submitting from
  // here would therefore extract six stems the row says it is not extracting,
  // so the button is closed rather than the selection quietly rewritten.
  //
  // It is not the only thing that closes it. setSubmitProcessing in job.js
  // holds it shut while a submit is in flight, which for a large upload is the
  // whole upload, and a chip pressed in that window must not reopen it and
  // allow a second submit. "loading" is set alongside that disabled, so it is
  // the record of which of the two reasons applies.
  const submit = document.getElementById("submit");
  if (submit) {
    submit.disabled = selectedStems.size === 0 || submit.classList.contains("loading");
  }

  // The list chips, their badges and lists, and the Vocals modes.
  //
  // Combined / Lead + Backing carries the whole of the vocals decision, so
  // between them they have three states and not two: one of them ticked, the
  // other ticked, or neither. Neither is what "vocals are not being
  // extracted" looks like, and the Vocals chip follows from the same fact.
  // The mode itself is remembered while both are clear, so switching the
  // vocals back on from a mode returns to the way they were last asked for.
  //
  // Lead + Backing is shown off, with its reason, while this install cannot
  // make it (#832), the way OGG is in the export menu without its encoder:
  // choosing it would only ever give one Vocals stem. Combined is ticked in
  // its place, which is what an import then asks for.
  paintStemRow({
    selected: selectedStems,
    mode: effectiveVocalSplitMode(),
    splitUnavailable: vocalSplitUnavailable() ? vocalSplitUnavailableText() : null,
  });
}
