// Settings > Recording's Allow microphone button (#1391). In a browser the
// inputs have no name and no id until the microphone is allowed, so the
// picker was empty and nothing ever asked. Only a click may ask (Firefox
// refuses a request outside one), so the page must not open the microphone
// on load or when Settings opens, and the click must open it once, audio
// only, release it, and leave the devices listed by name.
//
// Run:  node tests/js/mic-allow.test.mjs

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};

// A browser (no desktop shell) whose microphone lists nameless until a
// getUserMedia succeeds. Each call and each track stop is recorded.
function browser({ refuse = null } = {}) {
  const media = { calls: [], stopped: 0, granted: false };
  globalThis.window = globalThis;
  delete globalThis.__TAURI__;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
      permissions: { query: async () => { throw new TypeError("unknown permission name"); } },
      mediaDevices: {
        enumerateDevices: async () => [
          { kind: "audioinput", deviceId: media.granted ? "id-mic" : "", label: media.granted ? "Built-in Audio Analog Stereo" : "", groupId: "g1" },
          { kind: "audioinput", deviceId: media.granted ? "id-if" : "", label: media.granted ? "Scarlett 2i2 USB" : "", groupId: "g2" },
        ],
        getUserMedia: async (c) => {
          media.calls.push(c);
          if (refuse) throw Object.assign(new Error("refused"), { name: refuse });
          media.granted = true;
          return { getTracks: () => [{ stop() { media.stopped += 1; } }] };
        },
      },
    },
  });
  return media;
}

const ti = await import("../../static/js/capture/trackInputs.js");
const cd = await import("../../static/js/capture/captureDevices.js");

{
  const media = browser();
  // What the pickers do on page load and when Settings opens.
  const first = await ti.readInputDevices({ unlock: true });
  const again = await cd.listNamedDevices("audioinput", { unlock: true });
  check("no microphone request on load or when Settings opens", media.calls.length === 0, JSON.stringify(media.calls));
  check("before the grant the list is empty and the reason is not-granted",
    first.devices.length === 0 && first.hidden && first.reason === "not-granted" && again.reason === "not-granted");

  let refreshed = 0;
  const res = await cd.allowDeviceNames("audioinput");
  refreshed += 1;
  check("the click makes one request", media.calls.length === 1);
  check("the request asks for audio only", media.calls[0].audio === true && media.calls[0].video === false, JSON.stringify(media.calls[0]));
  check("the stream is stopped at once", media.stopped === 1);
  check("a grant reports ok", res.ok && res.reason === null);
  const after = await ti.readInputDevices({ unlock: true });
  check("after the click the inputs are listed by name",
    after.devices.map((d) => d.name).join("|") === "Built-in Audio Analog Stereo|Scarlett 2i2 USB" && !after.hidden && after.reason === null,
    JSON.stringify(after.devices.map((d) => d.name)));
  check("refreshing after the click opens nothing more", media.calls.length === 1 && refreshed === 1);
}

{
  const media = browser({ refuse: "NotAllowedError" });
  const res = await cd.allowDeviceNames("audioinput");
  check("a refusal reports denied", !res.ok && res.reason === "denied", JSON.stringify(res));
  check("a refusal still asked only once, audio only", media.calls.length === 1 && media.calls[0].video === false);
  const after = await ti.readInputDevices({ unlock: true });
  check("after a refusal the names stay hidden", after.hidden && after.devices.length === 0);
}

{
  browser();
  const res = await cd.allowDeviceNames("audioinput", { request: async () => ({ stream: null, reason: "no-device" }) });
  check("another failure passes its reason on", !res.ok && res.reason === "no-device");
  const none = await cd.allowDeviceNames("audioinput", { request: async () => ({ stream: null, reason: null }) });
  check("a failure with no reason is unknown", !none.ok && none.reason === "unknown");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
