// The parts a stem can be heard as, and the rules that keep a family whole.
// The page's copy of app/core/stem_parts.py: the same names, the same order,
// the same rules. Pure: no DOM, no store and no other StemDeck import, so the
// Extract row, the lanes, playback and the exports share one copy of them,
// and tests/js runs it in node.
//
// A part is a piece of one classic stem kept as a file of its own, beside that
// stem (never instead of it): the lead/backing vocal split (#275), and the
// instruments DeFormer separates natively (guitar and other). Together a
// family's parts carry the same signal as their parent, so one family plays
// as its parent or as all of its parts, never both: a lane, a mix or an
// export that summed the two would carry that signal twice.

/** Each parent stem and its parts, in the order lanes and files list them.
 *  "rest" is what is left of "other" once its six instruments are taken out. */
export const PARTS = Object.freeze({
  vocals: Object.freeze(["lead_vocals", "backing_vocals"]),
  guitar: Object.freeze(["guitar_acoustic", "guitar_electric"]),
  other: Object.freeze(["strings", "sitar", "pitched_percussion", "keys", "wind", "sfx", "rest"]),
});

/** Every part, in PARTS order. */
export const PART_NAMES = Object.freeze(Object.values(PARTS).flat());

/** The families a song lists in its own `parts` field (job.parts). The vocal
 *  split is older and stays in `stems`, with `vocal_split` saying it exists. */
export const NATIVE_PARENTS = Object.freeze(["guitar", "other"]);

/** The parts of NATIVE_PARENTS: the files a DeFormer song keeps beside the
 *  classic six, and the part ids the Extract request may name. */
export const NATIVE_PART_NAMES = Object.freeze(NATIVE_PARENTS.flatMap((p) => PARTS[p]));

const PARENT = new Map(Object.entries(PARTS).flatMap(([parent, parts]) => parts.map((p) => [p, parent])));

/** The stem `name` is a part of, or null when it is no part. */
export function parentOf(name) {
  return PARENT.get(name) ?? null;
}

/** Whether `name` is one of the native parts (a guitar or an instrument of
 *  other), the ones a song lists in `parts`. */
export function isNativePart(name) {
  return NATIVE_PART_NAMES.includes(name);
}

/** The parents with ANY of their parts in `names`. A family is laned when one
 *  of its parts is: a part not picked is still its lane, muted, so its parent
 *  never plays inside Original as well. */
export function parentsOf(names) {
  const out = new Set();
  for (const n of names || []) {
    const parent = PARENT.get(n);
    if (parent) out.add(parent);
  }
  return out;
}

/** The native parents whose every part is in `present`. A family with only
 *  some of its parts is left out: those do not add up to their parent. */
export function nativeFamiliesDone(present) {
  const have = present instanceof Set ? present : new Set(present || []);
  return NATIVE_PARENTS.filter((parent) => PARTS[parent].every((p) => have.has(p)));
}

/**
 * The Extract row's selection as an import request names it (POST /api/jobs,
 * re-split, playlist: `stems`, app/core/stem_parts.py import_choice). A part
 * is named as itself: the server lanes its parent and keeps the part as
 * picked (job.selected_parts). A parent named with one of its own parts is
 * refused there (422, same signal), so a parent is left out whenever any of
 * its parts is named. Each name once, in the selection's order.
 */
export function requestStems(selection) {
  const named = [...new Set(selection || [])];
  const asParts = parentsOf(named.filter(isNativePart));
  return named.filter((n) => !asParts.has(n));
}

/** The request body field for an import of `selection`: `stems`. */
export function stemFields(selection) {
  return { stems: requestStems(selection) };
}

/**
 * The selection made to fit the stems a row offers (`ids`), after the row
 * changed between the classic six and the parts: a parent the row no longer
 * offers becomes all of its parts the row offers, and a part the row no
 * longer offers becomes its parent. Anything else not offered is dropped.
 * Returns a new Set; `selected` is not changed.
 */
export function fitSelection(selected, ids) {
  const offered = new Set(ids);
  const out = new Set();
  for (const name of selected) {
    if (offered.has(name)) {
      out.add(name);
      continue;
    }
    const parts = PARTS[name];
    if (parts && NATIVE_PARENTS.includes(name)) {
      for (const p of parts) if (offered.has(p)) out.add(p);
      continue;
    }
    const parent = isNativePart(name) ? parentOf(name) : null;
    if (parent && offered.has(parent)) out.add(parent);
  }
  return out;
}

/**
 * Stems the models make, as the row may offer them. While the native stems
 * are not saved (`nativeSaved` false), a part the server lists stands for its
 * parent: the job makes the parent, so the row offers that instead.
 */
export function offeredStems(activeIds, nativeSaved) {
  const out = [];
  for (const name of activeIds || []) {
    const id = !nativeSaved && isNativePart(name) ? parentOf(name) : name;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}
