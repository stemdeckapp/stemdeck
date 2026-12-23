// The Extract row's groups and the rules that act on them. No DOM: the row
// (stemRowView.js) draws what groupsFor returns, and main.js applies these
// rules to `selectedStems` (state.js), the one selection everything reads.
//
// The row is grouped: All, then Vocals, Strings, Percussion, Keys and Others.
// Which members a group shows depends on the stems the models make
// (GET /api/config "active_stems"):
//
//   - a group with two or more members, or with modes (Vocals), is a list
//     chip: pointing at it opens a list, pressing it switches the whole group;
//   - a group left with exactly one member is a plain chip named after that
//     member, so with the classic models Percussion is just "Drums";
//   - a group left with none is not drawn;
//   - the order below is the order on screen.
//
// Moving a stem between groups, or adding one, is a change to STEM_ROW only.
//
// With the parts DeFormer makes (stemParts.js), the server lists the thirteen
// leaves instead of guitar and other (GET /api/config "active_stems"), so the
// row offers Acoustic and Electric guitar, and Strings, Sitar, Pitched
// percussion, Keyboard, Wind, SFX and Rest of the mix, never their parents.

import { offeredStems } from "./stemParts.js";

/**
 * Whether the parts DeFormer makes are saved beside the classic six. While
 * this is false, a member only DeFormer makes is never offered, whatever the
 * server lists, and a part the server lists stands for its parent (the stem a
 * job then makes), so the row never offers a stem no job produces.
 */
export const NATIVE_STEMS_SAVED = true;

/** The two ways the vocals come out. The badge shows on the Vocals chip while
 *  that mode is in force; Combined, the default, has none. */
export const VOCAL_MODES = Object.freeze([
  Object.freeze({ id: "all", labelKey: "vocalMode.all", hintKey: "vocalMode.allHint" }),
  Object.freeze({
    id: "split",
    labelKey: "vocalMode.split",
    hintKey: "vocalMode.splitHint",
    badgeKey: "vocalMode.splitBadge",
  }),
]);

// Sub-headings inside a long list. Kept only while some heading has two or
// more rows under it: one heading per row only repeats the rows.
const LOW_END = "extract.section.lowEnd";
const GUITARS = "extract.section.guitars";
const ORCHESTRAL = "extract.section.orchestral";

const member = (id, labelKey, color, extra = {}) => Object.freeze({ id, labelKey, color, ...extra });
// Made only by DeFormer, and offered only once its stems are saved.
const DF = { deformerOnly: true };

/**
 * The row, left to right after All. `stem` and `modes` make a group that is
 * one stem with ways it can come out (Vocals); `members` make a group of
 * stems. Colours of the classic stems are their own variables (variables.css);
 * the others are the --stem-* tokens beside them.
 */
export const STEM_ROW = Object.freeze([
  Object.freeze({
    id: "vocals", labelKey: "stem.vocals", color: "var(--vocals)", stem: "vocals", modes: VOCAL_MODES,
  }),
  Object.freeze({
    id: "strings", labelKey: "extract.group.strings", color: "var(--stem-strings)",
    members: Object.freeze([
      member("bass", "stem.bass", "var(--bass)", { section: LOW_END }),
      member("guitar", "stem.guitar", "var(--guitar)", { section: GUITARS }),
      member("guitar_acoustic", "stem.guitar_acoustic", "var(--stem-guitar-acoustic)", { section: GUITARS, ...DF }),
      member("guitar_electric", "stem.guitar_electric", "var(--guitar)", { section: GUITARS, ...DF }),
      member("strings", "stem.strings", "var(--stem-strings)", { section: ORCHESTRAL, ...DF }),
      member("sitar", "stem.sitar", "var(--stem-sitar)", { section: ORCHESTRAL, ...DF }),
    ]),
  }),
  Object.freeze({
    id: "percussion", labelKey: "extract.group.percussion", color: "var(--drums)",
    members: Object.freeze([
      member("drums", "stem.drums", "var(--drums)"),
      member("pitched_percussion", "stem.pitched_percussion", "var(--stem-pitched-percussion)", DF),
    ]),
  }),
  Object.freeze({
    id: "keys", labelKey: "extract.group.keys", color: "var(--piano)",
    members: Object.freeze([
      member("piano", "stem.piano", "var(--piano)"),
      member("keys", "stem.keys", "var(--stem-keys)", DF),
    ]),
  }),
  Object.freeze({
    id: "others", labelKey: "extract.group.others", color: "var(--other)",
    members: Object.freeze([
      member("wind", "stem.wind", "var(--stem-wind)", DF),
      member("sfx", "stem.sfx", "var(--stem-sfx)", DF),
      member("rest", "stem.rest", "var(--other)", DF),
      member("other", "stem.other", "var(--other)"),
    ]),
  }),
]);

