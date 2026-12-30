// The bar model behind the Bars ruler (#1427). Pure logic only: the DOM in
// transport.js is covered by tests/e2e/ruler-bars.spec.mjs. What is covered
// here is which grids have bars at all, which beat is bar 1, how an irregular
// grid and an edited grid are numbered, and that the ruler never plans more
// marks than it may.

import {
  MAX_RULER_MARKS, BAR_LABEL_MIN_PX,
  normalizeRulerUnit, usableBarMarks, usableBeats, rulerAvailability,
  barStarts, buildBarModel, positionAt, planRuler, rulerMode,
} from '../../static/js/barRuler.js';
import { barStartIndices } from '../../static/js/loopSnap.js';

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

const near = (a, b) => Math.abs(a - b) < 1e-9;
const even = (n, period = 0.5, from = 0) => Array.from({ length: n }, (_, i) => from + i * period);
const mark = (beat, beats_per_bar = 4) => ({ beat, beats_per_bar });
const nums = (starts) => starts.map((s) => `${s.beat}:${s.bar}`).join();

// ─── the unit preference ───

check('unit: bars is kept', normalizeRulerUnit('bars') === 'bars');
check('unit: anything else is time', normalizeRulerUnit('x') === 'time' && normalizeRulerUnit(null) === 'time' && normalizeRulerUnit(undefined) === 'time');

// ─── marks and beats ───

check('marks: malformed ones are dropped', usableBarMarks([mark(-1), { beat: 2 }, null, { beat: 1.5, beats_per_bar: 4 }, mark(3, 0)]).length === 0);
check('marks: sorted by beat', usableBarMarks([mark(8, 3), mark(0)]).map((m) => m.beat).join() === '0,8');
check('marks: beat 0 is valid (it is falsy, not missing)', usableBarMarks([mark(0)]).length === 1);
check('marks: two on one beat keep the later one', usableBarMarks([mark(4, 4), mark(4, 3)]).map((m) => m.beats_per_bar).join() === '3');
check('marks: not an array is no marks', usableBarMarks(undefined).length === 0 && usableBarMarks('x').length === 0);
check('beats: needs two', !usableBeats([]) && !usableBeats([1]) && usableBeats([0, 1]));
check('beats: NaN, Infinity and strings are not a grid', !usableBeats([0, NaN, 2]) && !usableBeats([0, Infinity]) && !usableBeats([0, '1']));
check('beats: must be strictly increasing', !usableBeats([0, 1, 1, 2]) && !usableBeats([0, 2, 1]));

// ─── a song with no bar data ───

check('no beats: noGrid', rulerAvailability({ beats: [], bars: [mark(0)] }) === 'noGrid');
check('missing beats: noGrid', rulerAvailability({ bars: [mark(0)] }) === 'noGrid' && rulerAvailability() === 'noGrid');
check('beats but no marks: noBars, no 4/4 guess', rulerAvailability({ beats: even(40), bars: [] }) === 'noBars');
check('beats but only malformed marks: noBars', rulerAvailability({ beats: even(40), bars: [mark(-2), null] }) === 'noBars');
check('a mark past the last beat does not count', rulerAvailability({ beats: even(10), bars: [mark(10)] }) === 'noBars');
check('beats and a mark: ok', rulerAvailability({ beats: even(40), bars: [mark(0)] }) === 'ok');
check('no model for a grid without bars', buildBarModel(even(40), []) === null && buildBarModel([], [mark(0)]) === null);

// ─── a tempo typed with no bar 1 (#1427 D5) ───
// A grid made from a typed tempo has beats and no bar marks. It must not get a
// bar 1 from this module, whatever the tempo.

check('typed tempo, no bar 1: no bars', rulerAvailability({ beats: even(200, 60 / 93), bars: [] }) === 'noBars');
check('typed tempo, no bar 1: not even for one beat in the grid at 0', barStarts(200, []).length === 0);
check('typed tempo, no bar 1: ruler stays time', rulerMode({ unit: 'bars', availability: 'noBars' }) === 'time');

