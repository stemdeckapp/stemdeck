// DJ Mode: a join's fades and its Free length (static/js/dj/djModel.js,
// static/js/dj/djPlan.js).
//
// These checks hold:
//   - the default fades play exactly what every join played before them:
//     the same crossfader points at the same times, both songs on the one
//     even, equal-power travel, bit for bit (the old schedule is rebuilt
//     here from blendPlan and compared);
//   - each curve's gains (linear, smooth, equal power) and where each fade
//     starts and ends, with a schedule point on each corner;
//   - a bass swap and a cut have no fades, whatever is stored;
//   - a Free length: whole beats for a glide (the beats stay locked on both
//     grids), any length in ms for a cut, and the Timeline's maths for its
//     edge (drag and arrow keys) and its fade handles;
//   - cleanJoin keeps only usable fields, and leaves the defaults out.
// The DOM and Web Audio are not tested here.
//
// Run:  node tests/js/dj-join-shape.test.mjs

import {
  cleanJoin, isDefaultJoin, sameJoin, isFreeJoin, joinFade, fadeTravel, fadeGains, blendPlan, crossfadeGains,
  DEFAULT_FADE, FADE_MIN, JOIN_BEATS_MAX, JOIN_MS_MAX, setJoin,
} from '../../static/js/dj/djModel.js';
import {
  songBeats, posAtBeat, planJoin, joinBeatAt, joinStateAt, joinSchedule, joinGainsAt, joinTimeAtBeat, planSet, planBoxes,
  freeLengthAt, stepFreeLength, fadeTime, fadeFracAt, stepFade, XF_POINTS_PER_BEAT,
} from '../../static/js/dj/djPlan.js';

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
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

function grid(bpm, duration, { offset = 0, down = 0, jitter = 0 } = {}) {
  const beats = [];
  let t = offset;
  for (let i = 0; t <= duration + 60 / bpm; i++) {
    beats.push(t);
    t += 60 / bpm + (jitter ? (i % 2 ? jitter : -jitter) : 0);
  }
  return { beats, bars: [{ beat: down, beats_per_bar: 4 }], bpm };
}
const song = (id, bpm, duration, opts = {}) => ({ id, bpm, duration, grid: grid(bpm, duration, opts) });
const side = (s) => ({ id: s.id, g: songBeats(s) });

// The crossfader schedule every join had before fades: a point at the
// start, XF_POINTS_PER_BEAT a beat on the glide's beats, each at
// blendPlan's even travel, and 1 at the end.
function oldGlideXf(pj, h0, t0 = 0) {
  const xf = [{ at: h0 + t0, x: blendPlan(pj.playStyle, 0).x }];
  pj.steps.forEach((s, k) => {
    for (let q = 0; q < XF_POINTS_PER_BEAT; q++) {
      const t = s.t + (q / XF_POINTS_PER_BEAT) * s.dur;
      if (t <= t0 + 1e-9) continue;
      xf.push({ at: h0 + t, x: blendPlan(pj.playStyle, (k + q / XF_POINTS_PER_BEAT) / pj.beats).x });
    }
  });
  xf.push({ at: h0 + pj.dur, x: 1 });
  return xf;
}

// ─── The default fades are the even crossfade, bit for bit ───

