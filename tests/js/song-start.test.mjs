// "Skip silence at the start" (#1422): where Play begins. Pure logic only; the
// server's search for the first sound is tests/test_start_offset_api.py, and
// the player's use of the answer is tests/e2e/skip-silence.spec.mjs.

import { AT_START_SEC, cleanStart, playStartTarget } from '../../static/js/songStartMath.js';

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

const on = { enabled: true, startSec: 2.4, loopEnabled: false, duration: 200 };

check('from the very start, play begins at the first sound', playStartTarget(0, on) === 2.4);
check('a playhead just inside the tolerance still counts as the start', playStartTarget(AT_START_SEC - 0.01, on) === 2.4);
check('a spot chosen past the tolerance is played from as it is', playStartTarget(1, on) === null);
check('a spot in the middle of the song is left alone', playStartTarget(90, on) === null);
check('off: never moves', playStartTarget(0, { ...on, enabled: false }) === null);
check('a loop wins: its own start is where play begins', playStartTarget(0, { ...on, loopEnabled: true }) === null);
check('no known start: never moves', playStartTarget(0, { ...on, startSec: 0 }) === null);
check('a negative position is left alone', playStartTarget(-1, on) === null);
check('NaN position is left alone', playStartTarget(NaN, on) === null);

check('cleanStart keeps a real start', cleanStart(2.4, 200) === 2.4);
check('cleanStart drops a start inside the tolerance', cleanStart(0.1, 200) === 0);
check('cleanStart drops NaN', cleanStart(NaN, 200) === 0);
check('cleanStart drops a string that is not a number', cleanStart('soon', 200) === 0);
check('cleanStart drops Infinity', cleanStart(Infinity, 200) === 0);
check('cleanStart drops a start that is the end of the song', cleanStart(199.5, 200) === 0);
check('cleanStart drops a negative start', cleanStart(-3, 200) === 0);
check('cleanStart with no duration known keeps a real start', cleanStart(2.4, 0) === 2.4);
check('a start past the end of a shorter reloaded song is not used', playStartTarget(0, { ...on, startSec: 150, duration: 100 }) === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
