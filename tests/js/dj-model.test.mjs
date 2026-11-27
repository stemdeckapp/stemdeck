// DJ Mode (preview mockup): the pure rules behind a set (static/js/dj/djModel.js).
//
// What the views draw comes from these: the Camelot code of a key, how two
// neighbours fit, where each track sits in the mix, envelope edits, the
// transition presets and the cue sheet. The DOM is not tested here.
//
// Run:  node tests/js/dj-model.test.mjs

import {
  camelot, harmonicMatch, harmonicLevel, compatibleCodes, tempoJump, tempoLevel, transitionHint,
  suggestNext, moveItem, barsToSec, layoutSet, envValue, envMove, envAdd, envRemove,
  presetLanes, mirror, fmtClock, fmtPct, cueTime, cueSheet, trackList, TRANSITION_STEMS,
  playingBpm, matchPct, beatStatus, goesWith, GOES_RANK, crossfadeGains, eqDb, eqGain,
  jogSeconds, platterAngle, fadeCountdown, fmtTenths, fmtRecClock,
} from '../../static/js/dj/djModel.js';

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

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

// ─── Camelot codes ───

check('G minor is 6A', camelot('G min')?.code === '6A');
check('C major is 8B', camelot('C maj')?.code === '8B');
check('A minor is 8A', camelot('A minor')?.code === '8A');
check('F# minor and Gb minor are both 11A', camelot('F# min')?.code === '11A' && camelot('Gb min')?.code === '11A');
check('Db major and C# major are both 3B', camelot('Db maj')?.code === '3B' && camelot('C# maj')?.code === '3B');
check('"Em" short form is 9A', camelot('Em')?.code === '9A');
check('a bare tonic reads as major', camelot('E')?.code === '12B');
check('no key gives null', camelot(null) === null && camelot('') === null && camelot('H min') === null);

// ─── Harmonic matches ───

check('same code is same', harmonicMatch('A min', 'A min') === 'same');
check('8A to 9A is adjacent', harmonicMatch('A min', 'E min') === 'adjacent');
check('12A to 1A wraps round as adjacent', harmonicMatch('C# min', 'G# min') === 'adjacent');
check('8A to 8B is relative', harmonicMatch('A min', 'C maj') === 'relative');
check('8A to 3A (seven forward) is a boost', harmonicMatch('A min', 'A# min') === 'boost');
check('8A to 9B is diagonal', harmonicMatch('A min', 'G maj') === 'diagonal');
check('8A to 2A clashes', harmonicMatch('A min', 'D# min') === 'clash');
check('a missing key is unknown', harmonicMatch('A min', null) === 'unknown');
check('levels', harmonicLevel('adjacent') === 'good' && harmonicLevel('boost') === 'ok' && harmonicLevel('clash') === 'bad');
check('compatible codes of 6A', JSON.stringify(compatibleCodes('G min')) === JSON.stringify(['6A', '7A', '5A', '6B']));
check('compatible codes of 12B wrap', JSON.stringify(compatibleCodes('E maj')) === JSON.stringify(['12B', '1B', '11B', '12A']));

// ─── Tempo ───

{
  const j = tempoJump(120, 126);
  check('120 to 126 is +5%', near(j.pct, 5) && !j.half);
  const h = tempoJump(140, 70);
  check('140 to 70 is half time at 0%', near(h.pct, 0) && h.half);
  check('a missing BPM gives null', tempoJump(0, 120) === null);
  check('tempo levels', tempoLevel({ pct: 2 }) === 'good' && tempoLevel({ pct: -6 }) === 'ok' && tempoLevel({ pct: 12 }) === 'bad' && tempoLevel(null) === 'unknown');
  const hint = transitionHint({ key: 'A min', bpm: 120 }, { key: 'E min', bpm: 140 });
  check('a good key with a far tempo is bad overall', hint.harmonic === 'good' && hint.tempo === 'bad' && hint.overall === 'bad');
}

{
  const from = { key: 'A min', bpm: 124 };
  const order = suggestNext(from, [
    { id: 'clash', key: 'D# min', bpm: 124 },
    { id: 'next', key: 'E min', bpm: 125 },
    { id: 'far', key: 'E min', bpm: 150 },
  ]).map((c) => c.id);
  check('suggestions put the fitting key and tempo first', order[0] === 'next', order.join(','));
}

// ─── Lists ───