{
  const out = side(song('a', 120, 200));
  const into = side(song('b', 124, 200, { offset: 0.2 }));
  for (const style of ['blend', 'vocalsOut', 'drumsOut', 'bassSwap']) {
    for (const join of [{ bars: 16, style }, { bars: 16, style, fadeOut: 0, fadeIn: 1, curve: 'power' }]) {
      const pj = planJoin(out, into, join);
      const sch = joinSchedule(pj, 100);
      const old = oldGlideXf(pj, 100);
      const same = sch.xf.length === old.length && sch.xf.every((p, i) => p.at === old[i].at && p.x === old[i].x && p.xOut === p.x && p.xIn === p.x);
      check(`${style}${join.curve ? ' (defaults written out)' : ''}: the same crossfader points, at the same times, both songs on the one travel`, pj.glide && same, `${sch.xf.length} vs ${old.length}`);
    }
  }
  // The decks put each song's travel on its own channel (djDecks arm, djMixer
  // scheduleCross): with the default fades each channel's gain is the one
  // crossfadeGains gave the single crossfader before.
  const pj = planJoin(out, into, { bars: 8 });
  const sch = joinSchedule(pj, 0);
  const x0 = -1;
  const x1 = 1;
  const place = (v) => x0 + (x1 - x0) * v;
  const gainsSame = sch.xf.every((p) => {
    const before = crossfadeGains(place(p.x));
    return crossfadeGains(place(p.xOut)).a === before.a && crossfadeGains(place(p.xIn)).b === before.b;
  });
  check('each deck\'s gain at each point is the one the single crossfader gave', gainsSame);
  // Started part way (the Timeline's Play inside a transition).
  const t0 = pj.dur * 0.37;
  const late = joinSchedule(pj, 50, t0);
  const oldLate = oldGlideXf(pj, 50, t0);
  oldLate[0].x = joinStateAt(pj, t0).x;
  check('started part way: the same points as before', late.xf.length === oldLate.length && late.xf.every((p, i) => p.at === oldLate[i].at && p.x === oldLate[i].x));
  // joinStateAt, which the decks show and a hand takes over from.
  let worst = 0;
  for (let k = 0; k <= 200; k++) {
    const t = (k / 200) * pj.dur;
    const st = joinStateAt(pj, t);
    const want = t >= pj.dur ? 1 : blendPlan(pj.playStyle, joinBeatAt(pj, t) / pj.beats).x;
    worst = Math.max(worst, Math.abs(st.x - want), Math.abs(st.xOut - st.x), Math.abs(st.xIn - st.x));
  }
  check('joinStateAt: both songs on the even travel all through', worst === 0, `${worst}`);
  check('default fadeTravel is f itself, exactly', [0, 0.1, 0.33, 0.5, 0.999, 1].every((f) => fadeTravel(DEFAULT_FADE, f).xOut === f && fadeTravel(DEFAULT_FADE, f).xIn === f));
}

// ─── The curves and where each fade starts and ends ───

{
  const lin = { fadeOut: 0, fadeIn: 1, curve: 'linear' };
  check('linear: the gains are straight lines', [0, 0.2, 0.5, 0.8, 1].every((f) => near(fadeGains(lin, f).in, f, 1e-12) && near(fadeGains(lin, f).out, 1 - f, 1e-12)));
  const sm = { fadeOut: 0, fadeIn: 1, curve: 'smooth' };
  const S = (p) => p * p * (3 - 2 * p);
  check('smooth: the gains follow an S', [0, 0.2, 0.5, 0.8, 1].every((f) => near(fadeGains(sm, f).in, S(f), 1e-12) && near(fadeGains(sm, f).out, 1 - S(f), 1e-12)));
  check('equal power: the gains are a quarter sine and cosine', [0, 0.3, 0.7, 1].every((f) => near(fadeGains(DEFAULT_FADE, f).in, Math.sin((f * Math.PI) / 2), 1e-12) && near(fadeGains(DEFAULT_FADE, f).out, Math.cos((f * Math.PI) / 2), 1e-12)));
  check('equal power keeps the summed power at 1', [0.1, 0.5, 0.9].every((f) => near(fadeGains(DEFAULT_FADE, f).in ** 2 + fadeGains(DEFAULT_FADE, f).out ** 2, 1, 1e-12)));
  const late = { fadeOut: 0.5, fadeIn: 0.25, curve: 'linear' };
  check('a fade-out from half way: full until then, silent at the end', fadeGains(late, 0.1).out === 1 && fadeGains(late, 0.5).out === 1 && near(fadeGains(late, 0.75).out, 0.5, 1e-12) && near(fadeGains(late, 1).out, 0, 1e-12));
  check('a fade-in over the first quarter: full from there on', near(fadeGains(late, 0.125).in, 0.5, 1e-12) && fadeGains(late, 0.25).in === 1 && fadeGains(late, 0.9).in === 1);
  const mono = (fade) => {
    let po = 2;
    let pi = -1;
    for (let k = 0; k <= 100; k++) {
      const g = fadeGains(fade, k / 100);
      if (g.out > po + 1e-12 || g.in < pi - 1e-12) return false;
      po = g.out;
      pi = g.in;
    }
    return true;
  };
  check('every curve only falls for the playing song and only rises for the next', ['linear', 'smooth', 'power'].every((c) => mono({ fadeOut: 0.3, fadeIn: 0.6, curve: c })));

  const out = side(song('a', 120, 200));
  const into = side(song('b', 120, 200));
  const pj = planJoin(out, into, { bars: 8, fadeOut: 0.4, fadeIn: 0.55, curve: 'smooth' });
  check('the plan carries the join\'s fades', pj.fade && pj.fade.fadeOut === 0.4 && pj.fade.fadeIn === 0.55 && pj.fade.curve === 'smooth');
  const sch = joinSchedule(pj, 0);
  const tOut = joinTimeAtBeat(pj, 0.4 * pj.beats);
  const tIn = joinTimeAtBeat(pj, 0.55 * pj.beats);
  check('the schedule has a point on each fade\'s corner', sch.xf.some((p) => near(p.at, tOut, 1e-9) && p.xOut === 0) && sch.xf.some((p) => near(p.at, tIn, 1e-9) && near(p.xIn, 1, 1e-12)));
  check('the schedule\'s points are in time order', sch.xf.every((p, i) => i === 0 || p.at >= sch.xf[i - 1].at));
  check('before the fade-out starts the playing song is at full level', sch.xf.filter((p) => p.at <= tOut + 1e-9).every((p) => p.xOut === 0));
  check('after the fade-in ends the next song is at full level', sch.xf.filter((p) => p.at >= tIn - 1e-9).every((p) => near(p.xIn, 1, 1e-12)));
  check('the crossfader the decks show is the mean of the two travels', sch.xf.every((p) => near(p.x, (p.xOut + p.xIn) / 2, 1e-12)));
  const g0 = joinGainsAt(pj, 0);
  const g1 = joinGainsAt(pj, pj.dur);
  check('joinGainsAt: the playing song full and the next silent at the start, the other way at the end', near(g0.out, 1) && near(g0.in, 0) && near(g1.out, 0) && near(g1.in, 1));

  const swap = planJoin(out, into, { bars: 8, style: 'bassSwap', fadeOut: 0.4, fadeIn: 0.55 });
  const swapPlain = planJoin(out, into, { bars: 8, style: 'bassSwap' });
  const swapSame = joinSchedule(swap, 0).xf.every((p, i) => p.at === joinSchedule(swapPlain, 0).xf[i].at && p.xOut === p.x && p.xIn === p.x);
  check('a bass swap has no fades: its stored fades change nothing', swap.fade === null && swapSame);
  const cut = planJoin(out, into, { bars: 8, style: 'cut', fadeOut: 0.4 });
  check('a cut has no fades', cut.fade === null && !cut.glide);
  check('joinFade: none for a bass swap or a cut, the defaults for a blend', joinFade({ style: 'bassSwap' }) === null && joinFade({ style: 'cut' }) === null && JSON.stringify(joinFade({ style: 'blend' })) === JSON.stringify(DEFAULT_FADE));
}

