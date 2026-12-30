// Snap-to-grid for loop selection (#1384). Pure logic only: the pointer
// plumbing in transport.js is not something a node test can say anything useful
// about, so what is covered here is which step is chosen at each zoom, where a
// time lands, when a drag snaps at all, and that edge drags and an unsnapped
// drag come out right.

import { SNAP_LADDER, SNAP_MIN_PX, barStartIndices, chooseSnapLevel, snapActive, snapLevelAt, snapTime } from '../../static/js/loopSnap.js';
import { loopDragResult } from '../../static/js/loopRegion.js';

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

// 120 bpm in 4/4: a beat is 0.5 s, a bar 2 s. 200 s of it is 400 beats.
const BEATS = Array.from({ length: 401 }, (_, i) => i * 0.5);
const BARS = [{ beat: 0, beats_per_bar: 4 }];
const grid = (pxPerSec) => ({ beats: BEATS, bars: BARS, pxPerSec });
const levelAtPx = (pxPerSec) => chooseSnapLevel({ pxPerSec, beatSec: 0.5, beatsPerBar: 4 }).id;

// ─── the ladder ───

check('ladder runs coarsest to finest, 4 bars to 1/16 beat', SNAP_LADDER.map((l) => l.id).join() === 'bars4,bars2,bar,beat,half,quarter,eighth,sixteenth');
check('the floor is 16 px', SNAP_MIN_PX === 16);

// At 120 bpm a bar is 2 s, so the bar step is 2 * pxPerSec wide.
check('8 px/s: a bar is 16 px, so bars', levelAtPx(8) === 'bar');
check('7.9 px/s: a bar is 15.8 px, too tight, so 2 bars', levelAtPx(7.9) === 'bars2');
check('4 px/s: 2 bars are 16 px, so 2 bars', levelAtPx(4) === 'bars2');
check('3.9 px/s: 2 bars too tight, so 4 bars', levelAtPx(3.9) === 'bars4');
check('1 px/s: even 4 bars are tight, still 4 bars', levelAtPx(1) === 'bars4');
check('32 px/s: a beat is 16 px, so beats', levelAtPx(32) === 'beat');
check('64 px/s: a half beat is 16 px, so 1/2', levelAtPx(64) === 'half');
check('128 px/s: 1/4 beat', levelAtPx(128) === 'quarter');
check('256 px/s: 1/8 beat', levelAtPx(256) === 'eighth');
check('512 px/s: 1/16 beat', levelAtPx(512) === 'sixteenth');
check('5000 px/s: never finer than 1/16 beat', levelAtPx(5000) === 'sixteenth');
check('no zoom information falls back to the coarsest step', chooseSnapLevel({ pxPerSec: 0, beatSec: 0.5 }).id === 'bars4');

// Every step on the ladder is at least the floor wide once chosen, except the
// coarsest when nothing fits.
{
  let ok = true;
  for (let px = 2; px < 2000; px *= 1.07) {
    const lv = chooseSnapLevel({ pxPerSec: px, beatSec: 0.5, beatsPerBar: 4 });
    const width = lv.bars ? lv.bars * 4 * 0.5 * px : (0.5 * px) / lv.div;
    if (lv.id !== 'bars4' && width < SNAP_MIN_PX) ok = false;
  }
  check('a chosen step is never narrower than the floor', ok);
}

// A bar of 3 beats is shorter, so it needs more zoom to be a bar step.
check('3/4 at 8 px/s: a bar is 12 px, so 2 bars', chooseSnapLevel({ pxPerSec: 8, beatSec: 0.5, beatsPerBar: 3 }).id === 'bars2');

// Default zoom. The ruler is about 1400 px wide at 1x; a 3.5 minute song at
// 100 bpm (2.4 s bars) is 6.7 px/s and a bar is 16 px, so snap lands on bars.
check('default zoom, 3:30 at 100 bpm in ~1400 px: bars', chooseSnapLevel({ pxPerSec: 1400 / 210, beatSec: 0.6, beatsPerBar: 4 }).id === 'bar');

// ─── snapping to bars, beats and subdivisions ───

