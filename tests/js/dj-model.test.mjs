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
  fmtClock, fmtPct, cueTime, cueSheet, trackList,
  playingBpm, matchPct, beatStatus, beatMatch, LINE_ON_MS, LINE_OFF_MS, crossfadeGains, eqDb, eqGain, tempoGap, tempoAligned, ALIGN_ON_BPM, ALIGN_OFF_BPM,
  jogSeconds, platterAngle, fadeCountdown, fmtTenths, fmtRecClock, spinStep, SPIN_START_SEC, SPIN_STOP_SEC, partsHeard,
} from '../../static/js/dj/djModel.js';
import { PHASE_LINED_MS } from '../../static/js/dj/djDeckClock.js';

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

// ── The beats matched: the golden ring and the bar's "Beats lined up" ──
{
  // Both decks playing the same song at 101 BPM, both with a grid.
  const base = { bpmA: 101, bpmB: 101, playingA: true, playingB: true, gridA: true, gridB: true };
  check('the ring starts at the phase meter\'s green and goes past 15 ms', LINE_ON_MS === PHASE_LINED_MS && LINE_ON_MS === 10 && LINE_OFF_MS === 15);
  check('in phase (4 ms) with the tempos matched: the ring', beatMatch({ ...base, phaseMs: 4 }).lined);
  check('in phase the other way (-9 ms): the ring', beatMatch({ ...base, phaseMs: -9 }).lined);
  const apart = beatMatch({ ...base, phaseMs: 140 });
  check('tempo matched but 140 ms out of phase: no ring', !apart.lined && apart.tempo && apart.comparable);
  // The maintainer's screenshot: the same song, deck B paused 6 s away.
  const paused = beatMatch({ ...base, playingB: false, phaseMs: null });
  check('one deck paused: no ring, and no phase to compare', !paused.lined && !paused.comparable && paused.tempo);
  check('one deck paused never counts, even with a stale reading of 0 ms', !beatMatch({ ...base, playingA: false, phaseMs: 0 }).lined);
  check('a deck without a grid: no ring', !beatMatch({ ...base, gridB: false, phaseMs: 0 }).lined);
  check('in phase but the tempos 0.5 BPM apart: no ring', !beatMatch({ ...base, bpmB: 101.5, phaseMs: 0 }).lined);
  check('half time counts: 70 against 140 in phase', beatMatch({ ...base, bpmA: 70, bpmB: 140, phaseMs: 2 }).lined);

  // The hysteresis: on at 10 ms, off only past 15.
  let was = beatMatch({ ...base, phaseMs: 12 });
  check('12 ms from off does not turn it on', !was.lined);
  was = beatMatch({ ...base, phaseMs: 10, was });
  check('10 ms turns it on', was.lined);
  was = beatMatch({ ...base, phaseMs: 14.9, was });
  check('14.9 ms keeps it on once on', was.lined);
  was = beatMatch({ ...base, phaseMs: -15, was });
  check('15 ms keeps it on once on', was.lined);
  was = beatMatch({ ...base, phaseMs: 15.2, was });
  check('past 15 ms turns it off', !was.lined);
  was = beatMatch({ ...base, phaseMs: 13, was });
  check('13 ms after going off stays off', !was.lined);
  // A reading wobbling between 8 and 14 ms once on never flips it; a deck
  // paused in the middle of it turns it off, and back on only at 10 ms.
  was = beatMatch({ ...base, phaseMs: 0 });
  let flips = 0;
  for (let i = 0; i < 200; i++) {
    const next = beatMatch({ ...base, phaseMs: i % 2 ? 14 : 8, was });
    if (next.lined !== was.lined) flips++;
    was = next;
  }
  check('a reading wobbling between 8 and 14 ms never flips it', flips === 0 && was.lined);
  was = beatMatch({ ...base, playingB: false, phaseMs: null, was });
  check('a pause turns it off at once', !was.lined);
  was = beatMatch({ ...base, phaseMs: 12, was });
  check('playing again at 12 ms does not bring it back', !was.lined);

  // What the bar says.
  const lined = beatStatus(beatMatch({ ...base, phaseMs: 3 }), 101, 101);
  check('the bar: lined up', lined.lined && lined.text === 'dj.dk.lined' && lined.sub === 'dj.dk.linedSub' && lined.subArgs.bpm === 101);
  const off = beatStatus(apart, 101, 101);
  check('the bar: the same tempo out of phase is not lined up', !off.lined && off.text === 'dj.dk.apart' && off.sub === 'dj.dk.linedSub');
  const same = beatStatus(paused, 101, 101);
  check('the bar with a deck paused: the tempos only, "Same tempo, 101 BPM", no verdict on the beats',
    !same.lined && same.text === 'dj.dk.sameTempo' && same.textArgs.bpm === 101 && same.sub === 'dj.dk.apartSub');
  const diff = beatStatus(beatMatch({ ...base, bpmB: 124, playingB: false, phaseMs: null }), 101, 124);
  check('the bar with a deck paused at another tempo: "Different tempos"', diff.text === 'dj.dk.diffTempo' && diff.subArgs.b === '124.0');
  check('the bar with one deck empty', beatStatus(beatMatch({ ...base, bpmB: null, phaseMs: null }), 101, null).text === 'dj.dk.apart');
}

