// DJ Mode: a deck's clock and beat grid (static/js/dj/djDeckClock.js).
//
// Run:  node tests/js/dj-deck-clock.test.mjs

import {
  foldLoop, sourceAt, anchorAt, planPieces, beatIndexAt, beatTime, downbeatSet,
  localBpm, matchRate, alignTarget, beatLoop, nearestBeat, beatPhase, beatScale, lockRate,
  phaseOffset, smoothPhase, phaseState,
} from '../../static/js/dj/djDeckClock.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ''}`); }
};
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

// A steady grid: 120 BPM from 0.25 s, 400 beats.
const grid = Array.from({ length: 400 }, (_, i) => 0.25 + i * 0.5);

// ─── Clock ───
{
  const a = { c: 10, p: 30, rate: 1.04, loop: null };
  check('sourceAt runs at the anchor rate', near(sourceAt(a, 12), 32.08));
  check('sourceAt never reads before the anchor', near(sourceAt(a, 9), 30));
  const loop = { start: 30, end: 32 };
  check('foldLoop wraps past the end', near(foldLoop(32.5, loop), 30.5));
  check('foldLoop leaves a position before the end', foldLoop(31, loop) === 31);
  check('a looped anchor folds every pass', near(sourceAt({ c: 0, p: 30, rate: 1, loop }, 7), 31));
  const anchors = [{ c: 0, p: 0, rate: 1 }, { c: 5, p: 100, rate: 1 }];
  check('anchorAt picks the anchor in force', anchorAt(anchors, 4.9) === anchors[0] && anchorAt(anchors, 5) === anchors[1]);
}

// ─── Pieces ───
{
  const plan = planPieces({ c: 1, p: 3, untilC: 1 + 8 / 1.08, rate: 1.08, loop: null, chunkSec: 5, duration: 100 });
  check('a piece never crosses a chunk edge', plan.pieces.every((x) => x.offset + x.dur <= 5 + 1e-9));
  check('pieces follow each other without a gap', plan.pieces.every((x, i) => i === 0 || near(x.when, plan.pieces[i - 1].when + plan.pieces[i - 1].dur / 1.08)));
  check('pieces cover the context time asked for', plan.c >= 1 + 8 / 1.08 && plan.pieces.at(-1).when < 1 + 8 / 1.08);

  // A 4 beat loop: every pass is exactly 2 s of song, 2 / rate of context time.
  const loop = { start: 10.25, end: 12.25 };
  const looped = planPieces({ c: 0, p: 11, untilC: 7, rate: 1, loop, chunkSec: 5, duration: 100 });
  const restarts = looped.pieces.filter((x) => near(x.chunk * 5 + x.offset, 10.25));
  check('a loop restarts at its start', restarts.length >= 2);
  const passLen = restarts[1].when - restarts[0].when;
  check('a loop pass lasts exactly its length', near(passLen, 2, 1e-9), `pass ${passLen}`);
  check('a loop never plays past its end', looped.pieces.every((x) => x.chunk * 5 + x.offset + x.dur <= 12.25 + 1e-9));

  const ended = planPieces({ c: 0, p: 98, untilC: 10, rate: 1, loop: null, chunkSec: 5, duration: 100 });
  check('planning stops at the end of the song', ended.ended && near(ended.p, 100));
  const waiting = planPieces({ c: 0, p: 4, untilC: 10, rate: 1, loop: null, chunkSec: 5, duration: 100, has: (k) => k === 0 });
  check('planning stops at a chunk not yet loaded', waiting.waitingFor === 1 && waiting.pieces.length === 1);
  const whole = planPieces({ c: 0, p: 0, untilC: 3, rate: 1, loop: null, chunkSec: 100, duration: 100 });
  check('a song decoded whole is one chunk', whole.pieces.length === 1 && whole.pieces[0].chunk === 0);
}

