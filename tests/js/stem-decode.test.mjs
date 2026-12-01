// Opus stems (#1178): the probe that decides whether this browser decodes an
// Opus stem to the right samples, and the URL a stem is fetched from when it
// does not (stemDecode.js).
//
// Node has no decodeAudioData, so the decoder is a stub that hands back what
// the browsers measured on the real clip: Chromium 156 decoding it as stored
// (Ogg), the same clip in WebM (24 samples short and early), a decoder that
// ignores the pre-skip, one that ignores the end trimming, one that throws.
// tests/test_opus_stems.py decodes the real clip with ffmpeg against PROBE.
//
// Run:  node tests/js/stem-decode.test.mjs

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};

// The decoded probe: silence, a decaying burst from `onset`, `length` long.
function decoded(length, onset, rate = 48000) {
  const data = new Float32Array(length);
  for (let i = 0; i < 600 && onset + i < length; i++) {
    data[onset + i] = 0.7 * Math.sin((2 * Math.PI * 2000 * i) / rate) * Math.exp(-i / 150) + (i === 0 ? 0.5 : 0);
  }
  return { sampleRate: rate, length, getChannelData: () => data };
}

const mod = await import("../../static/js/stemDecode.js");
const { PROBE, probeVerdict, isOpusStemUrl, wavRenditionUrl } = mod;
const ch = (b) => b.getChannelData(0);

check("Chromium 156 on the stored Ogg clip passes", probeVerdict(ch(decoded(12000, 4801)), 48000));
check("the same clip in WebM fails (24 short, 23 early)", !probeVerdict(ch(decoded(11976, 4777)), 48000));
check("a decoder that ignores the pre-skip fails", !probeVerdict(ch(decoded(12312, 5112)), 48000));
check("one that ignores the end trimming fails", !probeVerdict(ch(decoded(12480, 4801)), 48000));
check("another rate is not this probe", !probeVerdict(ch(decoded(11025, 4410, 44100)), 44100));
check("silence is not a pass", !probeVerdict(new Float32Array(12000), 48000));
check("nothing is not a pass", !probeVerdict(new Float32Array(0), 48000) && !probeVerdict(null, 48000));
check("the tolerances are below every mistake", PROBE.onsetTolerance < 23 && PROBE.lengthTolerance < 24);

const job = "/api/jobs/abcdef123456/stems";
check("an Opus stem URL is one", isOpusStemUrl(`${job}/vocals.opus`));
check("with a query too", isOpusStemUrl(`${job}/vocals.opus?v=2`));
check("a WAV or MP3 stem is not", !isOpusStemUrl(`${job}/vocals.wav`) && !isOpusStemUrl(`${job}/vocals.mp3`));
check("a take is not", !isOpusStemUrl("/api/jobs/abcdef123456/takes/t0123abcd/audio.wav"));
check("nothing is not", !isOpusStemUrl(undefined));
check("the rendition asks as=wav", wavRenditionUrl(`${job}/vocals.opus`) === `${job}/vocals.opus?as=wav`);
check("after a query", wavRenditionUrl(`${job}/vocals.opus?v=2`) === `${job}/vocals.opus?v=2&as=wav`);
check("before a hash", wavRenditionUrl(`${job}/vocals.opus#t`) === `${job}/vocals.opus?as=wav#t`);

// The whole path, with a stub decoder: each scenario gets a fresh module, so
// its one probe runs again.
let n = 0;
async function scenario(decode) {
  let calls = 0;
  globalThis.OfflineAudioContext = class {
    constructor(channels, frames, rate) { this.rate = rate; }
    decodeAudioData(bytes) { calls++; return decode(bytes, this.rate); }
  };
  globalThis.atob = (s) => Buffer.from(s, "base64").toString("binary");
  const fresh = await import(`../../static/js/stemDecode.js?scenario=${++n}`);
  const opusUrl = await fresh.stemFetchUrl(`${job}/drums.opus`);
  const again = await fresh.stemFetchUrl(`${job}/bass.opus`);
  const wavUrl = await fresh.stemFetchUrl(`${job}/drums.wav`);
  return { opusUrl, again, wavUrl, calls };
}
const quiet = console.warn;
console.warn = () => {};
try {
  let r = await scenario(async (bytes, rate) => {
    check("the probe hands the decoder the clip's bytes", bytes.byteLength > 1000 && rate === 48000);
    return decoded(12000, 4801);
  });
  check("an exact decoder plays the stored stem", r.opusUrl === `${job}/drums.opus`);
  check("and probes once for the whole page", r.calls === 1 && r.again === `${job}/bass.opus`);
  check("a WAV stem is never rewritten", r.wavUrl === `${job}/drums.wav`);

  r = await scenario(async () => decoded(11976, 4777));
  check("a decoder off by WebM's rounding gets the WAV rendition", r.opusUrl === `${job}/drums.opus?as=wav`);
  check("for every Opus stem", r.again === `${job}/bass.opus?as=wav` && r.calls === 1);

  r = await scenario(async () => { throw new Error("EncodingError"); });
  check("a decoder that cannot decode Opus gets the WAV rendition", r.opusUrl === `${job}/drums.opus?as=wav`);

  // Older WebKit: decodeAudioData takes callbacks and returns nothing.
  globalThis.OfflineAudioContext = undefined;
  let callbacks = 0;
  globalThis.webkitOfflineAudioContext = class {
    decodeAudioData(bytes, ok) { callbacks++; setTimeout(() => ok(decoded(12000, 4800)), 0); }
  };
  const legacy = await import(`../../static/js/stemDecode.js?scenario=${++n}`);
  check("the callback form of older WebKit is understood", await legacy.opusDecodable() === true && callbacks === 1);

  // A decoder that never answers: the timeout (made immediate here) fails
  // the probe instead of holding the song.
  globalThis.webkitOfflineAudioContext = class { decodeAudioData() {} };
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    const silent = await import(`../../static/js/stemDecode.js?scenario=${++n}`);
    check("a decoder that never answers is not waited on forever", await silent.opusDecodable() === false);
  } finally {
    globalThis.setTimeout = realTimeout;
  }
} finally {
  console.warn = quiet;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