// ─── bar 1 ───

check('one mark at beat 0, 4/4: bars every 4 beats from 1', nums(barStarts(12, [mark(0)])) === '0:1,4:2,8:3');
check('bar 1 is the first mark, not beat 0', nums(barStarts(14, [mark(5)])) === '5:1,9:2,13:3');
check('beats before the first mark are not numbered', !barStarts(14, [mark(5)]).some((s) => s.beat < 5));
check('mark at beat 9 of a long grid', barStarts(30, [mark(9)])[0].beat === 9 && barStarts(30, [mark(9)])[0].bar === 1);
for (const n of [1, 3, 5, 7, 16]) {
  const s = barStarts(n * 3, [mark(0, n)]);
  check(`beats_per_bar ${n}: three bars of ${n}`, s.length === 3 && s[1].beat === n && s[2].beat === 2 * n);
}
check('a mark at or past the end is ignored', nums(barStarts(8, [mark(0), mark(8, 3)])) === '0:1,4:2');

// ─── an irregular grid ───

check('meter change restarts the count at its mark, numbers keep running', nums(barStarts(14, [mark(0), mark(8, 3)])) === '0:1,4:2,8:3,11:4');
check('a partial bar before a mark is one bar', nums(barStarts(12, [mark(0), mark(6, 4)])) === '0:1,4:2,6:3,10:4');
check('1, then 5 beats, then 3 beats', nums(barStarts(20, [mark(0, 5), mark(10, 3)])) === '0:1,5:2,10:3,13:4,16:5,19:6');

// ─── the Snap and the ruler count bars the same way (#1427 D3) ───

for (const [name, n, bars] of [
  ['one mark', 40, [mark(0)]],
  ['a mark after a pickup', 40, [mark(3)]],
  ['a meter change', 40, [mark(0), mark(8, 3), mark(20, 5)]],
  ['malformed marks mixed in', 40, [null, mark(2), { beat: 'x' }]],
  ['no marks', 40, []],
]) {
  check(`Snap and ruler agree on bar starts: ${name}`,
    barStartIndices(n, bars).join() === barStarts(n, bars).map((s) => s.beat).join());
}

check('model: the widest bar is kept for sizing a readout', buildBarModel(even(40), [mark(0, 4), mark(8, 7)]).maxBeatsPerBar === 7);

// ─── where a time falls ───

{
  const beats = even(16); // 0.5 s a beat, 2 s a bar
  const model = buildBarModel(beats, [mark(0)]);
  check('position: start of the song is bar 1 beat 1', JSON.stringify(positionAt(model, 0)) === '{"bar":1,"beat":1}');
  check('position: exactly on a beat', JSON.stringify(positionAt(model, 1.5)) === '{"bar":1,"beat":4}');
  check('position: just before the next bar', JSON.stringify(positionAt(model, 1.99)) === '{"bar":1,"beat":4}');
  check('position: on the next bar', JSON.stringify(positionAt(model, 2)) === '{"bar":2,"beat":1}');
  check('position: inside a later bar', JSON.stringify(positionAt(model, 5.2)) === '{"bar":3,"beat":3}');
  check('position: on the last beat', positionAt(model, 7.5) !== null);
  check('position: after the last beat is null', positionAt(model, 7.51) === null);
  check('position: NaN is null', positionAt(model, NaN) === null);
  check('position: no model is null', positionAt(null, 1) === null);
}
{
  const model = buildBarModel(even(20), [mark(6)]); // bar 1 at 3 s
  check('position: before bar 1 is null, not a negative bar', positionAt(model, 1) === null && positionAt(model, 2.99) === null);
  check('position: on bar 1', JSON.stringify(positionAt(model, 3)) === '{"bar":1,"beat":1}');
}
{
  const model = buildBarModel([0, 1, 2], [mark(0, 2)]); // two beats
  check('position: a two-beat grid', JSON.stringify(positionAt(model, 1.2)) === '{"bar":1,"beat":2}' && JSON.stringify(positionAt(model, 2)) === '{"bar":2,"beat":1}');
}
{
  // Tempo changes: beats speed up. Positions follow the real beat times.
  const beats = [0, 1, 2, 3, 3.5, 4, 4.5, 5, 5.5, 6];
  const model = buildBarModel(beats, [mark(0)]);
  check('position: variable tempo follows the beat times', JSON.stringify(positionAt(model, 3.2)) === '{"bar":1,"beat":4}' && JSON.stringify(positionAt(model, 3.6)) === '{"bar":2,"beat":1}' && JSON.stringify(positionAt(model, 4.6)) === '{"bar":2,"beat":3}');
}