// ─── The fade handles on the Timeline ───

{
  const pj = planJoin(side(song('a', 120, 200)), side(song('b', 120, 200)), { bars: 4, fadeOut: 0.25 });
  check('a handle sits at its fraction of the overlap, in its beats', near(fadeTime(pj, 0.25), joinTimeAtBeat(pj, 4)) && near(fadeTime(pj, 0.5), pj.dur / 2, 1e-9));
  const k3 = (f) => Math.round(f * 1000) / 1000;
  check('dragged with Snap on, a handle lands on a whole beat (kept to a thousandth)', fadeFracAt(pj, joinTimeAtBeat(pj, 5.4), 'out', true) === k3(5 / 16));
  check('dragged with Snap off, it lands where it is let go (to a thousandth)', fadeFracAt(pj, joinTimeAtBeat(pj, 5.4), 'out', false) === Math.round((5.4 / 16) * 1000) / 1000);
  check('the fade-out never starts at the very end, the fade-in never ends at the very start', fadeFracAt(pj, pj.dur, 'out', false) === 1 - FADE_MIN && fadeFracAt(pj, 0, 'in', false) === FADE_MIN);
  check('an arrow key moves a handle a beat', stepFade(pj, 0.25, 'out', 1) === k3(5 / 16) && stepFade(pj, 0.25, 'out', -1) === k3(3 / 16));
  check('a handle kept a thousandth off its beat still moves a whole beat each way', stepFade(pj, k3(5 / 16), 'out', -1) === 0.25 && stepFade(pj, k3(5 / 16), 'out', 1) === k3(6 / 16));
  check('between beats, an arrow key goes to the next whole beat that way', stepFade(pj, 0.3, 'out', 1) === k3(5 / 16) && stepFade(pj, 0.3, 'out', -1) === 4 / 16);
  check('an arrow key never takes a handle past its limit', stepFade(pj, 1 - FADE_MIN, 'out', 1) === 1 - FADE_MIN && stepFade(pj, 0, 'out', -1) === 0 && stepFade(pj, 1 / 16, 'in', -1) === FADE_MIN);
}