check('bars: 3.2 s snaps to the bar line at 4 s', near(snapTime(3.2, grid(8)), 4));
check('bars: 2.9 s snaps back to 2 s', near(snapTime(2.9, grid(8)), 2));
check('bars: exactly halfway goes to a line, not off the grid', [2, 4].some((x) => near(snapTime(3, grid(8)), x)));
check('2 bars: 5 s snaps to 4 s', near(snapTime(5, grid(4)), 4));
check('2 bars: 7 s snaps to 8 s', near(snapTime(7, grid(4)), 8));
check('4 bars: 13 s snaps to 16 s', near(snapTime(13, grid(2)), 16));
check('4 bars: 11 s snaps to 8 s', near(snapTime(11, grid(2)), 8));
check('beats: 10.3 s snaps to 10.5 s', near(snapTime(10.3, grid(32)), 10.5));
check('beats: 10.2 s snaps to 10 s', near(snapTime(10.2, grid(32)), 10));
check('1/2 beat: 10.14 s snaps to 10.25 s', near(snapTime(10.14, grid(64)), 10.25));
check('1/4 beat: 10.07 s snaps to 10.125 s', near(snapTime(10.07, grid(128)), 10.125));
check('1/8 beat: 10.04 s snaps to 10.0625 s', near(snapTime(10.04, grid(256)), 10.0625));
check('1/16 beat: 10.02 s snaps to 10.03125 s', near(snapTime(10.02, grid(512)), 10.03125));
check('a time already on the grid does not move', near(snapTime(12, grid(8)), 12) && near(snapTime(12.25, grid(64)), 12.25));

// A grid that is not evenly spaced: the step follows the beats it is given.
{
  const uneven = [0, 1, 2, 3, 3.5, 4, 4.5, 5, 5.5, 6];
  const g = { beats: uneven, bars: [{ beat: 0, beats_per_bar: 4 }, { beat: 4, beats_per_bar: 4 }], pxPerSec: 64 };
  check('uneven grid: snaps inside the slower beats on their own spacing', near(snapTime(0.9, { ...g, pxPerSec: 40 }), 1));
  check('uneven grid: the faster beats snap on their own spacing', near(snapTime(3.4, { ...g, pxPerSec: 40 }), 3.5));
}

// ─── bar lines ───

check('no bar marks means no bar lines, not 4/4 from beat 0', barStartIndices(10, []).length === 0);
check('a mark later in the song starts bar 1 there, nothing is counted backwards', barStartIndices(12, [{ beat: 5, beats_per_bar: 4 }]).join() === '5,9');
check('a meter change restarts the count at its mark', barStartIndices(14, [{ beat: 0, beats_per_bar: 4 }, { beat: 8, beats_per_bar: 3 }]).join() === '0,4,8,11');
check('ignores malformed marks, and no valid one means no bars', barStartIndices(8, [{ beat: -1, beats_per_bar: 4 }, { beat: 2 }, null]).length === 0);
check('a valid mark beside malformed ones still counts', barStartIndices(8, [{ beat: -1, beats_per_bar: 4 }, { beat: 0, beats_per_bar: 4 }, null]).join() === '0,4');
{
  // 3/4 from beat 0: bar lines every 3 beats = 1.5 s.
  const g = { beats: BEATS, bars: [{ beat: 0, beats_per_bar: 3 }], pxPerSec: 12 };
  check('3/4 bars: 4.4 s snaps to 4.5 s', near(snapTime(4.4, g), 4.5));
  check('3/4 bars: the step is the bar, not 4 beats', snapLevelAt(4.4, g).id === 'bar');
}
{
  // No marks, no bars: a coarse zoom snaps to beats, never to an invented bar.
  const g = { beats: BEATS, bars: [], pxPerSec: 8 };
  check('empty bar list snaps to beats, not to 4/4 bars', near(snapTime(3.2, g), 3));
  check('empty bar list offers no bar step', !snapLevelAt(3.2, g).bars);
  check('chooseSnapLevel with beatsPerBar null never returns a bar step', !chooseSnapLevel({ pxPerSec: 0.1, beatSec: 0.5, beatsPerBar: null }).bars);
}
{
  // A mark later than beat 0: bar lines at 1, 5, 9 beats (0.5, 2.5, 4.5 s).
  const g = { beats: BEATS, bars: [{ beat: 5, beats_per_bar: 4 }], pxPerSec: 8 };
  check('bars follow where the mark puts them', near(snapTime(2.4, g), 2.5));
  // Before the first mark there is no bar line, so the nearest one is bar 1.
  check('before the first mark the nearest bar line is bar 1', near(snapTime(0.3, g), 2.5));
}