// ─── an edited grid ───
// The model is built from what it is handed, every time. After an edit the
// next build is the new grid; nothing from the old one is kept.

{
  const before = buildBarModel(even(16), [mark(0)]);
  const afterBar1 = buildBarModel(even(16), [mark(2)]); // the Bar tool moved bar 1 to beat 2
  check('edit: moving bar 1 renumbers from the new mark', nums(afterBar1.starts.slice(0, 2)) === '2:1,6:2');
  check('edit: the old model is untouched', before.starts[0].beat === 0);
  const dragged = even(16);
  dragged[4] = 2.2; // a beat dragged
  const afterDrag = buildBarModel(dragged, [mark(0)]);
  check('edit: a dragged beat moves its bar line', near(afterDrag.beats[afterDrag.starts[1].beat], 2.2));
  check('edit: a dragged beat changes where a time falls', JSON.stringify(positionAt(afterDrag, 2.1)) === '{"bar":1,"beat":4}');
  const removed = even(16);
  removed.splice(5, 1);
  check('edit: a deleted beat shifts later bars by one beat', nums(buildBarModel(removed, [mark(0)]).starts) === '0:1,4:2,8:3,12:4');
  check('edit: the Bar tool removing the last mark makes bars unavailable', rulerAvailability({ beats: even(16), bars: [] }) === 'noBars');
}

// ─── the mode ───

check('mode: time when time is asked for', rulerMode({ unit: 'time', availability: 'ok' }) === 'time');
check('mode: bars when asked for and available', rulerMode({ unit: 'bars', availability: 'ok' }) === 'bars');
check('mode: time when bars are asked for but the song has none', rulerMode({ unit: 'bars', availability: 'noGrid' }) === 'time');
check('mode: unknown saved value is time', rulerMode({ unit: 7, availability: 'ok' }) === 'time');

// ─── the plan ───

const plan = (seconds, widthPx, bars = [mark(0)], period = 0.5, from = 0) => {
  const beats = even(Math.floor(seconds / period) + 1, period, from);
  return planRuler({ durationSec: seconds, widthPx, model: buildBarModel(beats, bars) });
};

