// DJ Mode: which songs fit what the decks play (static/js/dj/djFit.js), the
// rule behind the library's Fits tag, its "Fits the decks" sort and the
// Queue's "Goes with" column.
//
// Run:  node tests/js/dj-fit.test.mjs

import { goesWith, GOES_RANK, ON_DECK_RANK, fitOf, outgoingDeck, deckOf } from '../../static/js/dj/djFit.js';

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

// The design's library against deck A (B min, 124) and deck B (E min,
// matched to 124): the same cases djCrate.js was tested on.
const A = { key: 'B min', bpm: 124 };
const B = { key: 'E min', bpm: 124 };
const g = (key, bpm) => goesWith({ key, bpm }, A, B);

check('D maj at 128 fits both decks', g('D maj', 128).kind === 'both' && g('D maj', 128).level === 'good');
check('A min at 126 fits after B', g('A min', 126).kind === 'afterB' && g('A min', 126).level === 'good');
check('F# min at 118 fits after A, a bigger tempo step', g('F# min', 118).kind === 'afterA' && g('F# min', 118).level === 'ok');
check('G min at 144 is much faster', g('G min', 144).kind === 'faster' && g('G min', 144).level === 'bad');
check('a slow song is much slower', g('B min', 100).kind === 'slower');
check('a key that fits neither deck clashes', g('C# maj', 124).kind === 'clash');
check('a song with no key is not known', g(null, 124).kind === 'unknown');
check('one empty deck rates against the other', goesWith({ key: 'B min', bpm: 124 }, A, null).kind === 'afterA');
check('no deck at all is unknown', goesWith({ key: 'B min', bpm: 124 }, null, null).kind === 'unknown');
check('half time fits: 62 BPM against 124', goesWith({ key: 'B min', bpm: 62 }, A, null).kind === 'afterA');
check('fitting songs sort before clashes', GOES_RANK.both < GOES_RANK.afterA && GOES_RANK.faster < GOES_RANK.clash && GOES_RANK.clash < GOES_RANK.unknown);

// ── The library's tag and sort ──
{
  const fits = fitOf({ key: 'D maj', bpm: 128 }, A, B);
  check('a song that fits is tagged, at its rank', fits.fits === true && fits.rank === GOES_RANK.both);
  const one = fitOf({ key: 'F# min', bpm: 118 }, A, null);
  check('a fit after one deck is tagged too', one.fits && one.kind === 'afterA');
  for (const [key, bpm, kind] of [['G min', 144, 'faster'], ['C# maj', 124, 'clash'], [null, 124, 'unknown']]) {
    const f = fitOf({ key, bpm }, A, B);
    check(`a song that is ${kind} is not tagged`, f.fits === false && f.kind === kind && f.rank === GOES_RANK[kind]);
  }
  const on = fitOf({ key: 'B min', bpm: 124 }, A, B, true);
  check('a song on a deck is never tagged and sorts after every other', on.fits === false && on.rank === ON_DECK_RANK && Object.values(GOES_RANK).every((r) => r < on.rank));
  check('with no deck loaded there is no fit at all (no tag, no reorder)', fitOf({ key: 'B min', bpm: 124 }, null, null) === null);

  // "Fits the decks": stable by rank, as catalog.js sorts it.
  const songs = [
    { id: 'clash', key: 'C# maj', bpm: 124 },
    { id: 'both', key: 'D maj', bpm: 128 },
    { id: 'onDeck', key: 'B min', bpm: 124 },
    { id: 'afterB', key: 'A min', bpm: 126 },
    { id: 'unknown', key: null, bpm: 124 },
    { id: 'both2', key: 'D maj', bpm: 127 },
  ];
  const rank = (s) => fitOf(s, A, B, s.id === 'onDeck').rank;
  const order = [...songs].sort((x, y) => rank(x) - rank(y)).map((s) => s.id);
  check('the sort puts fits first, the library order breaking ties, a song on a deck last', order.join() === 'both,both2,afterB,clash,unknown,onDeck', order.join());
}

// ── Auto-mix ──
{
  const deck = (id, { playing = false, pos = 0, duration = 200, rate = 1 } = {}) => ({ track: { id, duration }, pos, rate, playing });
  check('the deck playing out is the playing one', outgoingDeck([deck('a', { pos: 10 }), deck('b', { playing: true, pos: 5 })]).track.id === 'b');
  check('with neither playing, the one with less left', outgoingDeck([deck('a', { pos: 10 }), deck('b', { pos: 150 })]).track.id === 'b');
  check('its speed counts: 1.08x has less left', outgoingDeck([deck('a', { pos: 100, rate: 1.08 }), deck('b', { pos: 101 })]).track.id === 'a');
  check('no deck, no outgoing deck', outgoingDeck([null, null]) === null);
}

// ── Where a song is loaded: the same song may be on both decks ──
{
  const on = (id) => ({ track: { id } });
  check('on deck A', deckOf('s', on('s'), on('t')) === 'A');
  check('on deck B', deckOf('t', on('s'), on('t')) === 'B');
  check('the same song on both decks', deckOf('s', on('s'), on('s')) === 'AB');
  check('on neither', deckOf('u', on('s'), null) === null && deckOf('s', null, null) === null);
  check('no id is never on a deck', deckOf(null, { track: {} }, { track: {} }) === null);
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
