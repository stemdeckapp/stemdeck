// DJ Mode: the set's plan (static/js/dj/djPlan.js).
//
// One plan is drawn by the Timeline and played by Auto-mix. These checks
// hold the plan's maths: where a join starts by default (outAt) and where
// the next song starts (inFrom), the tempo glide (each song at its own
// tempo, the two gliding to meet, beat for beat on their own grids, within
// the speed faders' reach), the cut a join falls back to, the schedule
// Auto-mix puts on the audio clock (all of it, or from a point inside it),
// and that the Timeline's boxes and Auto-mix's scheduled times are the
// same numbers. The DOM and Web Audio are not tested here.
//
// Run:  node tests/js/dj-plan.test.mjs

import {
  SPEED_RANGE, ARM_LEAD_SEC, armDue, CUT_SEC, GRID_SLIP, songBeats, posAtBeat, beatAt, snapToBar, stepBar,
  planJoin, joinBeatAt, joinStateAt, joinSchedule, planSet, songTimeAt, setTimeOf, songAt, joinAt, planBoxes,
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

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

// A beat grid as the server gives it: beats every 60/bpm seconds from
// `offset`, the first downbeat at beat `down` (4 beats a bar). `uneven`
// gives each beat its own length, as a live drummer's and a real grid's
// are: a share of the beat (-0.03 is 3 percent short) by beat index.
function grid(bpm, duration, { offset = 0, down = 0, jitter = 0, uneven = null } = {}) {
  const beats = [];
  let t = offset;
  for (let i = 0; t <= duration + 60 / bpm; i++) {
    beats.push(t);
    t += (60 / bpm) * (1 + (uneven ? uneven(i) : 0)) + (jitter ? (i % 2 ? jitter : -jitter) : 0);
  }
  return { beats, bars: [{ beat: down, beats_per_bar: 4 }], bpm };
}
// A fixed pseudo-random share in [-1, 1] for beat i (the same every run).
const wobble = (i) => ((((Math.sin(i * 12.9898 + 4.1414) * 43758.5453) % 1) + 1) % 1) * 2 - 1;
// The largest change of speed from one step of a glide to the next.
const worstStep = (pj) => pj.steps.reduce((w, x, k) => (k ? Math.max(w, Math.abs(x.outRate - pj.steps[k - 1].outRate), Math.abs(x.inRate - pj.steps[k - 1].inRate)) : w), 0);
// The largest distance of either song from its own grid at a downbeat of
// the glide and at its end, where the decks' steps put it.
function worstDownbeat(pj, og, ig) {
  let w = Math.max(Math.abs(pj.outEnd - posAtBeat(og, pj.outIdx + pj.beats)), Math.abs(pj.inEnd - posAtBeat(ig, pj.inIdx + pj.beats * pj.factor)));
  pj.steps.forEach((x, k) => {
    if (k % 4) return;
    w = Math.max(w, Math.abs(x.outPos - posAtBeat(og, pj.outIdx + k)), Math.abs(x.inPos - posAtBeat(ig, pj.inIdx + k * pj.factor)));
  });
  const last = pj.steps.at(-1);
  return Math.max(w, Math.abs(last.outPos + last.outRate * last.dur - pj.outEnd), Math.abs(last.inPos + last.inRate * last.dur - pj.inEnd));
}
const song = (id, bpm, duration, opts = {}) => ({ id, bpm, duration, grid: bpm ? grid(bpm, duration, opts) : null, sections: opts.sections });
const side = (s) => ({ id: s.id, g: songBeats(s), sections: s.sections });

// ─── A song's beats ───

{
  const g = songBeats(song('a', 120, 200));
  check('a song with a grid counts on its grid', g.real && g.tempo && g.bpm === 120 && near(g.beats[3], 1.5));
  const f = songBeats({ id: 'b', bpm: 100, duration: 30 });
  check('a song with a BPM and no grid gets an even grid at its BPM', !f.real && f.tempo && near(f.beats[1] - f.beats[0], 0.6) && f.beats.at(-1) >= 30);
  const n = songBeats({ id: 'c', duration: 30 });
  check('a song with no tempo is counted at 120 BPM and marked without tempo', !n.tempo && n.bpm === 120);
  check('posAtBeat and beatAt are each other\'s inverse', near(beatAt(g, posAtBeat(g, 37.25)), 37.25));
  check('snapToBar lands on the nearest bar (2 s at 120 BPM)', near(snapToBar(g, 4.9), 4) && near(snapToBar(g, 5.1), 6));
  check('stepBar moves a bar on, and a bar back from a bar line', near(stepBar(g, 4, 1), 6) && near(stepBar(g, 4, -1), 2) && near(stepBar(g, 5, -1), 4));
}

// ─── Where a join starts, by default and as prepared ───

{
  const out = side(song('a', 120, 200));
  const into = side(song('b', 120, 200, { offset: 0.3, down: 2 }));
  const pj = planJoin(out, into, { bars: 16 });
  check('default outAt: the bar that leaves the join\'s bars to the end (200 s - 32 s)', near(pj.outAt, 168), `${pj.outAt}`);
  check('default inFrom: the incoming song\'s first downbeat', near(pj.inFrom, 0.3 + 2 * 0.5), `${pj.inFrom}`);
  const sec = side(song('a', 120, 200, { sections: [{ start: 0 }, { start: 150.2 }, { start: 190 }] }));
  check('default outAt: the last section boundary with room, on its bar', near(planJoin(sec, into, { bars: 16 }).outAt, 150), `${planJoin(sec, into, { bars: 16 }).outAt}`);
  const set = planJoin(out, into, { bars: 16, outAt: 100, outFor: 'a', inFrom: 8.3 });
  check('a prepared outAt and inFrom are played exactly', near(set.outAt, 100) && near(set.inFrom, 8.3));
  const other = planJoin(out, into, { bars: 16, outAt: 100, outFor: 'zz' });
  check('an outAt set for another outgoing song is not used', near(other.outAt, 168));
  const early = planJoin(out, into, { bars: 16, outAt: 10, outFor: 'a' }, { outMin: 40 });
  check('a join never starts before the song\'s own incoming join ends', early.outAt >= 40 - 1e-6 && near(early.outAt, 40));
  const late = planJoin(out, into, { bars: 16, outAt: 190, outFor: 'a' });
  check('a join set 10 s before the end is held to the 5 whole bars that fit', late.beats === 20 && late.bars === 16, `${late.beats}`);
  const short = planJoin(side(song('s1', 120, 6)), side(song('s2', 120, 6)), { bars: 16 });
  check('two 6 s songs: 16 bars held to the 3 bars they have', short.beats === 12 && near(short.outAt, 0), `${short.beats} ${short.outAt}`);
}

// ─── The tempo glide ───

{
  const out = side(song('a', 120, 200));
  const into = side(song('b', 126, 200));
  const pj = planJoin(out, into, { bars: 16, style: 'bassSwap' });
  const s = pj.steps;
  check('120 to 126 BPM (5%) glides', pj.glide && pj.why === null && pj.playStyle === 'bassSwap' && s.length === 64);
  check('the incoming song starts at the outgoing tempo (rate 120/126)', near(s[0].inRate, 120 / 126, 1e-3) && near(s[0].outRate, 1, 1e-3), `${s[0].inRate}`);
  check('by the end the incoming song is at its own tempo and the outgoing one has met it', near(s.at(-1).inRate, 1, 1e-3) && near(s.at(-1).outRate, 126 / 120, 1e-3));
  check('the glide rises: no step goes back by more than 0.01%', s.every((x, k) => k === 0 || x.outRate >= s[k - 1].outRate - 1e-4));
  check('no jump in speed: each step within 0.3% of the last', worstStep(pj) < 0.003, `${worstStep(pj)}`);
  check('every downbeat of both songs lands exactly on its grid', worstDownbeat(pj, out.g, into.g) < 1e-9, `${worstDownbeat(pj, out.g, into.g)}`);
  check('the steps follow each other with no gap', s.every((x, k) => k === 0 || near(x.t, s[k - 1].t + s[k - 1].dur, 1e-9)) && near(pj.dur, s.at(-1).t + s.at(-1).dur, 1e-9));
  check('it lasts between 64 beats at 126 and at 120 BPM', pj.dur > 64 * 60 / 126 && pj.dur < 32, `${pj.dur}`);
  check('every speed is inside the faders\' reach', s.every((x) => Math.abs(x.outRate - 1) <= SPEED_RANGE / 100 + 1e-9 && Math.abs(x.inRate - 1) <= SPEED_RANGE / 100 + 1e-9));
  check('the songs overlap for the whole glide', near(pj.overlap, pj.dur) && pj.inStartsAt === 0);

  const drift = side(song('d', 120, 200, { jitter: 0.004 }));
  const pd = planJoin(drift, into, { bars: 8 });
  check('a drifting grid stays locked: every downbeat on its own grid', pd.glide && worstDownbeat(pd, drift.g, into.g) < 1e-9);

  const half = planJoin(side(song('h', 140, 200)), side(song('i', 70, 200)), { bars: 8 });
  check('140 into 70 BPM counts half time and glides at rate 1', half.glide && half.factor === 0.5 && half.steps.every((x) => near(x.inRate, 1, 1e-6)), `${half.factor}`);

  const same = planJoin(out, side(song('c', 120, 200)), { bars: 8 });
  check('two songs at one tempo: every step at rate 1, 8 bars in 16 s', same.steps.every((x) => near(x.outRate, 1) && near(x.inRate, 1)) && near(same.dur, 16));
}

// ─── Uneven beats: a live drummer, a grid with a short beat ───

{
  // Each beat up to 3 percent long or short, and one beat of the incoming
  // song 5 percent short, 120 into 126 BPM (5 percent apart). Followed beat
  // by beat, a speed would need more than the faders' 8 percent; the
  // songs' local tempos need about 5.
  const out = side(song('u', 120, 200, { uneven: (i) => 0.03 * wobble(i) }));
  const into = side(song('v', 126, 200, { uneven: (i) => (i === 10 ? -0.05 : 0.03 * wobble(i + 500)) }));
  const pj = planJoin(out, into, { bars: 16, style: 'blend', inFrom: 0 });
  check('uneven beats 5% apart: the glide is chosen, not a cut', pj.glide && pj.why === null, `${pj.why}`);
  const single = Math.max(...pj.steps.map((x, k) => Math.abs((posAtBeat(into.g, pj.inIdx + k + 1) - posAtBeat(into.g, pj.inIdx + k)) / x.dur - 1)));
  check('followed beat by beat, a speed would be past the faders', single > SPEED_RANGE / 100, `${single}`);
  check('the speeds are smooth: no step more than 1.5% from the last', worstStep(pj) < 0.015, `${worstStep(pj)}`);
  check('every speed stays inside the faders\' reach', pj.steps.every((x) => Math.abs(x.outRate - 1) <= SPEED_RANGE / 100 && Math.abs(x.inRate - 1) <= SPEED_RANGE / 100));
  check('every downbeat of both songs lands exactly on its grid', worstDownbeat(pj, out.g, into.g) < 1e-9, `${worstDownbeat(pj, out.g, into.g)}`);
  check('the outgoing song starts at the speed it plays at', near(pj.steps[0].outRate, 1, 0.01), `${pj.steps[0].outRate}`);

  // A beat 40 percent short is the grid's error, not a drummer's: a cut.
  const broken = side(song('w', 126, 200, { uneven: (i) => (i === 6 ? -0.4 : 0) }));
  const pb = planJoin(out, broken, { bars: 16, inFrom: 0 });
  check(`a beat more than ${GRID_SLIP * 100}% off its neighbours plays the join as a cut (why "grid")`, !pb.glide && pb.why === 'grid', `${pb.why}`);
  check('an even grid made from a BPM is never taken for a broken one', planJoin(side({ id: 'x', bpm: 120, duration: 200 }), side({ id: 'y', bpm: 124, duration: 200 }), { bars: 8 }).glide);
}

// ─── What plays as a cut ───

{
  const out = side(song('a', 126, 200));
  const far = planJoin(out, side(song('b', 140, 200)), { bars: 16, style: 'blend' });
  check('126 to 140 BPM (11%) is out of reach: played as a cut', !far.glide && far.why === 'far' && far.playStyle === 'cut');
  check('a cut has no overlap: the next song starts at its end', far.overlap === 0 && near(far.inStartsAt, far.dur));
  check('the outgoing song plays its bars at its own tempo first', near(far.dur, 64 * 60 / 126, 1e-6), `${far.dur}`);
  const noTempo = planJoin(out, side({ id: 'n', duration: 200 }), { bars: 8 });
  check('a song with no tempo is played as a cut', noTempo.why === 'noTempo' && !noTempo.glide);
  const cut = planJoin(out, side(song('c', 126, 200)), { bars: 4, style: 'cut' });
  check('the style cut is a cut', cut.why === 'style' && near(cut.dur, 16 * 60 / 126, 1e-6));
  const wider = planJoin(out, side(song('b', 140, 200)), { bars: 16 }, { range: 16 });
  check('the reach is the faders\': a wider range glides the same pair', wider.glide);
}

// ─── The join over time ───

{
  const pj = planJoin(side(song('a', 120, 200)), side(song('b', 126, 200)), { bars: 16, style: 'bassSwap' });
  const a = joinStateAt(pj, 0);
  check('at its start: the crossfader on the outgoing side, the next song at inFrom without bass', a.x === 0 && near(a.inPos, pj.inFrom) && a.inMuted.join() === 'bass' && !a.outMuted.length);
  const mid = joinStateAt(pj, pj.steps[40].t + 0.01);
  check('after half way the basses have swapped', mid.outMuted.join() === 'bass' && !mid.inMuted.length && mid.x > 0.5 && mid.x < 1);
  const end = joinStateAt(pj, pj.dur + 2);
  check('after its end: the next song alone, at its own speed', end.x === 1 && end.inRate === 1 && near(end.inPos, pj.inEnd + 2));
  check('joinBeatAt counts the outgoing song\'s beats', joinBeatAt(pj, 0) === 0 && near(joinBeatAt(pj, pj.steps[10].t), 10) && joinBeatAt(pj, pj.dur) === 64);
  const cut = planJoin(side(song('a', 126, 200)), side(song('b', 140, 200)), { bars: 4 });
  const before = joinStateAt(cut, cut.dur - 0.01);
  check('a cut: the next song is not started until the end', before.inPos === null && before.x === 0 && joinStateAt(cut, cut.dur).x === 1);
}

// ─── What Auto-mix schedules ───

{
  const pj = planJoin(side(song('a', 120, 200)), side(song('b', 126, 200)), { bars: 16, style: 'bassSwap' });
  const h0 = 50;
  const sch = joinSchedule(pj, h0);
  check('the whole join: it starts at h0, the next song with it, and ends h0 + its length', sch.start.at === h0 && sch.inStart === h0 && near(sch.end, h0 + pj.dur));
  check('one speed step a beat on each deck, the next song back at 1 at the end', sch.outRates.length === 64 && sch.inRates.length === 65 && sch.inRates.at(-1).rate === 1 && near(sch.inRates.at(-1).at, sch.end));
  check('the speed steps are on the glide\'s beats', sch.outRates.every((r, k) => near(r.at, h0 + pj.steps[k].t) && r.rate === pj.steps[k].outRate));
  check('the crossfader goes 0 to 1, never back, ending at the end', sch.xf[0].x === 0 && sch.xf.at(-1).x === 1 && near(sch.xf.at(-1).at, sch.end) && sch.xf.every((p, k) => k === 0 || (p.x >= sch.xf[k - 1].x && p.at >= sch.xf[k - 1].at)));
  const parts = sch.parts.map((p) => `${p.side}:${p.part}:${p.on}`).join(' ');
  check('the bass swap: in bass off from the start, swapped on beat 32, out bass back at the end', parts === 'in:bass:false out:bass:false in:bass:true out:bass:true', parts);
  check('the swap is on beat 32 of the glide', near(sch.parts[1].at, h0 + pj.steps[32].t) && near(sch.parts[3].at, sch.end));

  const t0 = pj.steps[40].t + 0.2;
  const late = joinSchedule(pj, h0, t0);
  const st = joinStateAt(pj, t0);
  check('from inside the join: it starts where the plan is then', near(late.start.at, h0 + t0) && near(late.start.inPos, st.inPos) && near(late.start.outPos, st.outPos) && near(late.start.x, st.x));
  check('from inside the join: no step before that point, the one under way from it', near(late.outRates[0].at, h0 + t0) && late.outRates[0].rate === pj.steps[40].outRate && late.outRates.length === 24);
  check('from inside the join: the stems as they are there, then the end', late.parts.map((p) => `${p.side}:${p.part}:${p.on}`).join(' ') === 'out:bass:false out:bass:true');

  const cut = planJoin(side(song('a', 126, 200)), side(song('b', 140, 200)), { bars: 4 });
  const cs = joinSchedule(cut, 10);
  check('a cut: no speed changes, the next song at its end', !cs.outRates.length && !cs.inRates.length && near(cs.inStart, 10 + cut.dur));
  check('a cut: the crossfader jumps in CUT_SEC on the downbeat', cs.xf.length === 3 && cs.xf[1].x === 0 && near(cs.xf[1].at, 10 + cut.dur - CUT_SEC) && cs.xf[2].x === 1 && near(cs.xf[2].at, 10 + cut.dur));
}

// ─── The set: one plan for the Timeline and Auto-mix ───

{
  const songs = [
    song('a', 120, 200),
    song('b', 126, 180, { sections: [{ start: 120 }] }),
    song('c', 140, 160),
    song('d', 138, 150),
  ];
  const joins = [{ bars: 16, style: 'blend' }, { bars: 8, style: 'blend' }, { bars: 8, style: 'drumsOut', inFrom: 4.3 }];
  const plan = planSet(songs, joins);
  const boxes = planBoxes(plan);
  check('the plan has a song for each and a join between each pair', plan.items.length === 4 && plan.joins.length === 3);
  check('the joins: a glide, a cut out of reach, a glide', plan.joins[0].glide && plan.joins[1].why === 'far' && plan.joins[2].glide);
  let same = true;
  let detail = '';
  plan.joins.forEach((pj, j) => {
    const sch = joinSchedule(pj, pj.start);
    const ok = near(boxes.regions[j].left, sch.start.at) && near(boxes.regions[j].left + boxes.regions[j].width, sch.end)
      && near(boxes.blocks[j + 1].left, sch.inStart) && near(boxes.blocks[j].left + boxes.blocks[j].width, sch.end);
    if (!ok) { same = false; detail += ` join ${j}`; }
  });
  check('the Timeline\'s boxes are the times Auto-mix schedules, join by join', same, detail);
  check('a song lasts its own length at its own tempo outside joins', near(plan.items[0].start, 0) && near(plan.joins[0].start, plan.joins[0].outAt));
  check('the second song\'s join starts at its section boundary', near(plan.joins[1].outAt, posAtBeat(plan.items[1].g, Math.round(beatAt(plan.items[1].g, 120) / 4) * 4)));
  check('a prepared inFrom is where the song is heard from', near(plan.items[3].from, 4.3));
  check('a join never starts before the song\'s own incoming join ends', plan.joins.every((pj, j) => j === 0 || pj.outAt >= plan.items[j].solo - 1e-6));
  check('the total is the last song\'s end', near(plan.total, plan.items[3].end));

  let round = true;
  for (let i = 0; i < plan.items.length; i++) {
    const it = plan.items[i];
    for (let sec = it.start; sec < it.end; sec += 3.7) {
      const at = songTimeAt(plan, i, sec);
      const back = setTimeOf(plan, i, at.pos);
      const inCutWait = i > 0 && !plan.joins[i - 1].glide && sec < it.soloAt;
      if (!inCutWait && !near(back, sec, 1e-6)) { round = false; detail = `song ${i} at ${sec}: ${back}`; break; }
    }
  }
  check('songTimeAt and setTimeOf agree everywhere in the set', round, detail);
  const pj = plan.joins[0];
  const mid = pj.start + pj.steps[20].t;
  check('songTimeAt inside a glide gives each song\'s planned speed', near(songTimeAt(plan, 0, mid).rate, pj.steps[20].outRate) && near(songTimeAt(plan, 1, mid).rate, pj.steps[20].inRate));
  check('setTimeOf of the join\'s outAt is the join\'s start', near(setTimeOf(plan, 0, pj.outAt), pj.start));
  check('songAt: in a glide the later song, joinAt the join', songAt(plan, mid) === 1 && joinAt(plan, mid) === 0 && joinAt(plan, pj.start - 1) === -1);
  check('songAt at the very end is the last song, past it none', songAt(plan, plan.total) === 3 && songAt(plan, plan.total + 1) === -1);
  check('an empty set plans to nothing', planSet([]).total === 0 && !planSet([]).items.length);
}

// ─── When Auto-mix arms ───

{
  // The join starts at T. The timer runs every `tick` seconds from any
  // phase; at the first tick where armDue says so, the time left must be
  // more than the decks' own schedule (3 s) and a start's lead.
  const T = 100;
  let worst = Infinity;
  for (const tick of [0.05, 1, 2]) {
    for (let phase = 0; phase < tick; phase += tick / 10) {
      for (let now = phase; now < T; now += tick) {
        if (armDue(T - now)) { worst = Math.min(worst, T - now); break; }
      }
    }
  }
  check('armed with at least 6 s to spare even when the timer runs every 2 s', worst > 6 - 1e-9 && worst <= ARM_LEAD_SEC, `${worst}`);
  check('a join already started is still due (it starts where it is)', armDue(-3) && !armDue(ARM_LEAD_SEC + 0.01));
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
