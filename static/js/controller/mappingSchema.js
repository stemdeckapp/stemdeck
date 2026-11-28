// The controller mapping document, schema version 1 (#1149, #1150). Pure; tests
// in tests/js/controller-mapping-schema.test.mjs. app/core/controllers.py
// enforces the same rules on the server; a change here is a change there.
//
// Stored as DATA_DIR/controllers.json through /api/controllers:
//   { schema: "stemdeck.controllers", version: 1, revision, devices: {id: device}, prefs }
// Rules that keep a person's mappings safe:
// - A document with a version above KNOWN_VERSION was written by a newer
//   StemDeck. It is read-only here: bindings work, nothing is edited, and the
//   server refuses to have it written by this build. A downgrade must never
//   strip fields it does not understand (risk R2).
// - Unknown fields are kept, everywhere. Validation checks the shape and the
//   limits; a value this build does not know (a binding type, an encoding, a
//   button mode a newer phase adds) is kept and the binding does nothing
//   here (bindings.bindingUsable).
// - Ids are random, never derived from names, so renaming breaks nothing.

export const SCHEMA = "stemdeck.controllers";
export const EXPORT_SCHEMA = "stemdeck.controller-mapping";
export const KNOWN_VERSION = 1;

export const LIMITS = Object.freeze({
  documentBytes: 512 * 1024,
  devices: 64,
  bindingsPerDevice: 1024,
  string: 200,
  portId: 512,
  seenIdsPerPlatform: 8,
  platforms: 8,
  step: 3600,
  feedbackValues: 32,
});

export const DEVICE_ID_RE = /^d_[a-z0-9]{6,12}$/;
export const BINDING_ID_RE = /^b_[a-z0-9]{6,12}$/;
export const TARGET_RE = /^[a-z0-9]+(\.[a-zA-Z0-9_-]+){1,6}$/;
export const TARGET_MAX = 120;
// An enum value as stored: known now, or added by a later phase.
const WORD_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PLATFORM_RE = /^[a-z0-9]{1,16}$/;

/** A random id: prefix plus 8 base-36 characters. `random` is injectable for tests. */
export function newId(prefix, random = Math.random) {
  let s = "";
  for (let i = 0; i < 8; i += 1) s += Math.floor(random() * 36).toString(36);
  return `${prefix}_${s}`;
}

export function emptyDocument() {
  return { schema: SCHEMA, version: KNOWN_VERSION, revision: 0, devices: {}, prefs: {} };
}