/**
 * The chips to draw for the stems the models make, in row order.
 *
 * Returns `{kind: "list", id, labelKey, color, stems, members, modes}` for a
 * list chip (`members` empty for Vocals, `modes` absent for the others) and
 * `{kind: "single", id, labelKey, color}` for a plain chip, whose id is the
 * stem's. A member's `section` survives only while some section has two or
 * more members.
 *
 * @param {ReadonlyArray<object>} row  STEM_ROW, or a test's own table
 * @param {Iterable<string>} activeIds  the stems the models make
 * @param {boolean} [nativeSaved]  whether DeFormer's own stems are saved
 * @param {Iterable<string>} [lockedIds]  parts a chosen DeFormer would make
 *   but this computer cannot run it for (GET /api/config "locked_stems"). A
 *   member of a group that only DeFormer makes is listed with `locked: true`
 *   and is never part of the group's `stems`, so nothing can select it.
 */
export function groupsFor(row, activeIds, nativeSaved = NATIVE_STEMS_SAVED, lockedIds = []) {
  const active = new Set(offeredStems(activeIds, nativeSaved));
  const locked = new Set(lockedIds);
  const isLocked = (m) => nativeSaved && m.deformerOnly && locked.has(m.id) && !active.has(m.id);
  const offered = (m) => (active.has(m.id) && (nativeSaved || !m.deformerOnly)) || isLocked(m);
  const out = [];
  for (const entry of row) {
    if (entry.modes) {
      if (!active.has(entry.stem)) continue;
      out.push({
        kind: "list", id: entry.id, labelKey: entry.labelKey, color: entry.color,
        stems: [entry.stem], members: [], modes: entry.modes,
      });
      continue;
    }
    if (!entry.members) {
      // A plain stem written straight into the row.
      if (offered(entry)) out.push({ kind: "single", id: entry.id, labelKey: entry.labelKey, color: entry.color });
      continue;
    }
    const members = entry.members.filter(offered);
    if (members.length === 0) continue;
    if (members.length === 1 && !isLocked(members[0])) {
      const { id, labelKey, color } = members[0];
      out.push({ kind: "single", id, labelKey, color });
      continue;
    }
    const perSection = new Map();
    for (const m of members) if (m.section) perSection.set(m.section, (perSection.get(m.section) ?? 0) + 1);
    const keepSections = [...perSection.values()].some((n) => n > 1);
    out.push({
      kind: "list", id: entry.id, labelKey: entry.labelKey, color: entry.color,
      stems: members.filter((m) => !isLocked(m)).map((m) => m.id),
      members: members.map((m) => {
        const { id, labelKey, color, section } = m;
        const out = keepSections && section ? { id, labelKey, color, section } : { id, labelKey, color };
        return isLocked(m) ? { ...out, locked: true } : out;
      }),
    });
  }
  return out;
}

/**
 * Whether a settings answer carries a field that decides the stem set the
 * server offers (GET /api/config: _stem_set): the model chosen per stem and
 * what it resolves to, the device, and everything DeFormer needs (its terms,
 * its folder, its memory limits and the catalog's "fits"). Answers about
 * anything else (transcription, the theme) leave the row alone.
 */
export function decidesStemSet(detail) {
  if (!detail || typeof detail !== "object") return false;
  return Object.keys(detail).some(
    (key) => key.startsWith("stem_model") || key.startsWith("deformer_") || key.startsWith("demucs_device"),
  );
}

// ─── The selection rules ─────────────────────────────────────────────────────
// Each takes the selection as a Set and returns a new one; none mutates it.

