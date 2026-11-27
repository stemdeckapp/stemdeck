// Helpers for the MIDI controller specs (#1147). Not a spec.
//
// Mappings live on the server (DATA_DIR/controllers.json, one per e2e run), so
// every spec seeds what it needs and puts an empty document back afterwards.

export const PORT_IN = "in-nano";
export const PORT_OUT = "out-nano";
export const DEVICE = { id: PORT_IN, name: "nanoKONTROL2", manufacturer: "KORG INC.", output: PORT_OUT };
export const DEVICE_ID = "d_e2e000";

let seq = 0;
export function binding(target, source, extra = {}) {
  seq += 1;
  return {
    id: `b_e2e${String(seq).padStart(5, "0")}`,
    scope: "studio",
    layer: "base",
    target,
    source: { bits: 7, encoding: "absolute", ...source },
    button: null,
    takeover: null,
    invert: false,
    range: null,
    step: null,
    feedback: null,
    ...extra,
  };
}

export const button = (target, number, mode = "toggle-on-press", extra = {}) =>
  binding(target, { type: "note", channel: 0, number, encoding: "button" }, { button: { mode }, ...extra });

export function deviceDoc(bindings, { enabled = true, name = "nanoKONTROL2", seenIds = { webmidi: [PORT_IN] }, id = DEVICE_ID, more = {} } = {}) {
  return {
    [id]: {
      name,
      match: { name, manufacturer: "KORG INC.", ordinal: 1, seenIds },
      enabled,
      output: { mode: "auto", name: null },
      bindings,
    },
    ...more,
  };
}

async function putDevices(request, devices) {
  const cur = await (await request.get("/api/controllers")).json();
  const document = { schema: "stemdeck.controllers", version: 1, revision: cur.document.revision, devices, prefs: {} };
  const r = await request.put("/api/controllers", { data: { baseRevision: cur.document.revision, document } });
  if (!r.ok()) throw new Error(`seeding controllers failed: ${r.status()} ${await r.text()}`);
}

export const seedControllers = (request, devices) => putDevices(request, devices);
export const resetControllers = (request) => putDevices(request, {});

export async function storedControllers(request) {
  return (await (await request.get("/api/controllers")).json()).document;
}

/** The device sends a message; returns how many handlers received it. */
export const send = (page, bytes, port = PORT_IN) =>
  page.evaluate(([p, b]) => window.__midi.send(p, b), [port, bytes]);

/** Wait until the hub has the saved device open. */
export async function waitConnected(page, deviceId = DEVICE_ID) {
  await page.waitForFunction(async (id) => {
    const { getHub } = await import("/js/controller/controllerHub.js");
    return getHub().state().devices.find((d) => d.deviceId === id)?.connected === true;
  }, deviceId, { timeout: 10_000 });
}

export const lane = (page, name) =>
  page.evaluate(async (n) => {
    const { mixerState } = await import("/js/state.js");
    return { ...mixerState[n] };
  }, name);
