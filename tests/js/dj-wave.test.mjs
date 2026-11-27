// DJ Mode: the deck strips' per-part waveforms (static/js/dj/djWave.js).
//
// Run:  node tests/js/dj-wave.test.mjs

import {
  waveRows, peakAt, partsOf, DIM_ALPHA, outputContextTime, createOutputClock, tilesFor, laneGain, MAX_LANE_GAIN, TILE_PX,
} from '../../static/js/dj/djWave.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ''}`); }
};
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

const PARTS = ['vocals', 'drums', 'bass', 'other'];
const all = { vocals: true, drums: true, bass: true, other: true };

// ─── Rows ───
{
  const rows = waveRows(PARTS, new Set(PARTS), all, 48, 4);
  check('one row per part, in order', rows.map((r) => r.part).join(',') === PARTS.join(','));
  check('the rows share the height between the pads', rows.every((r) => near(r.height, 10)) && near(rows[0].top, 4) && near(rows[3].top + rows[3].height, 44));
  check('each waveform is centred in its row', rows.every((r) => near(r.mid, r.top + r.height / 2)));
  check('nothing is dimmed with every part on', rows.every((r) => !r.dim));

  const muted = waveRows(PARTS, new Set(PARTS), { ...all, vocals: false }, 48, 4);
  check('a part switched off keeps its row, dimmed', muted.length === 4 && muted[0].dim && !muted[1].dim);
  check('the rows do not move when a part is switched off', muted.every((r, i) => near(r.top, rows[i].top)));
  check('dimmed is faint but not gone', DIM_ALPHA > 0 && DIM_ALPHA < 0.5);

  const two = waveRows(PARTS, new Set(['drums', 'other']), all, 48, 4);
  check('a part the song does not have has no row', two.map((r) => r.part).join(',') === 'drums,other' && near(two[0].height, 20));
  check('no parts, no rows', waveRows(PARTS, new Set(), all, 48).length === 0);
}

// ─── Which parts a song has ───
{
  const six = partsOf(['original', 'vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'lead_vocals', 'backing_vocals']);
  check('six stems are four parts; guitar and piano are "other"', [...six].sort().join(',') === 'bass,drums,other,vocals');
  check('lead and backing stand in for missing vocals', partsOf(['lead_vocals', 'drums']).has('vocals'));
  check('a song never split is one part', [...partsOf(['original'])].join(',') === 'other');
}

// ─── Peaks ───
{
  const arr = Float32Array.from([0, 1, 0, 0.5]);
  check('peakAt reads the point under the second', near(peakAt(arr, 0.25, 1), 1));
  check('peakAt reads between two points', near(peakAt(arr, 0.375, 1), 0.5));
  check('peakAt is 0 outside the song', peakAt(arr, -1, 1) === 0 && peakAt(arr, 2, 1) === 0);
  check('peakAt is 0 with no peaks', peakAt(null, 0.5, 1) === 0);
}

// ─── The clock the strips are drawn from ───
{
  check('the output pair is carried forward to the frame', near(outputContextTime({ contextTime: 10, performanceTime: 5000 }, 5250, 99), 10.25));
  check('without a valid pair, currentTime', outputContextTime(null, 1, 7) === 7 && outputContextTime({ contextTime: 0, performanceTime: 0 }, 1, 7) === 7);

  // Pairs taken each audio callback, read a little apart: +-3 ms of noise on
  // a clock that is otherwise exactly the page's plus 2 s.
  const clock = createOutputClock();
  let worst = 0;
  let worstRaw = 0;
  const noise = [0.003, -0.002, 0.0025, -0.003, 0.001, -0.0015, 0.002, -0.0025];
  for (let i = 0, k = 0; i < 2000; i++) {
    const perf = 1000 + i * 16.667;
    const tsPerf = 1000 + Math.floor(i / 2) * 33.3; // a new pair every other frame
    const ts = { contextTime: 2 + tsPerf / 1000 + noise[(k = Math.floor(i / 2)) % noise.length], performanceTime: tsPerf };
    const truth = 2 + perf / 1000;
    if (i > 200) {
      worst = Math.max(worst, Math.abs(clock.at(ts, perf, 0) - truth));
      worstRaw = Math.max(worstRaw, Math.abs(outputContextTime(ts, perf, 0) - truth));
    } else clock.at(ts, perf, 0);
  }
  check('the tracked clock is steadier than the raw pair', worst < worstRaw / 3, `tracked ${(worst * 1000).toFixed(2)} ms, raw ${(worstRaw * 1000).toFixed(2)} ms`);
  check('the tracked clock stays on the audio clock (within 1 ms)', worst < 0.001, `${(worst * 1000).toFixed(2)} ms`);
  // A real jump (the context resumed after a stall) is taken at once.
  const jump = clock.at({ contextTime: 500, performanceTime: 1e6 }, 1e6, 0);
  check('a jump of more than 20 ms is taken at once', near(jump, 500, 1e-9));
  check('no pair, no tracking: currentTime', clock.at(null, 1e6, 3) === 3);
}

// ─── Tiles ───
{
  const plan = tilesFor({ from: 10, span: 14, pxPerSec: 100 });
  const tileSec = TILE_PX / 100;
  check('tiles cover the whole window', plan[0].x <= 0 && plan.at(-1).x + TILE_PX >= 1400);
  check('a tile sits where its song time is', plan.every((t) => near(t.x, (t.index * tileSec - 10) * 100, 1e-6)));
  const later = tilesFor({ from: 10.25, span: 14, pxPerSec: 100 });
  check('a quarter second later every tile has slid 25 px, nothing else', later.filter((t) => plan.some((p) => p.index === t.index)).every((t) => near(plan.find((p) => p.index === t.index).x - t.x, 25, 1e-6)));
  check('before the song starts, tiles have negative indices', tilesFor({ from: -7, span: 14, pxPerSec: 100 })[0].index < 0);
  check('no scale, no tiles', tilesFor({ from: 0, span: 14, pxPerSec: 0 }).length === 0);
}

// ─── A part's scale ───
{
  check('a part is scaled to its own loudest point', near(laneGain([0, 0.5, 0.25]), 2));
  check('a nearly silent part is not blown up past the cap', laneGain([0, 0.01]) === MAX_LANE_GAIN);
  check('the loudest part is left as it is', near(laneGain([1, 0.3]), 1));
  check('a silent part keeps a scale of 1', laneGain([0, 0]) === 1);
}

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail) process.exit(1);