/** Bytes of the document as the server stores it (UTF-8 JSON). */
export function documentBytes(doc) {
  return new TextEncoder().encode(JSON.stringify(doc)).length;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isStr = (v, max = LIMITS.string) => typeof v === "string" && v.length <= max;

function checkSource(s, at, errors) {
  if (!isObj(s)) return errors.push(`${at}.source: not an object`);
  if (!isStr(s.type, 32) || !WORD_RE.test(s.type)) errors.push(`${at}.source.type: invalid`);
  if (!isInt(s.channel, 0, 15)) errors.push(`${at}.source.channel: 0 to 15`);
  if (s.number !== null && s.number !== undefined && !isInt(s.number, 0, 16383)) {
    errors.push(`${at}.source.number: 0 to 16383 or null`);
  }
  if (s.type === "cc" || s.type === "note" || s.type === "polyat") {
    if (!isInt(s.number, 0, 127)) errors.push(`${at}.source.number: 0 to 127`);
  }
  if (s.type === "cc14" && !isInt(s.number, 0, 31)) errors.push(`${at}.source.number: 0 to 31`);
  if (s.bits !== 7 && s.bits !== 14) errors.push(`${at}.source.bits: 7 or 14`);
  if (!isStr(s.encoding, 32) || !WORD_RE.test(s.encoding)) errors.push(`${at}.source.encoding: invalid`);
}

function checkFeedback(f, at, errors) {
  if (f === null || f === undefined) return;
  if (!isObj(f)) return errors.push(`${at}.feedback: not an object`);
  if (!isStr(f.type, 32) || !WORD_RE.test(f.type)) errors.push(`${at}.feedback.type: invalid`);
  if (f.channel !== undefined && !isInt(f.channel, 0, 15)) errors.push(`${at}.feedback.channel: 0 to 15`);
  for (const k of ["number", "on", "off"]) {
    if (f[k] !== undefined && f[k] !== null && !isInt(f[k], 0, 127)) errors.push(`${at}.feedback.${k}: 0 to 127`);
  }
  if (f.values !== undefined) {
    if (!isObj(f.values) || Object.keys(f.values).length > LIMITS.feedbackValues) {
      errors.push(`${at}.feedback.values: at most ${LIMITS.feedbackValues}`);
    } else {
      for (const [k, v] of Object.entries(f.values)) {
        if (!isStr(k, 32) || !isInt(v, 0, 127)) errors.push(`${at}.feedback.values: 0 to 127`);
      }
    }
  }
}

function checkBinding(b, at, errors) {
  if (!isObj(b)) return errors.push(`${at}: not an object`);
  if (!isStr(b.id, 20) || !BINDING_ID_RE.test(b.id)) errors.push(`${at}.id: invalid`);
  if (!isStr(b.scope, 32) || !WORD_RE.test(b.scope)) errors.push(`${at}.scope: invalid`);
  if (b.layer !== undefined && (!isStr(b.layer, 32) || !WORD_RE.test(b.layer))) errors.push(`${at}.layer: invalid`);
  if (!isStr(b.target, TARGET_MAX) || !TARGET_RE.test(b.target)) errors.push(`${at}.target: invalid`);
  checkSource(b.source, at, errors);
  if (b.button !== null && b.button !== undefined) {
    if (!isObj(b.button) || !isStr(b.button.mode, 32) || !WORD_RE.test(b.button.mode)) {
      errors.push(`${at}.button: invalid`);
    }
  }
  if (b.takeover !== null && b.takeover !== undefined && (!isStr(b.takeover, 32) || !WORD_RE.test(b.takeover))) {
    errors.push(`${at}.takeover: invalid`);
  }
  if (b.invert !== undefined && typeof b.invert !== "boolean") errors.push(`${at}.invert: boolean`);
  if (b.range !== null && b.range !== undefined) {
    const r = b.range;
    if (!Array.isArray(r) || r.length !== 2 || !r.every((x) => Number.isFinite(x) && x >= 0 && x <= 1)) {
      errors.push(`${at}.range: two numbers 0 to 1`);
    }
  }
  if (b.step !== null && b.step !== undefined && !(Number.isFinite(b.step) && Math.abs(b.step) <= LIMITS.step)) {
    errors.push(`${at}.step: a finite number between -${LIMITS.step} and ${LIMITS.step}`);
  }
  checkFeedback(b.feedback, at, errors);
}

function checkDevice(d, at, errors) {
  if (!isObj(d)) return errors.push(`${at}: not an object`);
  if (!isStr(d.name) || !d.name.trim()) errors.push(`${at}.name: 1 to ${LIMITS.string} characters`);
  const m = d.match;
  if (!isObj(m)) {
    errors.push(`${at}.match: not an object`);
  } else {
    if (!isStr(m.name)) errors.push(`${at}.match.name: at most ${LIMITS.string} characters`);
    if (m.manufacturer !== null && m.manufacturer !== undefined && !isStr(m.manufacturer)) {
      errors.push(`${at}.match.manufacturer: at most ${LIMITS.string} characters`);
    }
    if (m.ordinal !== undefined && !isInt(m.ordinal, 1, LIMITS.devices)) errors.push(`${at}.match.ordinal: 1 to ${LIMITS.devices}`);
    if (m.seenIds !== undefined) {
      if (!isObj(m.seenIds) || Object.keys(m.seenIds).length > LIMITS.platforms) {
        errors.push(`${at}.match.seenIds: at most ${LIMITS.platforms} platforms`);
      } else {
        for (const [p, ids] of Object.entries(m.seenIds)) {
          if (!PLATFORM_RE.test(p) || !Array.isArray(ids) || ids.length > LIMITS.seenIdsPerPlatform
            || !ids.every((id) => isStr(id, LIMITS.portId))) {
            errors.push(`${at}.match.seenIds.${p.slice(0, 16)}: at most ${LIMITS.seenIdsPerPlatform} ids`);
          }
        }
      }
    }
  }
  if (typeof d.enabled !== "boolean") errors.push(`${at}.enabled: boolean`);
  if (d.output !== undefined) {
    const o = d.output;
    if (!isObj(o) || !isStr(o.mode, 32) || !WORD_RE.test(o.mode)
      || (o.name !== null && o.name !== undefined && !isStr(o.name))) {
      errors.push(`${at}.output: invalid`);
    }
  }
  if (!Array.isArray(d.bindings)) return errors.push(`${at}.bindings: a list`);
  if (d.bindings.length > LIMITS.bindingsPerDevice) {
    errors.push(`${at}.bindings: at most ${LIMITS.bindingsPerDevice}`);
    return undefined;
  }
  const ids = new Set();
  d.bindings.forEach((b, i) => {
    checkBinding(b, `${at}.bindings[${i}]`, errors);
    if (isObj(b) && typeof b.id === "string") {
      if (ids.has(b.id)) errors.push(`${at}.bindings[${i}].id: duplicate`);
      ids.add(b.id);
    }
  });
  return undefined;
}

/**
 * Check a stored document. Returns { ok, errors, readOnly }. A newer version
 * is checked only at the top level and reported read-only, since its inner
 * shape is the newer build's business.
 */
export function validateDocument(doc) {
  const errors = [];
  if (!isObj(doc)) return { ok: false, errors: ["document: not an object"], readOnly: false };
  if (doc.schema !== SCHEMA) errors.push("schema: not a controller document");
  if (!isInt(doc.version, 1, 1_000_000)) errors.push("version: a whole number from 1");
  if (!isInt(doc.revision, 0, Number.MAX_SAFE_INTEGER)) errors.push("revision: a whole number from 0");
  const readOnly = Number.isInteger(doc.version) && doc.version > KNOWN_VERSION;
  if (!isObj(doc.devices)) {
    errors.push("devices: not an object");
  } else if (!readOnly) {
    const entries = Object.entries(doc.devices);
    if (entries.length > LIMITS.devices) errors.push(`devices: at most ${LIMITS.devices}`);
    else for (const [id, d] of entries) {
      if (!DEVICE_ID_RE.test(id)) errors.push(`devices.${id.slice(0, 20)}: invalid id`);
      checkDevice(d, `devices.${id.slice(0, 20)}`, errors);
    }
  }
  if (doc.prefs !== undefined && !isObj(doc.prefs)) errors.push("prefs: not an object");
  if (!errors.length && documentBytes(doc) > LIMITS.documentBytes) errors.push("document: larger than 512 KiB");
  return { ok: errors.length === 0, errors, readOnly };
}

/** True when this build may only read the document (written by a newer StemDeck). */
export function isReadOnly(doc) {
  return Number.isInteger(doc?.version) && doc.version > KNOWN_VERSION;
}

// Version N to N + 1 steps, applied in memory on load. Version 1 is the first;
// the table is where version 2 adds its step. Each takes and returns a copy.
export const MIGRATIONS = Object.freeze({});

/** A copy of the document at KNOWN_VERSION, or the document unchanged when it is newer. */
export function migrate(doc, migrations = MIGRATIONS) {
  let out = structuredClone(doc);
  if (isReadOnly(out)) return out;
  while (out.version < KNOWN_VERSION) {
    const step = migrations[out.version];
    if (!step) throw new Error(`no migration from version ${out.version}`);
    out = step(out);
  }
  return out;
}

// --- Operations ------------------------------------------------------------
//
// Every edit is an operation applied to the last loaded document. On a 409 the
// store reloads and applies the same operation again, so two editors never
// overwrite each other's change (risk R3). Each returns a new document and
// leaves the input alone; an operation that no longer applies (its device was
// removed meanwhile) returns the document unchanged.

function deviceOf(doc, id) {
  return isObj(doc.devices) && Object.hasOwn(doc.devices, id) ? doc.devices[id] : null;
}

export function applyOperation(doc, op) {
  const out = structuredClone(doc);
  const dev = op.device ? deviceOf(out, op.device) : null;
  switch (op.op) {
    case "addDevice": {
      if (deviceOf(out, op.id)) return out;
      out.devices[op.id] = structuredClone(op.value);
      return out;
    }
    case "removeDevice":
      if (dev) delete out.devices[op.device];
      return out;
    case "setDeviceEnabled":
      if (dev) dev.enabled = Boolean(op.enabled);
      return out;
    case "setDeviceOutput":
      if (dev) dev.output = { ...(dev.output || {}), ...structuredClone(op.output) };
      return out;
    case "setMatch":
      if (dev) dev.match = { ...(dev.match || {}), ...structuredClone(op.match) };
      return out;
    case "addBinding":
      if (dev && !dev.bindings.some((b) => b.id === op.binding.id)) dev.bindings.push(structuredClone(op.binding));
      return out;
    case "removeBinding":
      if (dev) dev.bindings = dev.bindings.filter((b) => b.id !== op.binding);
      return out;
    case "updateBinding":
      if (dev) {
        const b = dev.bindings.find((x) => x.id === op.binding);
        if (b) Object.assign(b, structuredClone(op.changes));
      }
      return out;
    case "moveBinding": {
      // Learn's "Move it here": the bindings named in `remove` go, the new one comes.
      if (!dev) return out;
      const drop = new Set(op.remove || []);
      dev.bindings = dev.bindings.filter((b) => !drop.has(b.id));
      if (!dev.bindings.some((b) => b.id === op.binding.id)) dev.bindings.push(structuredClone(op.binding));
      return out;
    }
    case "setBindings":
      // Learn's Undo: the device's bindings exactly as they were.
      if (dev) dev.bindings = structuredClone(op.bindings);
      return out;
    case "removeAllBindings":
      for (const d of Object.values(out.devices)) {
        if (op.device == null || d === dev) d.bindings = [];
      }
      return out;
    case "replaceDevices":
      // An import: the whole devices object as planned by applyImport.
      out.devices = structuredClone(op.devices);
      return out;
    default:
      throw new Error(`unknown operation ${op.op}`);
  }
}

// --- Export and import -----------------------------------------------------

/**
 * The export file for one device or every device: no device ids, no
 * revision, no port ids and no ordinal, which all belong to one machine, and
 * no binding ids, which import gives out fresh.
 */
export function exportDocument(doc, deviceId = "all", exportedBy = "StemDeck") {
  const ids = deviceId === "all" ? Object.keys(doc.devices || {}) : [deviceId];
  const devices = [];
  for (const id of ids) {
    const d = deviceOf(doc, id);
    if (!d) continue;
    const copy = structuredClone(d);
    const match = { ...(copy.match || {}) };
    delete match.seenIds;
    delete match.ordinal;
    copy.match = match;
    delete copy.enabled;
    copy.bindings = (copy.bindings || []).map((b) => {
      const { id: _drop, ...rest } = b;
      return rest;
    });
    devices.push(copy);
  }
  return { schema: EXPORT_SCHEMA, version: KNOWN_VERSION, exportedBy, devices };
}

/**
 * Read an export file's text. The caller has already refused a file above
 * LIMITS.documentBytes before reading it. Returns { ok, file, error }.
 */
export function parseImport(text, random = Math.random) {
  let file;
  try {
    file = JSON.parse(text);
  } catch {
    return { ok: false, error: "notJson" };
  }
  if (!isObj(file) || file.schema !== EXPORT_SCHEMA) return { ok: false, error: "notMapping" };
  if (!isInt(file.version, 1, 1_000_000)) return { ok: false, error: "notMapping" };
  if (file.version > KNOWN_VERSION) return { ok: false, error: "newer" };
  if (!Array.isArray(file.devices) || !file.devices.length || file.devices.length > LIMITS.devices) {
    return { ok: false, error: "invalid" };
  }
  // Give each device and binding the fields a stored one has, then check it
  // with the stored document's own rules.
  const devices = file.devices.map((d) => {
    const copy = isObj(d) ? structuredClone(d) : {};
    copy.enabled = false;
    copy.match = { ...(isObj(copy.match) ? copy.match : {}), seenIds: {} };
    if (!isStr(copy.match.name) || !copy.match.name) copy.match.name = copy.name;
    copy.bindings = Array.isArray(copy.bindings)
      ? copy.bindings.map((b) => (isObj(b) ? { ...b, id: newId("b", random) } : b))
      : copy.bindings;
    return copy;
  });
  const errors = [];
  devices.forEach((d, i) => checkDevice(d, `devices[${i}]`, errors));
  if (errors.length) return { ok: false, error: "invalid", details: errors };
  return { ok: true, file: { ...file, devices } };
}

/** The saved device ids each imported device shares a name with: the person chooses for those. */
export function planImport(doc, file, keyOf) {
  return file.devices.map((d) => {
    const key = keyOf(d.match?.name ?? d.name);
    const same = Object.entries(doc.devices || {})
      .filter(([, s]) => keyOf(s.match?.name ?? s.name) === key)
      .map(([id]) => id);
    return { name: d.name, existing: same };
  });
}

/**
 * The devices object after an import. `choices[i]` for imported device i is
 *   "replace"    its bindings replace those of `target[i]`
 *   "add"        its bindings are added to `target[i]`; one on a message that
 *                already has a binding in that scope and layer is left out
 *                and listed in `conflicts`, so nothing fires twice unasked
 *   "keep-both"  it becomes a new device (off)
 * Returns { devices, conflicts: [{ device, binding }] }.
 */
export function applyImport(doc, file, choices, targets, keyOf, random = Math.random) {
  const devices = structuredClone(doc.devices || {});
  const conflicts = [];
  const msgKey = (b) => `${b.scope}|${b.layer ?? "base"}|${b.source?.type}:${b.source?.channel}:${b.source?.number ?? "-"}`;
  file.devices.forEach((d, i) => {
    const choice = choices[i] || "keep-both";
    const into = targets?.[i] && devices[targets[i]] ? devices[targets[i]] : null;
    if (choice === "replace" && into) {
      into.bindings = structuredClone(d.bindings);
      if (d.output) into.output = structuredClone(d.output);
      return;
    }
    if (choice === "add" && into) {
      const taken = new Set(into.bindings.map(msgKey));
      for (const b of d.bindings) {
        if (taken.has(msgKey(b))) {
          conflicts.push({ device: targets[i], binding: b });
          continue;
        }
        into.bindings.push(structuredClone(b));
        taken.add(msgKey(b));
      }
      return;
    }
    let id = newId("d", random);
    while (devices[id]) id = newId("d", random);
    const sameName = Object.values(devices).filter((s) => keyOf(s.match?.name ?? s.name) === keyOf(d.match?.name ?? d.name));
    const ordinal = sameName.reduce((m, s) => Math.max(m, Number(s.match?.ordinal) || 1), 0) + 1;
    devices[id] = { ...structuredClone(d), enabled: false, match: { ...d.match, ordinal, seenIds: {} } };
  });
  return { devices, conflicts };
}