// ─── Beat grid ───
{
  check('beatIndexAt finds the beat at or before', beatIndexAt(grid, 1.3) === 2 && beatIndexAt(grid, 0.1) === -1);
  check('beatTime extrapolates past the grid', near(beatTime(grid, 401), 0.25 + 401 * 0.5) && near(beatTime(grid, -1), -0.25));
  const plain = downbeatSet(grid, []);
  check('with no meter every fourth beat is a downbeat', plain.has(0) && plain.has(4) && !plain.has(2));
  const meter = downbeatSet(grid, [{ beat: 6, beats_per_bar: 4 }, { beat: 18, beats_per_bar: 3 }]);
  check('a meter counts backwards to the start', meter.has(2) && meter.has(6) && meter.has(14));
  check('a meter change moves the downbeats', meter.has(18) && meter.has(21) && !meter.has(22));
  check('localBpm reads the grid', near(localBpm(grid, 50), 120, 1e-6));
  const swing = grid.map((t, i) => t + (i % 2 ? 0.01 : 0));
  check('localBpm takes the median, not one interval', Math.abs(localBpm(swing, 50) - 120) < 3);
}

// ─── Matching ───
{
  const m = matchRate(124, 128.96);
  check('matchRate plays 124 at 128.96 at 1.04x', near(m.rate, 1.04, 1e-9) && m.ok && m.factor === 1);
  const half = matchRate(70, 140);
  check('half time matches at 1x (half the other deck)', near(half.rate, 1) && half.factor === 0.5);
  const far = matchRate(100, 130);
  check('out of reach is held to the range and said', near(far.rate, 1.08) && !far.ok);

  // A at 120 BPM heard at 10.3 s (its next downbeat, beat 20, is 10.25 + 0.5*... at 12.25).
  const aDown = downbeatSet(grid, []);
  const bGrid = Array.from({ length: 400 }, (_, i) => 0.1 + i * (60 / 125));
  const bDown = downbeatSet(bGrid, []);
  const rate = 120 / 125;
  const target = alignTarget({ aHeard: 10.3, aRate: 1, aBeats: grid, aDownbeats: aDown, bHeard: 20, bRate: rate, bBeats: bGrid, bDownbeats: bDown });
  // Seconds until A's next downbeat (12.25 s), then where B lands at that moment.
  const wait = 12.25 - 10.3;
  const landed = target + wait * rate;
  const j = beatIndexAt(bGrid, landed + 1e-6);
  check('alignTarget lands B on a downbeat when A reaches one', near(bGrid[j], landed, 1e-6) && bDown.has(j), `landed ${landed}`);
  check('alignTarget takes the shortest jump', Math.abs(target - 20) <= (4 * 60) / 125 / 2 + 1e-6, `target ${target}`);
}

// ─── Loops and cue points ───
{
  const l = beatLoop(grid, 10.4, 4);
  check('a 4 beat loop starts on the beat at or before the playhead', near(l.start, 10.25) && near(l.end, 12.25));
  check('a loop past the grid uses the extrapolated beats', near(beatLoop(grid, 199.9, 4).end, 0.25 + 403 * 0.5));
  check('nearestBeat snaps a cue point', near(nearestBeat(grid, 10.4), 10.25) && near(nearestBeat(grid, 10.6), 10.75));
}

// ─── Staying in step ───
{
  check('beatPhase is the beat and the way to the next', near(beatPhase(grid, 10.5), 20.5) && near(beatPhase(grid, 0.25), 0));
  const ibi = 0.5;
  const same = lockRate({ aPhase: 40, bPhase: 80, offset: 40, aRate: 1.04, aIbi: ibi, bIbi: ibi });
  check('in step, the follower takes the leader rate', near(same, 1.04));
  const slower = lockRate({ aPhase: 40, bPhase: 80, offset: 40, aRate: 1, aIbi: 0.5, bIbi: 0.51 });
  check('a slower passage is read faster to keep the beats per second', near(slower, 1.02));
  const ahead = lockRate({ aPhase: 40, bPhase: 80.1, offset: 40, aRate: 1, aIbi: ibi, bIbi: ibi });
  check('a follower ahead of the beat slows down', ahead < 1 && near(ahead, 0.975));
  const far = lockRate({ aPhase: 40, bPhase: 82, offset: 40, aRate: 1, aIbi: ibi, bIbi: ibi });
  check('the correction is held to 3%', near(far, 0.97));
  const fast = lockRate({ aPhase: 0, bPhase: 0, offset: 0, aRate: 1.08, aIbi: 0.5, bIbi: 0.6 });
  check('the rate is held to the fader reach', near(fast, 1.08));
}

