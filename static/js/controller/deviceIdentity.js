// Which saved device a live port is (#1149). Pure; tests in
// tests/js/controller-identity.test.mjs.
//
// The problem: ALSA renumbers ports on every replug, WinMM ids follow the USB
// socket, Web MIDI ids are only "SHOULD" be stable, and two identical
// controllers share one name. A mapping must follow the device, and must never
// silently land on the wrong one (risk S2).
//
// Platforms, as the sources name them: "winmm", "coremidi", "alsa" (the
// desktop bridge) and "webmidi" (a browser).

/** WinMM cuts device names at this many characters, so names compare on this prefix. */
export const WINMM_NAME_LIMIT = 31;
/** Port ids kept per platform per device, newest first. */
export const SEEN_IDS_LIMIT = 8;

/**
 * A port name as people read it:
 * - WinMM and Web MIDI (Chrome on Windows uses the same names): a leading
 *   "2- " is dropped, which is how Windows names a second identical device;
 * - ALSA (midir names a port "<client>:<port> <client:port>"): the trailing
 *   " 20:0" numbers are dropped, since they change on every replug;
 * - all: trimmed, whitespace collapsed, Unicode NFC. Case is kept for display.
 */
export function normalizeName(raw, platform) {
  let name = String(raw ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (platform === "winmm" || platform === "webmidi") {
    name = name.replace(/^\d+- /, "");
  }
  if (platform === "alsa") {
    name = name.replace(/ \d+:\d+$/, "");
  }
  return name.trim();
}

/** What two names are compared on: case-insensitive, on WinMM's 31-character prefix. */
export function compareKey(name) {
  return String(name ?? "").normalize("NFC").replace(/\s+/g, " ").trim()
    .slice(0, WINMM_NAME_LIMIT).toLowerCase();
}

function sameManufacturer(a, b) {
  // Compared only when both sides know one: midir gives no manufacturer.
  if (!a || !b) return true;
  return compareKey(a) === compareKey(b);
}

function seenIds(device, platform) {
  const ids = device?.match?.seenIds?.[platform];
  return Array.isArray(ids) ? ids : [];
}

/**
 * Match live input ports to saved devices. `ports` is [{id, name,
 * manufacturer?}], `devices` the document's devices object. Returns
 *   assigned   Map port id -> device id
 *   ambiguous  [{ key, name, portIds, deviceIds }]: identical devices that
 *              could not be told apart; none of their ports is matched until
 *              the person presses a button on one (assignByPress)
 *   unknown    [port id]: no saved device; listed as a new device, off
 * Rules, in order, stopping at the first that decides:
 *   1. the port's id is in a device's seenIds for this platform, only one
 *      device claims it, and the names agree (ALSA reuses "client:port"
 *      numbers for other devices, so an id alone is not proof);
 *   2. exactly one saved device and exactly one live port have this name;
 *   3. several share the name: ports rule 1 resolved stay matched; if any
 *      remain unresolved while a saved device of that name is unmatched,
 *      match none of them (ambiguous);
 *   4. otherwise the port is unknown.
 * The ordinal is never used to match: unplugging #1 would turn #2 into #1.
 */
export function matchPorts(ports, devices, platform) {
  const live = (ports || []).map((p) => ({
    ...p,
    display: normalizeName(p.name, platform),
    key: compareKey(normalizeName(p.name, platform)),
  }));
  const saved = Object.entries(devices || {}).map(([id, d]) => ({
    id,
    device: d,
    key: compareKey(d?.match?.name ?? d?.name),
    manufacturer: d?.match?.manufacturer ?? null,
  }));
  const assigned = new Map();
  const taken = new Set();

  // Rule 1.
  for (const port of live) {
    const claims = saved.filter((s) => seenIds(s.device, platform).includes(port.id)
      && s.key === port.key && sameManufacturer(s.manufacturer, port.manufacturer));
    if (claims.length === 1 && !taken.has(claims[0].id)) {
      assigned.set(port.id, claims[0].id);
      taken.add(claims[0].id);
    }
  }

  const ambiguous = [];
  const unknown = [];
  const groups = new Map();
  for (const port of live) {
    if (!groups.has(port.key)) groups.set(port.key, []);
    groups.get(port.key).push(port);
  }
  for (const [key, group] of groups) {
    const named = saved.filter((s) => s.key === key
      && group.some((p) => sameManufacturer(s.manufacturer, p.manufacturer)));
    const open = group.filter((p) => !assigned.has(p.id));
    if (!open.length) continue;
    const free = named.filter((s) => !taken.has(s.id));
    // Rule 2.
    if (named.length === 1 && group.length === 1 && free.length === 1) {
      assigned.set(open[0].id, free[0].id);
      taken.add(free[0].id);
      continue;
    }
    // Rule 3.
    if (free.length > 0) {
      ambiguous.push({
        key,
        name: group[0].display,
        portIds: open.map((p) => p.id),
        deviceIds: free.map((s) => s.id),
      });
      continue;
    }
    // Rule 4.
    for (const p of open) unknown.push(p.id);
  }
  return { assigned, ambiguous, unknown };
}

/**
 * Record a port id on a device, newest first, at most SEEN_IDS_LIMIT per
 * platform, so a WinMM device used in several USB sockets keeps working in all
 * of them. Returns a new match object; the device is not changed.
 */
export function withSeenId(match, platform, id) {
  const all = { ...(match?.seenIds || {}) };
  const list = Array.isArray(all[platform]) ? all[platform].filter((x) => x !== id) : [];
  all[platform] = [id, ...list].slice(0, SEEN_IDS_LIMIT);
  return { ...(match || {}), seenIds: all };
}

/** The label number for a new device of this name: one more than the highest saved. */
export function nextOrdinal(devices, name) {
  const key = compareKey(name);
  let max = 0;
  for (const d of Object.values(devices || {})) {
    if (compareKey(d?.match?.name ?? d?.name) === key) max = Math.max(max, Number(d?.match?.ordinal) || 1);
  }
  return max + 1;
}

/** An output port name with WinMM's "MIDIOUT2 (<name>)" form unwrapped. */
function outputName(raw, platform) {
  const name = normalizeName(raw, platform);
  const wrapped = /^MIDIOUT\d+ \((.*)\)$/i.exec(name);
  return wrapped ? wrapped[1].trim() : name;
}

/**
 * The output port for a device's lights. `output.mode`:
 *   auto   the output whose name equals the input's (WinMM's "MIDIOUT2 (...)"
 *          form accepted); zero or several candidates means no lights, and
 *          the pane shows a select
 *   none   no lights
 *   named  the output called `output.name`
 * Returns { portId, reason }: reason "ok", "none", "missing" or "ambiguous".
 */
export function pairOutput(inputPort, outputs, output, platform) {
  const mode = output?.mode ?? "auto";
  if (mode === "none") return { portId: null, reason: "none" };
  const want = mode === "named"
    ? compareKey(normalizeName(output?.name, platform))
    : compareKey(normalizeName(inputPort?.name, platform));
  if (!want) return { portId: null, reason: "missing" };
  const hits = (outputs || []).filter((o) => compareKey(outputName(o.name, platform)) === want);
  if (hits.length === 1) return { portId: hits[0].id, reason: "ok" };
  // Two identical units share one output name, and nothing ties an output to
  // its input reliably, so neither gets lights until one is chosen by name.
  return { portId: null, reason: hits.length ? "ambiguous" : "missing" };
}
