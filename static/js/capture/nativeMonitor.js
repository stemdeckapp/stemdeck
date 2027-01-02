// The desktop app's audio engine as the page uses it (#1451). The contract is
// at the top of desktop/src-tauri/src/audioengine/mod.rs.
//
// Three parts, each replaceable in a test, and the one engine the page shares
// (pageAudioEngine):
//   createAudioEngine    the Tauri commands and the message channel
//   createNativeMonitor  keeps the engine on what is wanted, one call at a time
//   createMonitorSwitch  plays either the browser's monitor or the engine's
//
// The page is a remote origin to Tauri and cannot listen to its events, so it
// hands a Channel to audio_engine_subscribe, as the MIDI bridge does
// (controller/sources/tauriMidiSource.js).
//
// Only what is heard goes through here, and the measuring of its delay.
// Recording, the latency test and the placing of takes stay in the browser, and
// nothing here writes the latency they use (latencyCalibration.js).

import { isDesktopApp } from "./captureDevices.js";
import {
  NATIVE_MONITOR_VISIBLE, bufferDelayMs, chooseMonitor, countDropouts, isBuiltInPair, largerBuffer, runDelay, shownDeviceName,
} from "./nativeMonitorModel.js";

function coded(code, message = code) {
  return Object.assign(new Error(message), { code });
}

/** The engine rejects with a code, or with "backend: <the driver's words>". */
function codeOf(err) {
  return err?.code || String(err?.message ?? err ?? "").split(":", 1)[0].trim();
}

/** The engine's commands. Every one rejects with an Error that has a `code`. */
export function createAudioEngine(tauri = window.__TAURI__) {
  const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
  let session = null;
  let connecting = null;
  let list = null;
  let backend = null;
  let onMessage = () => {};

  async function subscribe() {
    let status;
    try {
      status = await invoke("audio_engine_status");
    } catch (err) {
      console.warn("[monitor] the desktop app has no audio engine:", err);
      throw coded("unavailable");
    }
    backend = status?.backend ?? null;
    if (!status?.available) throw coded(status?.error === "driver-timeout" ? "driver-timeout" : "unavailable");
    const channel = new tauri.core.Channel();
    channel.onmessage = (m) => { if (m && typeof m === "object") onMessage(m); };
    try {
      session = await invoke("audio_engine_subscribe", { channel });
    } catch (err) {
      console.warn("[monitor] the audio engine did not start:", err);
      throw coded("unavailable");
    }
  }

  async function connect() {
    if (session !== null) return;
    connecting ??= subscribe().finally(() => { connecting = null; });
    await connecting;
  }

  async function call(cmd, args = {}) {
    try {
      return await invoke(cmd, { session, ...args });
    } catch (err) {
      const code = codeOf(err);
      if (code === "stale-session") session = null;
      throw coded(code, String(err?.message ?? err));
    }
  }

  const find = (id) => list?.devices.find((d) => d.id === id);

  /**
   * The devices, asked anew: {devices, sameDevice}. Loads every driver in
   * turn, so it can take seconds. While a run is on it is the last listing.
   */
  async function devices() {
    await connect();
    list = await call("audio_engine_list");
    return list;
  }

  /**
   * A command that opens the device. `wanted` is asked before it does, since
   * connecting and listing take time.
   */
  async function open(cmd, request, wanted) {
    for (let again = false; ; again = true) {
      await connect();
      // The engine opens only a device of its last listing.
      if (!list) await devices();
      if (!wanted()) throw coded("requested");
      if (isBuiltInPair(find(request.inputDevice), find(request.outputDevice))) throw coded("built-in");
      try {
        return await call(cmd, { request });
      } catch (err) {
        // The session ended, or the device came after the listing: ask once more.
        if (again || !["stale-session", "unknown-device"].includes(err.code)) throw err;
        list = null;
      }
    }
  }

  return {
    /** Why this computer cannot use the engine ("unavailable", "driver-timeout"), or null. Loads no driver. */
    async trouble() {
      try {
        await connect();
        return null;
      } catch (err) {
        return err.code;
      }
    },
    devices,
    /** Start, and resolve once audio flows both ways. */
    start: (request, wanted = () => true) => open("audio_engine_start", request, wanted),
    /** Ends a run, a measure, and a start that has not answered. */
    async stop() {
      if (session !== null) await call("audio_engine_stop");
    },
    /** The round trip through a cable. Resolves the engine's figures and stores nothing. */
    measure: (request, wanted = () => true) => open("audio_engine_measure", request, wanted),
    /** What the last listing calls a device, or "". */
    nameOf: (id) => find(id)?.name || "",
    /** The next buffer size up that the devices of a request take, or null. */
    largerBuffer: ({ frames, inputDevice, outputDevice }) => largerBuffer(frames, ...[find(inputDevice), find(outputDevice)].filter(Boolean)),
    /** Core Audio has not been measured on a Mac. */
    experimental: () => backend === "coreaudio",
    onMessage(fn) { onMessage = fn; },
  };
}

