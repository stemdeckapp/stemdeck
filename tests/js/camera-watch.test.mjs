// The camera frame watch: a camera that is open but sends no picture is told
// to the person after a wait, and the notice clears when a frame arrives. A
// fake clock and fake video elements (readyState, videoWidth) stand in.
//
// Run:  node tests/js/camera-watch.test.mjs

import {
  createFrameWatch, hasFrame, NO_FRAME_MS, pictureFailureKey, savedTakeNoticeKey,
} from '../../static/js/streamer/cameraWatch.js';

let passed = 0;
let failed = 0;
function check(name, ok) {
  if (ok) passed += 1;
  else { failed += 1; console.error(`FAIL: ${name}`); }
}

const clock = { t: 0 };
const mk = () => createFrameWatch({ now: () => clock.t });
const noPicture = () => ({ readyState: 1, videoWidth: 0 });
const picture = () => ({ readyState: 4, videoWidth: 640 });
const streamA = { id: 'a' };
const streamB = { id: 'b' };

check('a video with data and a size has a frame', hasFrame(picture()));
check('a video with no data has none', !hasFrame(noPicture()));
check('data but no size has none', !hasFrame({ readyState: 4, videoWidth: 0 }));
check('no element has none', !hasFrame(null));

// Frame arrives in time: no notice, ever.
{
  clock.t = 0;
  const w = mk();
  const v = noPicture();
  check('just opened: no notice', w.update({ live: true, stream: streamA, video: v }) === false);
  clock.t = 1500;
  check('before the timeout: no notice', w.update({ live: true, stream: streamA, video: v }) === false);
  Object.assign(v, picture());
  clock.t = 2000;
  check('frame in time: no notice', w.update({ live: true, stream: streamA, video: v }) === false);
  clock.t = 60000;
  check('and none later', w.update({ live: true, stream: streamA, video: v }) === false);
  v.readyState = 1; v.videoWidth = 0; // a momentary dip does not bring it back (no flicker)
  clock.t = 90000;
  check('a dip after a frame: still none', w.update({ live: true, stream: streamA, video: v }) === false);
}

// Never arrives: the notice shows at the timeout, not before.
{
  clock.t = 0;
  const w = mk();
  const v = noPicture();
  w.update({ live: true, stream: streamA, video: v });
  clock.t = NO_FRAME_MS - 1;
  check('one tick before the timeout: none', w.update({ live: true, stream: streamA, video: v }) === false);
  clock.t = NO_FRAME_MS;
  check('at the timeout: notice', w.update({ live: true, stream: streamA, video: v }) === true);
  clock.t = NO_FRAME_MS + 5000;
  check('it stays while there is no frame', w.update({ live: true, stream: streamA, video: v }) === true);
}

// Arrives late: the notice clears.
{
  clock.t = 0;
  const w = mk();
  const v = noPicture();
  w.update({ live: true, stream: streamA, video: v });
  clock.t = 6000;
  check('late: notice first', w.update({ live: true, stream: streamA, video: v }) === true);
  Object.assign(v, picture());
  clock.t = 6100;
  check('the frame arrives: notice cleared', w.update({ live: true, stream: streamA, video: v }) === false);
  check('the getter agrees', w.stalled === false);
}

// Deselected: the wait is cancelled and starts again for the next camera.
{
  clock.t = 0;
  const w = mk();
  const v = noPicture();
  w.update({ live: true, stream: streamA, video: v });
  clock.t = 3000;
  check('camera deselected: no notice', w.update({ live: false, stream: null, video: v }) === false);
  clock.t = 10000;
  check('the old wait is gone: a new camera starts from zero',
    w.update({ live: true, stream: streamB, video: v }) === false);
  clock.t = 10000 + NO_FRAME_MS;
  check('and it is told after its own wait', w.update({ live: true, stream: streamB, video: v }) === true);
  check('a camera chosen but not open (no stream) is never told',
    w.update({ live: true, stream: null, video: v }) === false);
}

// Another stream restarts the wait.
{
  clock.t = 0;
  const w = mk();
  const v = noPicture();
  w.update({ live: true, stream: streamA, video: v });
  clock.t = 5000;
  check('stream A stalls', w.update({ live: true, stream: streamA, video: v }) === true);
  check('a new stream clears it at once', w.update({ live: true, stream: streamB, video: v }) === false);
}

// Recorder start failure: a notice, and the saved take is not a plain success.
check('the browser reason wins when there is one',
  pictureFailureKey('streamer.rec.noEncoder') === 'streamer.rec.noEncoder');
check('no browser reason: the general picture failure, not "no encoder"',
  pictureFailureKey(null) === 'streamer.rec.pictureFailed');
check('saved without a picture: a notice',
  savedTakeNoticeKey({ state: 'saved', pictureMissing: true }) === 'streamer.rec.savedNoPicture');
check('saved with a picture: no notice', savedTakeNoticeKey({ state: 'saved', pictureMissing: false }) === null);
check('not saved yet: no notice', savedTakeNoticeKey({ state: 'recording', pictureMissing: true }) === null);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
