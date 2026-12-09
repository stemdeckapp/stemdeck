// The Studio provider: what a controller can drive in the Studio (#1152).
//
//   studio.lane.<lane>.volume   absolute, relative   setLaneVolume (mixer.js)
//   studio.lane.<lane>.mute     toggle, momentary    toggleStemMute
//   studio.lane.<lane>.solo     toggle, momentary    toggleStemSolo
//   studio.transport.play       trigger (play or pause)   togglePlayPause (transport.js)
//   studio.transport.stop       trigger              stopTransport
//   studio.transport.back       trigger, 5 s         setPlayheadTime
//   studio.transport.forward    trigger, 5 s         setPlayheadTime
//   studio.transport.seek       relative, step seconds (0.5 by default)
//   studio.transport.loop       toggle               toggleLoop
//
// <lane> is the instrument name (decision D3), so a fader means the same
// instrument in every song; a song without that lane leaves the binding
// inactive. Every target calls the same public function the on-screen control
// calls, so the screen, the audio and the saved mix stay in step; the only
// change to a control is its data-ctl-target attribute, for Learn.
//
// The mute light is lit when the lane is muted (decision D4), as on a DAW
// controller, the opposite of the on-screen M, which is lit while audible.

import { setLaneVolume, toggleStemMute, toggleStemSolo } from "../mixer.js";
import { setPlayheadTime, stopTransport, toggleLoop, togglePlayPause, transport } from "../transport.js";
import { LANE_VOLUME_MAX, STEM_DISPLAY } from "../constants.js";
import { loopEnabled, mixerEl, mixerState } from "../state.js";
import { t } from "../i18n.js";
import { gainFromNormalized, normalizedFromGain } from "./bindings.js";
import { elementUsable, registerProvider } from "./targets.js";

/** Lane names a target id may carry (target ids are `[a-zA-Z0-9_-]` per part). */
export const LANE_NAME_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const JUMP_SECONDS = 5;
const SEEK_STEP_SECONDS = 0.5;
/** A relative binding on a lane fader: one detent is this much of its travel. */
const VOLUME_STEP = 1 / 64;
const SOUND_NOTE_MS = 6000;

export const laneTargetId = (lane, what) => `studio.lane.${lane}.${what}`;

function laneRow(lane) {
  if (!mixerEl) return null;
  return mixerEl.querySelector(`.mx-row[data-stem="${CSS.escape(lane)}"]`);
}

function laneName(lane) {
  return STEM_DISPLAY[lane] || lane;
}

function isPlaying() {
  const tx = transport();
  return Boolean(tx?.isPlaying?.());
}

/**
 * Play from a controller: a MIDI message is not a user gesture to the
 * browser, so a page nobody has clicked yet may not be allowed to start
 * sound. When the audio stays suspended, say what to do.
 */
function playFromController() {
  togglePlayPause();
  const ctx = transport()?.audioContext;
  if (!ctx) return;
  setTimeout(() => {
    if (ctx.state === "suspended") showControllerNote(t("controllers.clickToAllowSound"));
  }, 300);
}

let noteTimer = null;
/** A short spoken and shown note next to the controller indicator. */
export function showControllerNote(text) {
  const el = document.getElementById("ctl-note");
  if (!el) return;
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    el.classList.add("hidden");
    el.textContent = "";
  }, SOUND_NOTE_MS);
}

function laneTargets(lane) {
  const state = () => mixerState[lane];
  const row = () => laneRow(lane);
  const usable = (sel) => () => {
    const r = row();
    if (!r || !state()) return false;
    return elementUsable(sel ? r.querySelector(sel) : r);
  };
  const volume = {
    id: laneTargetId(lane, "volume"),
    scope: "studio",
    kinds: ["absolute", "relative"],
    label: () => t("controllers.target.laneVolume", { name: laneName(lane) }),
    get: (bits = 7) => normalizedFromGain(state()?.volume ?? 1, bits, LANE_VOLUME_MAX),
    set: (n, bits = 7) => setLaneVolume(lane, gainFromNormalized(n, bits, LANE_VOLUME_MAX)),
    step: (amount) => {
      const n = Math.max(0, Math.min(1, volume.get(7) + amount));
      setLaneVolume(lane, gainFromNormalized(n, 7, LANE_VOLUME_MAX));
    },
    defaultStep: VOLUME_STEP,
    element: () => row()?.querySelector(".lane-knob") || null,
    available: usable(".lane-knob"),
  };
  const toggleTarget = (what, key, flip, sel) => ({
    id: laneTargetId(lane, what),
    scope: "studio",
    kinds: ["toggle", "momentary"],
    label: () => t(`controllers.target.lane${what[0].toUpperCase()}${what.slice(1)}`, { name: laneName(lane) }),
    get: () => Boolean(state()?.[key]),
    toggle: () => flip(lane),
    setOn: (on) => {
      if (Boolean(state()?.[key]) !== Boolean(on)) flip(lane);
    },
    element: () => row()?.querySelector(sel) || null,
    available: usable(sel),
  });
  return [
    volume,
    toggleTarget("mute", "muted", toggleStemMute, ".mx-btn.mute"),
    toggleTarget("solo", "soloed", toggleStemSolo, ".mx-btn.solo"),
  ];
}

function byId(id) {
  return () => document.getElementById(id);
}