// ─── the grid is read live ───

{
  const slow = { beats: Array.from({ length: 101 }, (_, i) => i * 0.6), bars: BARS, pxPerSec: 32 };
  const fast = { beats: Array.from({ length: 101 }, (_, i) => i * 0.5), bars: BARS, pxPerSec: 32 };
  check('the same time snaps differently after the grid changes', !near(snapTime(3.4, slow), snapTime(3.4, fast)));
}

// ─── no grid, or outside it ───

check('no beats: time is returned as it is', snapTime(3.3, { beats: [], bars: [], pxPerSec: 8 }) === 3.3);
check('one beat is not a grid', snapTime(3.3, { beats: [1], bars: [], pxPerSec: 8 }) === 3.3);
check('missing beats: time is returned as it is', snapTime(3.3, { bars: [], pxPerSec: 8 }) === 3.3);
check('before the first beat: left alone', snapTime(0.1, { beats: [0.5, 1, 1.5, 2], bars: [], pxPerSec: 100 }) === 0.1);
check('after the last beat: left alone', snapTime(99, grid(32)) === 99);
check('NaN is passed through, not snapped', Number.isNaN(snapTime(NaN, grid(32))));

// ─── when a drag snaps ───

check('toggle off, no Shift: no snap', !snapActive({ enabled: false, shiftKey: false, hasGrid: true }));
check('toggle on, no Shift: snap', snapActive({ enabled: true, shiftKey: false, hasGrid: true }));
check('toggle off, Shift: snap for this drag', snapActive({ enabled: false, shiftKey: true, hasGrid: true }));
check('toggle on, Shift: no snap for this drag', !snapActive({ enabled: true, shiftKey: true, hasGrid: true }));
check('no grid: never, whatever the toggle and Shift say',
  [true, false].every((en) => [true, false].every((sh) => !snapActive({ enabled: en, shiftKey: sh, hasGrid: false }))));

// ─── edges of an existing loop snap by the same rule ───
//
// transport.js snaps the pointer time and hands it to loopDragResult, so the
// two together are what an edge drag does.

{
  const g = grid(8);
  const base = { duration: 200, minLoop: 0.2, grabTime: 0, fromStart: 4, fromEnd: 10 };
  const start = loopDragResult({ ...base, mode: 'start', pointerTime: snapTime(5.7, g) });
  check('start edge dragged near 6 s lands on 6 s, end untouched', near(start.start, 6) && near(start.end, 10));
  const end = loopDragResult({ ...base, mode: 'end', pointerTime: snapTime(11.1, g) });
  check('end edge dragged near 12 s lands on 12 s, start untouched', near(end.end, 12) && near(end.start, 4));
  const across = loopDragResult({ ...base, mode: 'start', pointerTime: snapTime(10.2, g) });
  check('a snapped edge still cannot cross its partner', across.start <= across.end - 0.2 + 1e-9);

  // Moving the whole region: the start edge goes on the grid, length is kept.
  const grab = 7;
  const pointer = 9.3;
  const snappedStart = snapTime(base.fromStart + (pointer - grab), g);
  const moved = loopDragResult({ ...base, mode: 'move', grabTime: grab, pointerTime: grab + (snappedStart - base.fromStart) });
  check('moving a region lands its start on the grid', near(moved.start, 6));
  check('moving a region keeps its length', near(moved.end - moved.start, 6));
}

// ─── a new selection, then the loop itself ───

{
  const g = grid(8);
  const a = snapTime(3.1, g);
  const b = snapTime(9.4, g);
  check('a new selection from 3.1 s to 9.4 s covers bars 4 s to 10 s', near(a, 4) && near(b, 10));
  check('a drag that stays inside one bar snaps both ends to the same line', near(snapTime(3.9, g), snapTime(4.1, g)));
}

// ─── snap off leaves a drag exactly as it was ───

{
  const g = grid(8);
  const raw = 5.7;
  const off = !snapActive({ enabled: false, shiftKey: false, hasGrid: true });
  const pointerTime = off ? raw : snapTime(raw, g);
  check('with snap off the pointer time passes through untouched', pointerTime === raw);
  const r = loopDragResult({ mode: 'start', pointerTime, grabTime: 0, fromStart: 4, fromEnd: 10, duration: 200 });
  check('with snap off an edge drag is the plain loopDragResult', near(r.start, 5.7) && near(r.end, 10));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