// What a song goes with, and Auto-mix's queue: tests/js/dj-fit.test.mjs.

// ── The golden ring: the decks' tempos aligned ──
{
  check('the thresholds are 0.1 on and 0.2 off', ALIGN_ON_BPM === 0.1 && ALIGN_OFF_BPM === 0.2);
  check('the same tempo is no gap', tempoGap(124, 124) === 0);
  check('half and double time are no gap', tempoGap(70, 140) === 0 && tempoGap(140, 70) === 0);
  check('the gap is the closest of the three readings', near(tempoGap(70, 140.3), 0.3) && near(tempoGap(140.3, 70), 0.3) && near(tempoGap(120, 120.25), 0.25));
  check('no tempo, no gap', tempoGap(null, 120) === null && tempoGap(120, 0) === null);

  check('0.1 BPM apart turns it on', tempoAligned(124, 124.1, false));
  check('a speed fader float (124 x 1.008 against 124.992) counts as on', tempoAligned(124 * 1.008, 124.992 + 0.1, false));
  check('0.15 apart does not turn it on', !tempoAligned(124, 124.15, false));
  check('0.15 apart keeps it on once on', tempoAligned(124, 124.15, true));
  check('0.2 apart keeps it on once on', tempoAligned(124, 124.2, true));
  check('past 0.2 turns it off', !tempoAligned(124, 124.21, true));
  check('70 against 140.05 is aligned (double time)', tempoAligned(70, 140.05, false));
  check('a deck with no tempo is never aligned', !tempoAligned(null, 124, true) && !tempoAligned(124, undefined, true));

  // A speed fader dragged through the match, 0.01 BPM a step, both ways:
  // the ring turns on once and off once, never blinking on the way.
  let on = false;
  let flips = 0;
  const path = [];
  for (let x = 123.6; x <= 124.4 + 1e-9; x += 0.01) path.push(x);
  for (let x = 124.4; x >= 123.6 - 1e-9; x -= 0.01) path.push(x);
  for (const x of path) {
    const next = tempoAligned(x, 124, on);
    if (next !== on) flips++;
    on = next;
  }
  check('dragged through the match and back it turns on and off four times, never more', flips === 4, `${flips} flips`);
  // Jitter of 0.05 BPM round the edge of the window does not flip it.
  on = true;
  flips = 0;
  for (let i = 0; i < 200; i++) {
    const next = tempoAligned(124 + 0.15 + (i % 2 ? 0.04 : -0.04), 124, on);
    if (next !== on) flips++;
    on = next;
  }
  check('jitter between 0.11 and 0.19 apart never flips it', flips === 0 && on);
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

// ─── The disc ───
{
  const FRAME = 1 / 60;
  // Play `seconds` of frames at `rate` from song second `pos`; returns the
  // state and the degrees turned in the last second.
  const play = (s, { seconds, rate = 1, playing = true, pos = s.pos ?? 0 }) => {
    let p = pos;
    const angles = [];
    const n = Math.round(seconds / FRAME);
    for (let i = 0; i < n; i++) {
      if (playing) p += rate * FRAME;
      s = spinStep(s, { dt: FRAME, pos: p, playing, rate });
      angles.push(s.angle);
    }
    let turned = 0;
    for (let i = Math.max(1, n - 60); i < n; i++) turned += ((angles[i] - angles[i - 1]) + 360) % 360;
    return { s, turned };
  };
  const rest = { angle: 0, ease: 0, speed: 0, pos: null };
  const one = play(rest, { seconds: 3, rate: 1 });
  check('at 1x the disc turns at 33 1/3 rpm (200 degrees a second)', Math.abs(one.turned - 200) < 1, `${one.turned.toFixed(2)} deg/s`);
  const fast = play(rest, { seconds: 3, rate: 1.08 });
  check('at 1.08x it turns 8% faster', Math.abs(fast.turned - 216) < 1, `${fast.turned.toFixed(2)} deg/s`);
  const start = play(rest, { seconds: SPIN_START_SEC, rate: 1 });
  check('starting, it comes up to speed rather than jumping to it', start.turned / (SPIN_START_SEC * 200) < 0.7);
  check('and is at full speed once SPIN_START_SEC has passed', near(play(rest, { seconds: SPIN_START_SEC + 0.02 }).s.ease, 1));
  const half = play(one.s, { seconds: SPIN_STOP_SEC / 2, playing: false });
  check('stopping, it brakes evenly: half way through, half speed', Math.abs(half.s.ease - 0.5) < 0.05);
  const stopping = play(one.s, { seconds: SPIN_STOP_SEC + 0.02, playing: false });
  check('and has stopped once SPIN_STOP_SEC has passed', stopping.s.ease === 0);
  const stopped = play(stopping.s, { seconds: 1, playing: false });
  const held = play(stopped.s, { seconds: 1, playing: false });
  check('paused, it holds still', held.turned === 0 && held.s.angle === stopped.s.angle);
  // A seek of 0.45 s of song (a quarter turn) while playing.
  const before = one.s;
  const jumped = spinStep(before, { dt: FRAME, pos: before.pos + 0.45, playing: true, rate: 1 });
  check('a seek moves it at once by the song it skipped', near(((jumped.angle - before.angle) + 360) % 360, 90, 1e-6));
  const back = spinStep(before, { dt: FRAME, pos: before.pos - 1.8, playing: true, rate: 1 });
  check('a jump back (a loop pass, Cue) moves it back', near(back.angle, before.angle, 1e-6));
  // Stopped, a drag on the platter moves the song and the disc with the hand.
  const dragged = spinStep(stopped.s, { dt: FRAME, pos: stopped.s.pos + 0.1, playing: false, rate: 1 });
  check('stopped, a drag turns it with the hand', near(((dragged.angle - stopped.s.angle) + 360) % 360, 20, 1e-6));
  check('the angle stays between 0 and 360', [one, fast, stopped].every((x) => x.s.angle >= 0 && x.s.angle < 360));
  check('a long frame (a hidden tab) counts as at most 0.1 s', spinStep(rest, { dt: 30, pos: 0, playing: true, rate: 1 }).ease < 0.5);
}

// ── A deck's stems: mute and solo (#1219) ──
{
  const P = ['vocals', 'drums', 'bass', 'other'];
  const all = (v) => Object.fromEntries(P.map((p) => [p, v]));
  const heard = (on, solo) => P.filter((p) => partsHeard(P, on, solo)[p]).join();
  check('nothing muted or soloed: every stem heard', heard(all(true), all(false)) === 'vocals,drums,bass,other');
  check('missing maps count as on and not soloed', heard(undefined, undefined) === 'vocals,drums,bass,other' && heard({}, {}) === 'vocals,drums,bass,other');
  check('a muted stem is not heard', heard({ ...all(true), other: false }, all(false)) === 'vocals,drums,bass');
  check('one solo: only that stem', heard(all(true), { ...all(false), vocals: true }) === 'vocals');
  check('several solos: those stems together', heard(all(true), { ...all(false), vocals: true, drums: true }) === 'vocals,drums');
  check('a solo leaves the mutes as they were: clearing it restores them', (() => {
    const on = { ...all(true), bass: false };
    const during = heard(on, { ...all(false), vocals: true });
    const after = heard(on, all(false));
    return during === 'vocals' && after === 'vocals,drums,other';
  })());
  check('muted and soloed: still silent (mute is the last word)', heard({ ...all(true), vocals: false }, { ...all(false), vocals: true, drums: true }) === 'drums');
  check('every soloed stem muted: nothing heard, not everything', heard({ ...all(true), vocals: false }, { ...all(false), vocals: true }) === '');
  check('only true counts as soloed', heard(all(true), { vocals: 1, drums: 'yes' }) === 'vocals,drums,bass,other');
  check('one result per stem, nothing else', Object.keys(partsHeard(P, {}, { guitar: true })).join() === P.join() && heard({}, { guitar: true }) === 'vocals,drums,bass,other');
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
