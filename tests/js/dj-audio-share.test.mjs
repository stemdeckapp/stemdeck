// One decoded copy of a song's audio for the decks that play it
// (static/js/dj/djAudioShare.js): reference counted, freed with its last
// holder, and a fetch cancelled only when no deck wants it any more.
//
// Run:  node tests/js/dj-audio-share.test.mjs

import { createAudioShare, buffersBytes } from '../../static/js/dj/djAudioShare.js';

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ''}`);
  }
}

// A stand-in for decoded audio: AudioBuffer's length and numberOfChannels.
const buffers = (frames, stems = 4) => new Map(Array.from({ length: stems }, (_, i) => [`s${i}`, { length: frames, numberOfChannels: 2 }]));
const tick = () => new Promise((r) => setTimeout(r, 0));

const deckA = { name: 'A' };
const deckB = { name: 'B' };

{
  const share = createAudioShare({ sizeOf: buffersBytes });
  let made = 0;
  const make = async () => { made++; return buffers(44100 * 5); };
  const pa = share.acquire('song#0', deckA, make);
  const pb = share.acquire('song#0', deckB, make);
  const [ra, rb] = await Promise.all([pa, pb]);
  check('two decks asking for the same chunk read it once', made === 1);
  check('and get the same decoded copy', ra === rb && share.peek('song#0') === ra);
  check('held by both', share.holders('song#0') === 2 && share.holds('song#0', deckA) && share.holds('song#0', deckB));
  const one = share.stats().bytes;
  check('its bytes are counted once', one === 44100 * 5 * 2 * 4 * 4, String(one));

  share.release('song#0', deckA);
  check('deck A letting go keeps it for deck B', share.peek('song#0') === rb && share.holders('song#0') === 1);
  check('deck A no longer holds it', !share.holds('song#0', deckA));
  share.release('song#0', deckA);
  check('letting go twice changes nothing', share.holders('song#0') === 1);
  share.release('song#0', deckB);
  check('the last deck letting go frees it', share.peek('song#0') === null && share.holders('song#0') === 0 && share.stats().bytes === 0);

  await share.acquire('song#0', deckA, make);
  check('asked again after it was freed, it is read again', made === 2);
}

{
  // A fetch under way: shared, and cancelled only with its last holder.
  const share = createAudioShare({ sizeOf: buffersBytes });
  let signalSeen = null;
  let finish = null;
  const slow = (signal) => {
    signalSeen = signal;
    return new Promise((resolve) => { finish = resolve; });
  };
  const pa = share.acquire('song#3', deckA, slow);
  share.acquire('song#3', deckB, slow);
  await tick();
  share.release('song#3', deckA);
  check('one deck leaving a fetch under way does not cancel it for the other', signalSeen && !signalSeen.aborted);
  finish(buffers(10));
  await pa;
  check('and the other deck gets its audio', share.peek('song#3')?.size === 4 && share.holders('song#3') === 1);

  let sig2 = null;
  share.acquire('song#4', deckA, (signal) => { sig2 = signal; return new Promise(() => {}); });
  await tick();
  share.release('song#4', deckA);
  check('the last deck leaving a fetch under way cancels it', sig2?.aborted === true && share.stats().entries === 1);
}

{
  // Nothing arrived, or the read failed: forgotten, so the next ask reads again.
  const share = createAudioShare({ sizeOf: buffersBytes });
  let calls = 0;
  await share.acquire('song#7', deckA, async () => { calls++; return new Map(); });
  check('an empty read is forgotten', share.peek('song#7') === null && share.stats().entries === 0);
  const quiet = console.warn;
  console.warn = () => {};
  const r = await share.acquire('song#8', deckA, async () => { calls++; throw new Error('network'); });
  console.warn = quiet;
  check('a failed read resolves null and is forgotten', r === null && share.stats().entries === 0);
  await share.acquire('song#7', deckA, async () => { calls++; return buffers(5); });
  check('and is read again when asked', calls === 3 && share.peek('song#7')?.size === 4);
}

{
  // Two songs, two decks: replacing the song on deck A never touches deck B's.
  const share = createAudioShare({ sizeOf: buffersBytes });
  const keys = ['S#0', 'S#1', 'S#2'];
  for (const k of keys) await share.acquire(k, deckA, async () => buffers(100));
  for (const k of keys.slice(0, 2)) await share.acquire(k, deckB, async () => buffers(100));
  const before = keys.map((k) => share.peek(k));
  // Deck A loads another song: it lets go of everything it held.
  for (const k of keys) share.release(k, deckA);
  check('deck B keeps the chunks it holds, the very same copies', share.peek('S#0') === before[0] && share.peek('S#1') === before[1]);
  check('the chunk only deck A held is freed', share.peek('S#2') === null);
  check('what is kept is deck B\'s alone', share.stats().decoded === 2 && share.holders('S#0') === 1);
}

check('bytes of a decoded map: frames x channels x 4', buffersBytes(buffers(1000, 3)) === 1000 * 2 * 4 * 3 && buffersBytes(null) === 0);

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
