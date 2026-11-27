// DJ Mode: a deck's clock and beat grid (static/js/dj/djDeckClock.js).
//
// Run:  node tests/js/dj-deck-clock.test.mjs

import {
  foldLoop, sourceAt, anchorAt, planPieces, beatIndexAt, beatTime, downbeatSet,
  localBpm, matchRate, alignTarget, beatLoop, nearestBeat, beatPhase, lockRate,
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

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail) process.exit(1);