// ─── A Free length ───

{
  const out = side(song('a', 120, 200));
  const into = side(song('b', 124, 200, { offset: 0.1 }));
  const free = planJoin(out, into, { bars: 16, beats: 22 });
  check('a Free length of 22 beats glides over 22 beats', free.glide && free.free && free.beats === 22 && free.steps.length === 22);
  const downbeats = free.steps.every((x, k) => k % 4 !== 0 || near(x.outPos, posAtBeat(out.g, free.outIdx + k), 1e-9));
  check('its downbeats stay locked on the playing song\'s grid', downbeats && near(free.outEnd, posAtBeat(out.g, free.outIdx + 22), 1e-9));
  check('and the next song ends it on its own grid', near(free.inEnd, posAtBeat(into.g, free.inIdx + 22 * free.factor), 1e-9));
  const held = planJoin(side(song('s', 120, 10)), side(song('t', 120, 200)), { bars: 16, beats: 30 });
  check('a Free length longer than the song is held to the whole beats it has (not whole bars)', held.beats === 20 && held.free, `${held.beats}`);
  const cut = planJoin(out, into, { bars: 4, style: 'cut', ms: 1250, outAt: 100, outFor: 'a' });
  check('a Free cut lasts its ms, on no beat', !cut.glide && cut.free && near(cut.dur, 1.25) && near(cut.inStartsAt, 1.25) && near(cut.outEnd, 101.25));
  check('its beats are where the jump falls on the grid (2.5 at 120 BPM)', near(cut.beats, 2.5, 1e-9));
  const tooLong = planJoin(out, into, { bars: 4, style: 'cut', ms: JOIN_MS_MAX, outAt: 195, outFor: 'a' });
  check('a Free cut is held to what is left of the song', near(tooLong.dur, 5, 1e-9));
  const zero = planJoin(out, into, { bars: 4, style: 'cut', ms: 0, outAt: 100, outFor: 'a' });
  const zs = joinSchedule(zero, 10);
  check('a 0 ms cut jumps at outAt, the crossfader still moving over CUT_SEC', zero.dur === 0 && zs.xf.length === 1 && zs.xf[0].x === 1);
  const blendMs = planJoin(out, into, { bars: 8, ms: 900 });
  check('ms is a cut\'s only: a blend with ms keeps its bars', blendMs.glide && blendMs.beats === 32 && !blendMs.free);
  const beatsCut = planJoin(out, into, { bars: 8, style: 'cut', beats: 6, outAt: 100, outFor: 'a' });
  check('beats is not a cut\'s Free length: a cut with beats plays those beats, not Free', !beatsCut.free && beatsCut.beats === 6 && near(beatsCut.dur, 3));

  // The set's plan draws a Free length where Auto-mix plays it.
  const plan = planSet([song('a', 120, 200), song('b', 120, 200)], [{ bars: 16, beats: 10, outAt: 50, outFor: 'a' }]);
  check('the Timeline draws a Free transition as long as it plays', near(planBoxes(plan).regions[0].width, plan.joins[0].dur) && near(plan.joins[0].dur, 5));

  // The overlap's edge, dragged.
  const pj = planJoin(out, side(song('c', 120, 200)), { bars: 8 }); // 32 beats of 0.5 s
  check('dragged to 9.1 s with Snap on: whole bars (20 beats)', freeLengthAt(pj, 9.1, true).beats === 20);
  check('dragged to 9.1 s with Snap off: whole beats (18)', freeLengthAt(pj, 9.1, false).beats === 18);
  check('dragged past the end: the beats go on at the last beat\'s length', freeLengthAt(pj, 20.2, false).beats === 40);
  check('never under a beat, or a bar with Snap on', freeLengthAt(pj, 0, false).beats === 1 && freeLengthAt(pj, 0, true).beats === 4);
  check('never over the most beats', freeLengthAt(pj, 1e6, false).beats === JOIN_BEATS_MAX);
  const cpj = planJoin(out, into, { bars: 4, style: 'cut', outAt: 100, outFor: 'a' });
  check('a cut dragged with Snap off: any length in ms', freeLengthAt(cpj, 1.2345, false, out.g).ms === 1235);
  check('a cut dragged with Snap on: to the playing song\'s nearest bar', freeLengthAt(cpj, 2.7, true, out.g).ms === 2000);

  // The edge's arrow keys.
  check('Snap on: a bar longer or shorter', stepFreeLength(pj, 1, true).beats === 36 && stepFreeLength(pj, -1, true).beats === 28);
  check('Snap off: a beat longer or shorter', stepFreeLength(pj, 1, false).beats === 33 && stepFreeLength(pj, -1, false).beats === 31);
  const odd = planJoin(out, side(song('c', 120, 200)), { bars: 8, beats: 22 });
  check('from 22 beats with Snap on: onto the next whole bar each way', stepFreeLength(odd, 1, true).beats === 24 && stepFreeLength(odd, -1, true).beats === 20);
  check('never under a beat, or a bar with Snap on', stepFreeLength(planJoin(out, into, { bars: 8, beats: 1 }), -1, false).beats === 1 && stepFreeLength(planJoin(out, into, { bars: 8, beats: 4 }), -1, true).beats === 4);
  check('a cut, Snap on: to the next bar after the jump', stepFreeLength(cpj, 1, true, out.g).ms === 10000 && stepFreeLength(cpj, -1, true, out.g).ms === 6000);
  check('a cut, Snap off: a beat', stepFreeLength(cpj, 1, false, out.g).ms === 8500 && stepFreeLength(cpj, -1, false, out.g).ms === 7500);
  const cutOff = planJoin(out, into, { bars: 4, style: 'cut', ms: 1250, outAt: 100, outFor: 'a' });
  check('a cut between beats, Snap off: onto the next whole beat', stepFreeLength(cutOff, 1, false, out.g).ms === 1500 && stepFreeLength(cutOff, -1, false, out.g).ms === 1000);
}