check('moveItem moves down', moveItem(['a', 'b', 'c', 'd'], 0, 2).join('') === 'bcad');
check('moveItem moves up', moveItem(['a', 'b', 'c', 'd'], 3, 1).join('') === 'adbc');
check('moveItem clamps the target', moveItem(['a', 'b', 'c'], 0, 9).join('') === 'bca');

// ─── Layout ───

check('16 bars at 120 BPM last 32 s', near(barsToSec(16, 120), 32));
{
  const tracks = [{ bpm: 120, duration: 200 }, { bpm: 120, duration: 200 }, { bpm: 60, duration: 100 }];
  const lay = layoutSet(tracks, [{ bars: 16 }, { bars: 8 }], null);
  check('first track starts at 0', lay.items[0].start === 0);
  check('the second starts 32 s before the first ends', near(lay.items[1].start, 168));
  check('an overlap is shared by both tracks', near(lay.items[0].overlapOut, 32) && near(lay.items[1].overlapIn, 32));
  check('the total is the last track\'s end', near(lay.total, lay.items[2].end));
  const curve = layoutSet(tracks, [{ bars: 16 }, { bars: 8 }], () => 125);
  check('a tempo curve stretches every track', near(curve.items[0].rate, 125 / 120) && near(curve.items[0].end, 200 / (125 / 120)));
  const huge = layoutSet([{ bpm: 120, duration: 40 }, { bpm: 120, duration: 40 }], [{ bars: 64 }], null);
  check('an overlap never takes more than half a track', near(huge.items[0].overlapOut, 20));
}

// ─── Envelopes ───

{
  const pts = [{ x: 0, v: 1 }, { x: 0.5, v: 0.5 }, { x: 1, v: 0 }];
  check('envValue interpolates', near(envValue(pts, 0.25), 0.75) && near(envValue(pts, 0.75), 0.25));
  check('envValue holds the ends', envValue(pts, -1) === 1 && envValue(pts, 2) === 0);
  const moved = envMove(pts, 1, 0.9, 2);
  check('a middle point stays before its neighbour and in range', moved[1].x < 1 && moved[1].v === 1);
  const end = envMove(pts, 2, 0.4, 0.3);
  check('an end point keeps its x', end[2].x === 1 && near(end[2].v, 0.3));
  const tempo = envMove([{ x: 0, v: 120 }, { x: 1, v: 130 }], 0, 0, 500, { lo: 80, hi: 180 });
  check('a value is clamped to the envelope range', tempo[0].v === 180);
  const added = envAdd(pts, 0.25);
  check('envAdd puts a point on the line in order', added.index === 1 && near(added.points[1].v, 0.75) && added.points.length === 4);
  check('envAdd refuses a point on top of another', envAdd(pts, 0.5).index === -1);
  check('envRemove keeps the end points', envRemove(pts, 0).length === 3 && envRemove(pts, 1).length === 2);
  check('mirror flips the values', JSON.stringify(mirror(pts).map((p) => p.v)) === '[0,0.5,1]');
}

// ─── Transition presets ───

{
  const blend = presetLanes('blend');
  check('every preset has a lane per stem', TRANSITION_STEMS.every((s) => blend[s]?.out && blend[s]?.in));
  const swap = presetLanes('bassSwap');
  check('bass swap: one bassline before the middle, the other after',
    envValue(swap.bass.out, 0.4) === 1 && envValue(swap.bass.in, 0.4) === 0 && envValue(swap.bass.out, 0.6) === 0 && envValue(swap.bass.in, 0.6) === 1);
  const vox = presetLanes('vocalDrop');
  const both = [0.1, 0.3, 0.5, 0.7, 0.9].some((x) => envValue(vox.vocals.out, x) > 0.2 && envValue(vox.vocals.in, x) > 0.2);
  check('vocals out first: never two singers at once', !both);
}

// ─── Time and cue sheets ───

check('fmtClock', fmtClock(187) === '3:07' && fmtClock(3725) === '1:02:05');
check('fmtPct uses a real minus', fmtPct(-1.04) === '−1.0' && fmtPct(2.36) === '+2.4' && fmtPct(0) === '±0.0');
check('cueTime counts 75 frames a second', cueTime(61.5) === '01:01:38');
{
  const tracks = [{ title: 'One', artist: 'A' }, { title: 'Two "B"', artist: '' }];
  const lay = { items: [{ start: 0, overlapIn: 0 }, { start: 100, overlapIn: 20 }], total: 300 };
  const cue = cueSheet({ title: 'Set', performer: 'Me', file: 'set.wav', tracks, layout: lay });
  check('the cue sheet names the file', cue.includes('FILE "set.wav" WAVE'));
  check('the second track starts mid-transition', cue.includes('INDEX 01 01:50:00'));
  check('quotes in a title cannot break the sheet', cue.includes('TITLE "Two \'B\'"'));
  check('a track without an artist has no PERFORMER line', cue.split('TRACK 02')[1].includes('PERFORMER') === false);
  const list = trackList({ tracks, layout: lay });
  check('the track list starts at 0:00', list.startsWith('0:00 A - One\n1:50 Two'));
}