let shared = null;

/**
 * The page's engine, or null where there is none. The recording panel and
 * Settings use the same one: a second session would end the first one's run.
 */
export function pageAudioEngine() {
  if (!NATIVE_MONITOR_VISIBLE || !isDesktopApp()) return null;
  shared ??= createAudioEngine();
  return shared;
}

// What the recording panel plays, for Settings to show: the choice of
// createMonitorSwitch and the state of createNativeMonitor.
let report = { choice: { use: "off", why: null, request: null, heard: false }, state: { phase: "idle" } };

/** Fired on document when monitorReport() changed. */
export const MONITOR_REPORT_EVENT = "stemdeck:monitor-report";

export function reportMonitor(choice, state) {
  report = { choice, state };
  document.dispatchEvent(new CustomEvent(MONITOR_REPORT_EVENT));
}

export const monitorReport = () => report;

/** Resolves once the recording panel's run is over: the engine has one place for a run. */
export function monitorIdle() {
  return new Promise((resolve) => {
    const look = () => {
      if (report.state.phase !== "idle") return;
      document.removeEventListener(MONITOR_REPORT_EVENT, look);
      resolve();
    };
    document.addEventListener(MONITOR_REPORT_EVENT, look);
    look();
  });
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Keeps the engine on what is wanted: want(request) to play, want(null) to
 * stop. Calls never overlap; a change during one is picked up after it.
 *
 * `onChange(kind)` runs on "state" (started, stopped, failed, crackles) and "figures"
 * (the delay, at most once a second). `measuredOf(request)` is the figure
 * measured for it (nativeMonitorModel.measuredFor), or null.
 */
export function createNativeMonitor(engine, onChange = () => {}, measuredOf = () => null) {
  let goal = null;
  // The request being started, or null.
  let starting = null;
  let cancelled = false;
  let cancelling = null;
  // The run that is heard, or null.
  let run = null;
  let blocked = null;
  // The run that was stopped from here before the engine said why it ended.
  let unexplained = null;
  let settling = false;
  // Runs that stopped before the answer of their start arrived.
  const early = new Map();

  function finish(reason) {
    run = null;
    if (reason !== "requested") blocked = reason;
    onChange("state");
  }

  engine.onMessage((m) => {
    if (m.k === "stopped") {
      if (run?.id === m.run) finish(m.reason);
      else if (m.run === unexplained) {
        // It howled just before the stop was asked for. The browser's monitor
        // is on by now, and would howl too.
        if (m.reason === "feedback") { blocked = m.reason; onChange("state"); }
      } else early.set(m.run, m.reason);
    } else if (m.k === "status" && run?.id === m.run) {
      const before = bufferDelayMs(run);
      const crackled = !!run.dropouts?.crackles;
      run.dropouts = countDropouts(run.dropouts, m);
      // A second in which nothing was counted keeps the figures before it.
      run.inputFrames = m.inputFrames || run.inputFrames;
      run.outputFrames = m.outputFrames || run.outputFrames;
      run.queuedFrames = m.queuedFrames || 0;
      if (run.dropouts.crackles !== crackled) onChange("state");
      if (bufferDelayMs(run) !== before) onChange("figures");
    }
  });

  async function begin(request) {
    starting = request;
    cancelled = false;
    early.clear();
    onChange("state");
    try {
      const { run: id, ...figures } = await engine.start(request, () => same(goal, request));
      const reason = early.get(id);
      if (reason === undefined) run = { id, request, queuedFrames: 0, ...figures };
      else if (reason !== "requested") blocked = reason;
    } catch (err) {
      // A cancelled start fails one way or another, and says nothing about the next.
      if (!cancelled) {
        console.warn("[monitor] low latency monitoring did not start:", err);
        blocked = err.code;
      }
    }
    // A cancel still on its way must not meet the next start.
    await cancelling;
    cancelling = null;
    starting = null;
    onChange("state");
  }

  async function end() {
    const ending = run;
    try {
      await engine.stop();
    } catch (err) {
      // The engine silences a run before it waits for the driver, so it is
      // not heard even now.
      console.warn("[monitor] stopping low latency monitoring failed:", err);
      if (err.code === "driver-timeout") blocked = err.code;
    }
    // Most often its "stopped" came first.
    if (run === ending) {
      unexplained = ending.id;
      finish("requested");
    }
  }

  async function settle() {
    if (settling) return;
    settling = true;
    try {
      for (;;) {
        if (run && !same(run.request, goal)) await end();
        else if (!run && goal && !blocked) await begin(goal);
        else break;
      }
    } finally {
      settling = false;
    }
  }

  return {
    want(request) {
      if (same(goal, request)) return;
      goal = request;
      if (starting && !cancelled && !same(starting, goal)) {
        // Opening a device takes seconds: end it now, not when it is done.
        cancelled = true;
        cancelling = engine.stop().catch((err) => console.warn("[monitor] ending a start failed:", err));
      }
      settle();
    },
    /** Forget why it failed or stopped. Only the user's own act does this. */
    retry() {
      blocked = null;
      settle();
    },
    /** Why it will not start again on its own, or null. */
    blocked: () => blocked,
    /** True while the engine is heard. */
    running: () => run !== null,
    /** For monitorStatusLines and the delay line. */
    state() {
      const phase = run ? "running" : starting ? "starting" : "idle";
      if (!run) return { phase };
      const delay = runDelay(run, measuredOf(run.request));
      return {
        phase,
        device: shownDeviceName(engine.nameOf(run.request.outputDevice)),
        input: { name: engine.nameOf(run.request.inputDevice), channel: run.request.inChannel },
        // The larger side is the buffer the driver granted.
        frames: Math.max(run.inputFrames, run.outputFrames),
        sampleRate: run.sampleRate,
        delayMs: delay.ms,
        measured: delay.measured,
        experimental: engine.experimental(),
        crackles: !!run.dropouts?.crackles,
        largerBuffer: engine.largerBuffer(run.request),
      };
    },
  };
}

/**
 * Plays one monitor at a time. `facts()` is what chooseMonitor needs, without
 * `blocked`; `setBrowser(on)` opens or shuts the browser's monitor. `native()`
 * is createNativeMonitor's, or null in a page without the engine.
 *
 * Call update() whenever a fact or the engine changed. The browser's monitor
 * plays until the engine is heard, and again as soon as it is not.
 */
export function createMonitorSwitch({ native, facts, setBrowser }) {
  let choice = { use: "off", why: null, request: null, heard: false };
  return {
    update() {
      const engine = native();
      choice = chooseMonitor({ ...facts(), blocked: engine?.blocked() ?? null });
      engine?.want(choice.request);
      setBrowser(choice.use !== "off" && !engine?.running());
    },
    choice: () => choice,
  };
}