// ─── Staying in step at half and double time ───
// The lock counts beats as the phase meter does (beatScale): a deck in half
// time against the other is counted in half beats. It compared raw beat
// phases, so a 70 BPM deck matched at 1x to a 140 BPM one was fed a rate of
// 2 (held to the fader's 1.08) and its error grew a beat every beat.
{
  check('beatScale: the same beat length counts 1 to 1', JSON.stringify(beatScale(0.5, 0.52)) === '{"a":1,"b":1}');
  check('beatScale: B twice as long is counted in half beats', JSON.stringify(beatScale(0.43, 0.86)) === '{"a":1,"b":2}');
  check('beatScale: A twice as long is counted in half beats', JSON.stringify(beatScale(1, 0.5)) === '{"a":2,"b":1}');
  const fast = Array.from({ length: 400 }, (_, i) => i * (60 / 140));
  const slow = Array.from({ length: 200 }, (_, i) => i * (60 / 70));
  const k = beatScale(60 / 140, 60 / 70);
  const held = lockRate({ aPhase: 20, bPhase: 10, offset: 0, aRate: 1, aIbi: 60 / 140, bIbi: 60 / 70, aScale: k.a, bScale: k.b });
  check('70 BPM in step with 140 BPM keeps 1x', near(held, 1, 1e-12), String(held));
  // Run the loop as djDecks.lockTick does, every 50 ms for 20 s, the
  // follower (70 BPM) starting in step and 1% fast.
  const run = (aBeats, bBeats, rA, rB0) => {
    let pa = 1;
    let pb = 0.5;
    let rB = rB0;
    const la = 60 / localBpm(aBeats, pa) / rA;
    const lb = 60 / localBpm(bBeats, pb) / rB;
    const s = beatScale(la, lb);
    const offset = Math.round(s.b * beatPhase(bBeats, pb) - s.a * beatPhase(aBeats, pa));
    let worst = 0;
    for (let i = 0; i < 400; i++) {
      pa += 0.05 * rA;
      pb += 0.05 * rB;
      const r = lockRate({
        aPhase: beatPhase(aBeats, pa), bPhase: beatPhase(bBeats, pb), offset, aRate: rA,
        aIbi: 60 / localBpm(aBeats, pa), bIbi: 60 / localBpm(bBeats, pb), aScale: s.a, bScale: s.b,
      });
      rB = r;
      const ph = phaseOffset({ aBeats, aPos: pa, aRate: rA, bBeats, bPos: pb, bRate: rB });
      if (i > 200) worst = Math.max(worst, Math.abs(ph.ms));
    }
    return { rB, worst };
  };
  const half = run(fast, slow, 1, 1.01);
  check('a 70 BPM deck locked to 140 BPM settles at 1x', near(half.rB, 1, 2e-3), JSON.stringify(half));
  check('and its beats stay on the leader\'s, within 5 ms on the meter', half.worst < 5, JSON.stringify(half));
  const dbl = run(slow, fast, 1, 1.01);
  check('a 140 BPM deck locked to 70 BPM settles at 1x too', near(dbl.rB, 1, 2e-3) && dbl.worst < 5, JSON.stringify(dbl));
}