// ─── Live decks ───

check('playingBpm moves the BPM by the speed fader', near(playingBpm(120, 5), 126) && playingBpm(0, 5) === null);
check('matchPct finds the speed that plays 123 at 124', near(playingBpm(123, matchPct(123, 124)), 124));
check('matchPct holds the speed fader range', matchPct(100, 140) === 8 && matchPct(140, 100) === -8);
check('beats line up at the same tenth of a BPM', beatStatus(124, 124.04).lined && !beatStatus(124, 124.2).lined && !beatStatus(124, null).lined);

{
  // The design's library against deck A (Second Wind, B min, 124) and deck
  // B (Come as You Are, E min, matched to 124).
  const A = { key: 'B min', bpm: 124 };
  const B = { key: 'E min', bpm: 124 };
  const g = (key, bpm) => goesWith({ key, bpm }, A, B);
  check('Glass Rooms (D maj, 128) fits both decks', g('D maj', 128).kind === 'both' && g('D maj', 128).level === 'good');
  check('Paper Satellites (A min, 126) fits after B', g('A min', 126).kind === 'afterB' && g('A min', 126).level === 'good');
  check('Harbour Lights (F# min, 118) fits after A, a bigger tempo step', g('F# min', 118).kind === 'afterA' && g('F# min', 118).level === 'ok');
  check('Bohemian Rhapsody (G min, 144) is much faster', g('G min', 144).kind === 'faster' && g('G min', 144).level === 'bad');
  check('a slow song is much slower', g('B min', 100).kind === 'slower');
  check('a key that fits neither deck clashes', g('C# maj', 124).kind === 'clash');
  check('a song with no key is not known', g(null, 124).kind === 'unknown');
  check('one empty deck rates against the other', goesWith({ key: 'B min', bpm: 124 }, A, null).kind === 'afterA');
  check('no deck at all is unknown', goesWith({ key: 'B min', bpm: 124 }, null, null).kind === 'unknown');
  check('fitting songs sort before clashes', GOES_RANK.both < GOES_RANK.afterA && GOES_RANK.faster < GOES_RANK.clash);
}

{
  const mid = crossfadeGains(0);
  check('the crossfader centre is equal power', near(mid.a, Math.SQRT1_2) && near(mid.b, Math.SQRT1_2));
  const left = crossfadeGains(-1);
  check('the crossfader full left is all A', near(left.a, 1) && near(left.b, 0));
  check('the crossfader is held to its range', near(crossfadeGains(5).b, 1));
}

check('an EQ knob at 0 is flat', eqDb(0) === 0 && near(eqGain(0), 1));
check('an EQ knob full down kills the band', eqDb(-1) === -Infinity && eqGain(-1) === 0);
check('an EQ knob full up is +6 dB', eqDb(1) === 6 && near(eqGain(1), 10 ** (6 / 20)));
check('an EQ knob half down is -13 dB', near(eqDb(-0.5), -13));
check('one platter turn is 1.8 s of song', near(jogSeconds(2 * Math.PI), 1.8) && near(jogSeconds(-Math.PI), -0.9));
check('the platter angle turns with the song', near(platterAngle(0.45), 90) && near(platterAngle(1.8), 0));
{
  // 224 s at 123 BPM played at +0.8%: 180 s left at song speed.
  const wait = fadeCountdown({ duration: 224, pos: 44, bpm: 123, pct: 0 }, 16);
  check('the fade starts its length before the song ends', near(wait, 180 - barsToSec(16, 123)));
  check('a fade never starts in the past', fadeCountdown({ duration: 10, pos: 9, bpm: 120, pct: 0 }, 16) === 0);
}
check('fmtTenths shows minutes, seconds and tenths', fmtTenths(242.6) === '4:02.6' && fmtTenths(59.99) === '0:59.9' && fmtTenths(-3) === '0:00.0');
check('fmtRecClock counts minutes and seconds', fmtRecClock(0) === '00:00' && fmtRecClock(75.9) === '01:15' && fmtRecClock(3725) === '1:02:05');

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