/** The stems a chip stands for: a group's, or a plain chip's own. */
export function stemIdsOf(group) {
  return group.kind === "single" ? [group.id] : group.stems;
}

/** Every stem the row offers, in row order. */
export function rowStemIds(groups) {
  return groups.flatMap(stemIdsOf);
}

/** All is lit only when every stem the row offers is selected. */
export function isAllOn(selected, ids) {
  return ids.length > 0 && ids.every((id) => selected.has(id));
}

/** "all", "some" or "none" of a chip's stems, with the count behind it. */
export function groupState(group, selected) {
  const ids = stemIdsOf(group);
  const on = ids.filter((id) => selected.has(id)).length;
  const state = on === 0 ? "none" : on === ids.length ? "all" : "some";
  return { state, on, total: ids.length };
}

/**
 * A press on a plain chip (or on Vocals). Filter-chip rules: from the
 * all-selected default a press means "only this one"; otherwise it switches
 * that stem, down to an empty row if that is what was asked for.
 */
export function pressStem(selected, id, ids) {
  if (isAllOn(selected, ids)) return new Set([id]);
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/**
 * A press on a list chip. From the all-selected default it means "only this
 * group", as a plain chip means "only this one". Otherwise a group that is all
 * on goes off, and one that is part on or off goes all on.
 */
export function pressGroup(selected, group, ids) {
  const stems = stemIdsOf(group);
  if (isAllOn(selected, ids)) return new Set(stems);
  const next = new Set(selected);
  if (groupState(group, selected).state === "all") for (const id of stems) next.delete(id);
  else for (const id of stems) next.add(id);
  return next;
}

/** A tick in a group's list: that one stem, and nothing else changes. */
export function toggleMember(selected, id) {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** All: from every stem on, none; from anything less, every stem. */
export function pressAll(selected, ids) {
  if (isAllOn(selected, ids)) return new Set();
  return new Set([...selected, ...ids]);
}

/**
 * A press on a mode in the Vocals list. The mode already in force while the
 * vocals are on switches them off (the mode is kept for next time); any other
 * press switches them on in that mode. `mode` in the answer is null when the
 * mode does not change.
 *
 * @param {Set<string>} selected
 * @param {string} mode  the mode pressed
 * @param {string} current  the mode in force (effectiveVocalSplitMode)
 */
export function pressMode(selected, mode, current) {
  const next = new Set(selected);
  if (selected.has("vocals") && current === mode) {
    next.delete("vocals");
    return { selected: next, mode: null };
  }
  next.add("vocals");
  return { selected: next, mode };
}

/**
 * Whether a chip press that switched the vocals on should set Combined: a
 * press that names no mode says nothing about how they should come out. Only
 * on the transition from off to on, so narrowing a selection down to Vocals
 * leaves the mode alone.
 */
export function takesCombined(before, after) {
  return !before.has("vocals") && after.has("vocals");
}

/**
 * What the chip's badge says: `{text: "3/5"}` for a part-lit group,
 * `{key}` for Vocals in a mode with a badge (Lead + Backing), or null.
 */
export function badgeFor(group, selected, mode) {
  if (group.modes) {
    if (!selected.has(group.stems[0])) return null;
    const m = group.modes.find((x) => x.id === mode);
    return m?.badgeKey ? { key: m.badgeKey } : null;
  }
  if (group.kind !== "list") return null;
  const { state, on, total } = groupState(group, selected);
  return state === "some" ? { text: `${on}/${total}` } : null;
}

/**
 * The line at the top of a list, as an i18n key and its values: "Strings: 3
 * of 5", "Vocals: Lead + Backing", or "Vocals: off". `modeKey` names the mode
 * label to put in {mode}.
 */
export function listHead(group, selected, mode) {
  if (group.modes) {
    if (!selected.has(group.stems[0])) return { key: "extract.list.off", vars: {} };
    const m = group.modes.find((x) => x.id === mode) ?? group.modes[0];
    return { key: "extract.list.mode", vars: {}, modeKey: m.labelKey };
  }
  const { on, total } = groupState(group, selected);
  return { key: "extract.list.count", vars: { on, total } };
}

/** Whether a mode item is ticked: the mode in force, while the vocals are on. */
export function modeChecked(selected, mode, current) {
  return selected.has("vocals") && mode === current;
}