{
  // 120 bpm, 6 s over 1200 px: a bar is 400 px. Every bar labelled, beats ticked.
  const p = plan(6, 1200);
  check('plan: 6 s at 120 bpm, bars 1, 2, 3 labelled', p.barLines.filter((b) => b.label).map((b) => b.bar).join() === '1,2,3,4');
  check('plan: bar lines sit on the bar starts', near(p.barLines[1].time, 2) && near(p.barLines[3].time, 6));
  check('plan: beat ticks between the bar lines', p.beatTicks.length === 9 && p.beatTicks.every((t) => t % 2 !== 0));
}
{
  // A 6 minute song, 120 bpm, 1000 px: a bar is 5.5 px. Sparse labels.
  const p = plan(360, 1000);
  const labelled = p.barLines.filter((b) => b.label);
  check('plan: a zoomed-out song steps the labels up the ladder', p.labelStep >= 16 && labelled.every((b) => (b.bar - 1) % p.labelStep === 0));
  check('plan: labels start at bar 1', labelled[0].bar === 1);
  check('plan: no beat ticks when beats are tiny', p.beatTicks.length === 0);
  const gaps = labelled.slice(1).map((b, i) => (b.time - labelled[i].time) * (1000 / 360));
  check('plan: labels never closer than the minimum', gaps.every((g) => g >= BAR_LABEL_MIN_PX - 1e-9), `min ${Math.min(...gaps)}`);
}
{
  // Irregular: a stretch of fast bars after slow ones. The greedy guard keeps labels apart.
  const slow = even(9, 2); // bars of 4 beats every 8 s ... then fast beats
  const fast = even(80, 0.1, 18.1);
  const beats = [...slow, ...fast];
  const model = buildBarModel(beats, [mark(0)]);
  const p = planRuler({ durationSec: 30, widthPx: 3000, model });
  const labelled = p.barLines.filter((b) => b.label);
  const gaps = labelled.slice(1).map((b, i) => (b.time - labelled[i].time) * 100);
  check('plan: an irregular grid still keeps labels apart', gaps.every((g) => g >= BAR_LABEL_MIN_PX - 1e-9), `min ${Math.min(...gaps)}`);
}
{
  const p = plan(6, 1200, [mark(5)]);
  check('plan: bars start at the first mark, the pickup has no line', near(p.barLines[0].time, 2.5) && p.barLines[0].bar === 1);
}
{
  const p = planRuler({ durationSec: 6, widthPx: 1200, model: null });
  check('plan: no model, nothing to draw', p.barLines.length === 0 && p.beatTicks.length === 0);
  check('plan: zero duration, nothing to draw', planRuler({ durationSec: 0, widthPx: 1200, model: buildBarModel(even(12), [mark(0)]) }).barLines.length === 0);
}
{
  // Bar lines past the track end are not drawn (a grid longer than the song).
  const p = planRuler({ durationSec: 3, widthPx: 600, model: buildBarModel(even(40), [mark(0)]) });
  check('plan: nothing beyond the duration', p.barLines.every((b) => b.time <= 3) && p.beatTicks.every((t) => t <= 3));
}
{
  // Unknown width (the ruler has no box yet) does not throw or loop.
  const p = planRuler({ durationSec: 6, widthPx: 0, model: buildBarModel(even(13), [mark(0)]) });
  check('plan: unknown width still plans', p.barLines.length > 0);
}
for (const [label, seconds, width, period] of [
  ['1 s', 1, 800, 0.25],
  ['6 min at 1x', 360, 1000, 0.5],
  ['6 min at 10x', 360, 10000, 0.5],
  ['1 h at 1x', 3600, 1000, 0.5],
  ['1 h at 10x', 3600, 10000, 0.5],
  ['1 h at 10x, 240 bpm', 3600, 10000, 0.25],
  ['1 h, 4 bars of 1 beat, at 10x', 3600, 10000, 0.1],
]) {
  const beats = even(Math.floor(seconds / period) + 1, period);
  const bpb = label.includes('1 beat') ? 1 : 4;
  const p = planRuler({ durationSec: seconds, widthPx: width, model: buildBarModel(beats, [mark(0, bpb)]) });
  const total = p.barLines.length + p.beatTicks.length;
  check(`plan cap: ${label}: ${total} marks <= ${MAX_RULER_MARKS}`, total <= MAX_RULER_MARKS);
  const labelled = p.barLines.filter((b) => b.label);
  const gaps = labelled.slice(1).map((b, i) => (b.time - labelled[i].time) * (width / seconds));
  check(`plan cap: ${label}: labels apart`, gaps.every((g) => g >= BAR_LABEL_MIN_PX - 1e-9));
}

// ─── the signature ───

{
  const a = plan(360, 1000);
  const b = plan(360, 1000);
  const c = plan(360, 4000);
  check('signature: the same input has the same signature', a.signature === b.signature);
  check('signature: a different zoom has a different signature', a.signature !== c.signature);
  check('signature: a bar mark change that moves the lines has a different signature',
    plan(60, 2000, [mark(0)]).signature !== plan(60, 2000, [mark(0, 3)]).signature);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