function transportTargets() {
  const songOpen = () => Boolean(transport());
  const usableEl = (get) => () => songOpen() && elementUsable(get());
  const jump = (dir) => () => {
    const tx = transport();
    if (tx) setPlayheadTime(tx.getCurrentTime() + dir * JUMP_SECONDS);
  };
  return [
    {
      id: "studio.transport.play",
      scope: "studio",
      kinds: ["trigger"],
      label: () => t("controllers.target.play"),
      get: () => isPlaying(),
      fire: playFromController,
      element: byId("t-play"),
      available: usableEl(byId("t-play")),
    },
    {
      id: "studio.transport.stop",
      scope: "studio",
      kinds: ["trigger"],
      label: () => t("controllers.target.stop"),
      get: () => songOpen() && !isPlaying(),
      fire: () => stopTransport(),
      element: byId("t-stop"),
      available: usableEl(byId("t-stop")),
    },
    {
      id: "studio.transport.back",
      scope: "studio",
      kinds: ["trigger"],
      seek: true,
      label: () => t("controllers.target.back"),
      get: () => false,
      fire: jump(-1),
      // No on-screen button: Learn offers it in its pill.
      element: () => null,
      available: songOpen,
    },
    {
      id: "studio.transport.forward",
      scope: "studio",
      kinds: ["trigger"],
      seek: true,
      label: () => t("controllers.target.forward"),
      get: () => false,
      fire: jump(1),
      element: () => null,
      available: songOpen,
    },
    {
      id: "studio.transport.seek",
      scope: "studio",
      kinds: ["relative"],
      seek: true,
      label: () => t("controllers.target.seek"),
      get: () => 0,
      step: (seconds) => {
        const tx = transport();
        if (tx) setPlayheadTime(tx.getCurrentTime() + seconds);
      },
      defaultStep: SEEK_STEP_SECONDS,
      element: byId("footer-time-elapsed"),
      available: usableEl(byId("footer-time-elapsed")),
    },
    {
      id: "studio.transport.loop",
      scope: "studio",
      kinds: ["toggle"],
      label: () => t("controllers.target.loop"),
      get: () => Boolean(loopEnabled),
      toggle: () => toggleLoop(),
      setOn: (on) => {
        if (Boolean(loopEnabled) !== Boolean(on)) toggleLoop();
      },
      element: byId("t-loop"),
      available: usableEl(byId("t-loop")),
    },
  ];
}

function lanes() {
  if (!mixerEl) return [];
  return [...mixerEl.querySelectorAll(".mx-row[data-stem]")]
    .map((r) => r.dataset.stem)
    .filter((name) => LANE_NAME_RE.test(name) && mixerState[name]);
}

function list() {
  return [...lanes().flatMap(laneTargets), ...transportTargets()];
}

function resolve(id) {
  const lane = /^studio\.lane\.([a-zA-Z0-9_-]{1,40})\.(volume|mute|solo)$/.exec(id);
  if (lane) {
    if (!mixerState[lane[1]] || !laneRow(lane[1])) return null;
    return laneTargets(lane[1]).find((x) => x.id === id) || null;
  }
  return transportTargets().find((x) => x.id === id) || null;
}

/** A label for a target id even when the open song does not have it. */
export function targetLabel(id) {
  const target = resolve(id);
  if (target) return target.label();
  const lane = /^studio\.lane\.([a-zA-Z0-9_-]{1,40})\.(volume|mute|solo)$/.exec(id);
  if (lane) {
    const what = lane[2];
    return t(`controllers.target.lane${what[0].toUpperCase()}${what.slice(1)}`, { name: laneName(lane[1]) });
  }
  return null;
}

/**
 * Paint pickup's ghost marker on a lane fader: a thin line at the hardware's
 * position, with an arrow toward the software value, while the binding has not
 * picked the value up yet. `ghosts` is [{ lane, hw, bits }].
 */
export function paintGhosts(ghosts) {
  if (!mixerEl) return;
  const want = new Map();
  for (const g of ghosts) want.set(g.lane, g);
  for (const knob of mixerEl.querySelectorAll(".lane-knob[data-ctl-target]")) {
    const lane = knob.dataset.stem;
    const g = lane ? want.get(lane) : null;
    if (!g) {
      if (knob.classList.contains("ctl-ghost")) {
        knob.classList.remove("ctl-ghost", "ctl-ghost-up", "ctl-ghost-down");
        knob.style.removeProperty("--ctl-ghost");
      }
      continue;
    }
    const at = gainFromNormalized(g.hw, g.bits, LANE_VOLUME_MAX) / LANE_VOLUME_MAX;
    const sw = (mixerState[lane]?.volume ?? 1) / LANE_VOLUME_MAX;
    knob.style.setProperty("--ctl-ghost", String(Math.max(0, Math.min(1, at))));
    knob.classList.add("ctl-ghost");
    knob.classList.toggle("ctl-ghost-up", sw > at);
    knob.classList.toggle("ctl-ghost-down", sw <= at);
  }
}

export function registerStudioTargets() {
  registerProvider({
    scope: "studio",
    // The Studio is the provider's view whenever a song is open; Karaoke,
    // Performance, dialogs and the Guide are the focus rule's (appFocus.js).
    active: () => Boolean(transport()),
    list,
    resolve,
  });
}

/**
 * The ghost markers pickup needs now: every lane volume binding of a
 * switched-on device that has not picked its value up yet.
 */
export function studioGhosts(hub) {
  const out = [];
  for (const device of Object.values(hub.store.document.devices || {})) {
    if (!device.enabled) continue;
    for (const b of device.bindings || []) {
      const lane = /^studio\.lane\.([a-zA-Z0-9_-]{1,40})\.volume$/.exec(b.target);
      if (!lane || b.takeover !== "pickup") continue;
      const hw = hub.ghost(b.id);
      if (hw !== null) out.push({ lane: lane[1], hw, bits: b.source?.bits === 14 ? 14 : 7 });
    }
  }
  return out;
}
