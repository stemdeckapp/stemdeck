// Whether this browser decodes an Opus stem to the right samples, and the URL
// to fetch a stem from when it does not (#1178).
//
// Songs are stored as Ogg Opus when Opus is chosen in Settings
// (app/core/stem_files.py; MP3 is the default), and every
// engine decodes a stem with decodeAudioData. Chromium, Firefox and WebKitGTK
// decode Ogg Opus; WebKit on macOS and iOS only from Safari 18.4 (macOS 15.4,
// iOS 18.4), so the macOS app on macOS 13 and 14, and an older iPhone, do not.
// A decoder can also decode it and still be wrong: one that ignores the
// pre-skip puts every stem 6.5 ms late, one that ignores the end trimming
// makes it long. Neither throws, so nothing would show that a song is out of
// line with its beat grid and takes.
//
// So the first Opus stem a page loads waits for one probe: a quarter second
// clip in exactly the stored format (stemDecodeProbe.js) is decoded at 48 kHz,
// Opus's own rate, so no resampler is involved, and its length and the
// start of the burst in it must be where the encoder put them. When they are
// not, or the decode fails, every Opus stem is fetched with ?as=wav instead,
// and the server answers with a WAV of the stem's exact samples, decoded once
// and cached (GET /api/jobs/{id}/stems/{name}.opus?as=wav).
//
// Measured in Chromium 156 (the Windows app's WebView2 engine): length 12000
// of 12000, burst at 4801 of 4800. The same clip in WebM came back 24 short
// with the burst at 4777, which is why the stems are not stored in WebM.

import { PROBE_OPUS_BASE64 } from "./stemDecodeProbe.js";

/** Where the encoder put the probe's audio, at the 48 kHz it is decoded at. */
export const PROBE = Object.freeze({
  rate: 48000,
  // 0.25 s.
  frames: 12000,
  // The burst starts at 0.1 s.
  onset: 4800,
  // Decoders and the coder itself move the length by a frame or two and the
  // detected start of a burst by a few samples (measured: 0 and +1). Any
  // container or decoder mistake is ten times that or more: the 312 sample
  // pre-skip, the 24 samples WebM's millisecond timestamps lose, a packet's
  // end padding of up to 960.
  lengthTolerance: 2,
  onsetTolerance: 6,
});

/**
 * Whether the decoded probe is where the encoder put it.
 * @param {Float32Array|number[]} samples channel 0 of the decoded probe
 * @param {number} sampleRate the rate it was decoded at
 * @returns {boolean}
 */
export function probeVerdict(samples, sampleRate) {
  if (sampleRate !== PROBE.rate || !samples || !samples.length) return false;
  if (Math.abs(samples.length - PROBE.frames) > PROBE.lengthTolerance) return false;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  if (!(peak > 0)) return false;
  let onset = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) > 0.25 * peak) { onset = i; break; }
  }
  return Math.abs(onset - PROBE.onset) <= PROBE.onsetTolerance;
}

/** Whether a stem URL is an Opus stem's (by the extension its path ends in). */
export function isOpusStemUrl(url) {
  const path = String(url || "").split(/[?#]/)[0];
  return /\/stems\/[^/]+\.opus$/i.test(path);
}

/** The URL of the WAV rendition of an Opus stem. */
export function wavRenditionUrl(url) {
  const s = String(url);
  const hash = s.indexOf("#");
  const base = hash < 0 ? s : s.slice(0, hash);
  const tail = hash < 0 ? "" : s.slice(hash);
  return `${base}${base.includes("?") ? "&" : "?"}as=wav${tail}`;
}

// A decoder that never answers must not hold every Opus song's load: past
// this, the probe counts as failed. A quarter second clip decodes in a few
// milliseconds where it decodes at all.
export const PROBE_TIMEOUT_MS = 5000;

function decodeBytes(ctx, bytes) {
  // The promise form, and the callback form older WebKit has.
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the decoder did not answer")), PROBE_TIMEOUT_MS);
    const done = (fn) => (value) => { clearTimeout(timer); fn(value); };
    const p = ctx.decodeAudioData(bytes, done(resolve), done(reject));
    if (p && typeof p.then === "function") p.then(done(resolve), done(reject));
  });
}

function probeBytes() {
  const bin = atob(PROBE_OPUS_BASE64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function runProbe() {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Ctx) return false;
  try {
    const buffer = await decodeBytes(new Ctx(2, 1, PROBE.rate), probeBytes());
    const ok = probeVerdict(buffer.getChannelData(0), buffer.sampleRate);
    if (!ok) console.warn("[stems] this browser does not decode Opus stems exactly; using WAV renditions");
    return ok;
  } catch (err) {
    console.warn("[stems] this browser cannot decode Opus stems; using WAV renditions:", err);
    return false;
  }
}

let probe = null;

/** Whether Opus stems can be decoded here as they are stored. Probed once. */
export function opusDecodable() {
  if (!probe) probe = runProbe();
  return probe;
}

/**
 * The URL to fetch a stem from for decodeAudioData: the stem's own URL, or
 * for an Opus stem on a browser that cannot decode it exactly, its WAV
 * rendition. Anything that is not an Opus stem is returned as it is, with no
 * probe.
 * @param {string} url
 * @returns {Promise<string>}
 */
export async function stemFetchUrl(url) {
  if (!isOpusStemUrl(url)) return url;
  return (await opusDecodable()) ? url : wavRenditionUrl(url);
}