// ─── A join's fields, as cleanJoin keeps them ───

{
  const j = cleanJoin({ bars: 8, style: 'blend', beats: 22, ms: 1500, fadeOut: 0.12345, fadeIn: 0.8, curve: 'linear' });
  check('a Free length, fades and curve are kept (fades to a thousandth)', j.beats === 22 && j.ms === 1500 && j.fadeOut === 0.123 && j.fadeIn === 0.8 && j.curve === 'linear');
  const bad = cleanJoin({ bars: 8, style: 'blend', beats: 0, ms: -1, fadeOut: 0.99, fadeIn: 0.01, curve: 'wobbly' });
  check('unusable ones are left out', ['beats', 'ms', 'fadeOut', 'fadeIn', 'curve'].every((k) => bad[k] === undefined));
  const odd = cleanJoin({ bars: 8, beats: 4.5, ms: '100', fadeOut: true, fadeIn: NaN, curve: 3 });
  check('a non-integer length or a non-number fade is left out', ['beats', 'ms', 'fadeOut', 'fadeIn', 'curve'].every((k) => odd[k] === undefined));
  check('the most beats and ms are kept, one more is not', cleanJoin({ beats: JOIN_BEATS_MAX }).beats === JOIN_BEATS_MAX && cleanJoin({ beats: JOIN_BEATS_MAX + 1 }).beats === undefined && cleanJoin({ ms: JOIN_MS_MAX }).ms === JOIN_MS_MAX && cleanJoin({ ms: JOIN_MS_MAX + 1 }).ms === undefined);
  const defs = cleanJoin({ bars: 16, style: 'blend', fadeOut: 0, fadeIn: 1, curve: 'power' });
  check('the default fades are not kept: the join is the default one', defs.fadeOut === undefined && defs.fadeIn === undefined && defs.curve === undefined && isDefaultJoin(defs));
  check('sameJoin tells fades, curves and lengths apart', !sameJoin({ fadeOut: 0.2 }, {}) && !sameJoin({ curve: 'linear' }, {}) && !sameJoin({ beats: 9 }, {}) && sameJoin({ curve: 'power' }, {}));
  check('isFreeJoin: ms for a cut, beats for the others', isFreeJoin({ style: 'cut', ms: 10 }) && !isFreeJoin({ style: 'cut', beats: 10 }) && isFreeJoin({ style: 'blend', beats: 10 }) && !isFreeJoin({ style: 'blend', ms: 10 }));
  const set = setJoin({ songs: ['a', 'b'], joins: {} }, 'b', { bars: 16, style: 'blend', curve: 'smooth' });
  check('a join with only a curve changed is stored', set.joins.b?.curve === 'smooth');
  const back = setJoin(set, 'b', { bars: 16, style: 'blend', curve: 'power' });
  check('set back on the default curve, it is not stored any more', back.joins.b === undefined);
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