// ── The phase meter ──
{
  // grid: 120 BPM from 0.25 s. A beat is 0.5 s, so 0.01 beat is 5 ms.
  const at = (k, frac) => 0.25 + (k + frac) * 0.5;
  const same = phaseOffset({ aBeats: grid, aPos: at(20, 0.02), bBeats: grid, bPos: at(40, 0) });
  check('A 10 ms further into its beat reads A ahead by 10 ms', near(same.ms, 10, 1e-6), JSON.stringify(same));
  const behind = phaseOffset({ aBeats: grid, aPos: at(20, 0), bBeats: grid, bPos: at(7, 0.04) });
  check('B further into its beat reads negative (B ahead)', near(behind.ms, -20, 1e-6));
  const lined = phaseOffset({ aBeats: grid, aPos: at(12, 0.3), bBeats: grid, bPos: at(30, 0.3) });
  check('the same place in the beat reads 0 ms', near(lined.ms, 0, 1e-9));
  // Wrap-around: A just after its beat, B just before its next one is B
  // late by a little, not A late by most of a beat.
  const wrap = phaseOffset({ aBeats: grid, aPos: at(5, 0.05), bBeats: grid, bPos: at(9, 0.95) });
  check('across a beat it wraps: 0.05 and 0.95 are 0.1 beat apart, A ahead', near(wrap.beats, 0.1, 1e-9) && near(wrap.ms, 50, 1e-6), JSON.stringify(wrap));
  const half = phaseOffset({ aBeats: grid, aPos: at(5, 0.5), bBeats: grid, bPos: at(9, 0) });
  check('exactly half a beat reads -0.5 beat, never +0.5', near(half.beats, -0.5, 1e-9));
  const justOver = phaseOffset({ aBeats: grid, aPos: at(5, 0.51), bBeats: grid, bPos: at(9, 0) });
  check('just over half a beat ahead is just under half a beat behind', near(justOver.beats, -0.49, 1e-9));
  // Different BPMs: B is 100 BPM (0.6 s beats) played at 1.2x, so both
  // beats last 0.5 s of real time.
  const slow = Array.from({ length: 300 }, (_, i) => 0.1 + i * 0.6);
  const mixed = phaseOffset({ aBeats: grid, aPos: at(10, 0.1), aRate: 1, bBeats: slow, bPos: 0.1 + 20 * 0.6, bRate: 1.2 });
  check('different BPMs: 0.1 beat at 0.5 s real beats is 50 ms', near(mixed.ms, 50, 1e-6), JSON.stringify(mixed));
  const faster = phaseOffset({ aBeats: grid, aPos: at(10, 0.1), aRate: 1.08, bBeats: grid, bPos: at(3, 0), bRate: 1.08 });
  check('at 1.08x a beat is shorter in real time, so the same phase is fewer ms', near(faster.ms, 50 / 1.08, 1e-6));
  // Half and double time: 120 BPM against the same grid at 0.5x (60 BPM).
  // B's every beat lands on one of A's, so in step is 0 ms on every beat of
  // A's, not only every other one; out of step reads against A's beat.
  {
    const inStep = [0, 0.25, 0.5, 0.75, 1, 1.5].map((x) => phaseOffset({ aBeats: grid, aPos: 0.25 + 2 * x, aRate: 1, bBeats: grid, bPos: 0.25 + x, bRate: 0.5 }));
    check('half time in step reads 0 ms all through the beat', inStep.every((r) => near(r.ms, 0, 1e-6)), JSON.stringify(inStep.map((r) => r.ms)));
    const swapped = phaseOffset({ aBeats: grid, aPos: 0.25 + 3.3, aRate: 0.5, bBeats: grid, bPos: 0.25 + 6.6, bRate: 1 });
    check('double time the other way round too', near(swapped.ms, 0, 1e-6));
    const late = phaseOffset({ aBeats: grid, aPos: 0.25 + 2 * 1.3 + 0.02, aRate: 1, bBeats: grid, bPos: 0.25 + 1.3, bRate: 0.5 });
    check('half time 20 ms apart reads 20 ms, A ahead', near(late.ms, 20, 1e-6) && near(late.beatMs, 500, 1e-6), JSON.stringify(late));
  }
  check('without a grid on either deck there is no reading', phaseOffset({ aBeats: null, aPos: 1, bBeats: grid, bPos: 1 }) === null && phaseOffset({ aBeats: grid, aPos: 1, bBeats: [], bPos: 1 }) === null);
  check('the states: 10 ms lined, 30 ms close, past it off', phaseState(-10) === 'lined' && phaseState(10.5) === 'close' && phaseState(-30) === 'close' && phaseState(31) === 'off');
  // Smoothing on the circle: from +0.49 a reading of -0.49 stays near half a
  // beat, it does not swing through 0.
  let s = smoothPhase(null, 0.49, 0);
  s = smoothPhase(s, -0.49, 1 / 60);
  check('smoothing across the wrap stays near half a beat', Math.abs(s.beats) > 0.45, String(s.beats));
  let t = smoothPhase(null, 0, 0);
  for (let i = 0; i < 120; i++) t = smoothPhase(t, 0.1, 1 / 60);
  check('smoothing settles on a steady reading within 2 s', near(t.beats, 0.1, 1e-3), String(t.beats));
  const one = smoothPhase(smoothPhase(null, 0, 0), 0.1, 1 / 60);
  check('one frame moves only part of the way (readable, not jumpy)', one.beats > 0 && one.beats < 0.02, String(one.beats));
}

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail) process.exit(1);
