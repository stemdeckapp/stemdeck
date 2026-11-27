// DJ Mode: the deck strips' per-part waveforms (static/js/dj/djWave.js).
//
// Run:  node tests/js/dj-wave.test.mjs

import { waveRows, peakAt, partsOf, DIM_ALPHA } from '../../static/js/dj/djWave.js';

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

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail) process.exit(1);
