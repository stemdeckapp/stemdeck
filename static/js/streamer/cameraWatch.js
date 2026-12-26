// Watches that an open camera delivers a picture, so a camera that is open
// (its light is on) but never sends a frame is told to the person, not found
// out at export. Pure: the caller passes the clock and what it sees, and gets
// back whether to show the "no picture" notice.
//
// Why 4 seconds: a camera normally delivers its first frame in well under a
// second; a slow USB camera or a first start after permission can take two to
// three. Shorter would flash the notice on slow starts; much longer leaves a
// person staring at a black window. It clears the moment a frame arrives, and
// once a stream has delivered a frame it never comes back for that stream, so
// it cannot flicker.

export const NO_FRAME_MS = 4000;

/** Whether `video` has a picture to draw (what streamerDevices.cameraSource asks). */
export function hasFrame(video) {
  return Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
}

/** The i18n key that says why the picture part of a take did not start:
 * the browser's own reason when it has one, else the general one. */
export function pictureFailureKey(blockKey) {
  return blockKey || "streamer.rec.pictureFailed";
}

/** The i18n key of the note a finished take needs, or null: a take whose
 * picture never started is saved with sound only, and is not reported as a
 * plain success. */
export function savedTakeNoticeKey({ state, pictureMissing }) {
  return state === "saved" && pictureMissing ? "streamer.rec.savedNoPicture" : null;
}

export function createFrameWatch({ timeoutMs = NO_FRAME_MS, now = () => performance.now() } = {}) {
  let stream = null;
  let since = null;
  let seen = false;
  let stalled = false;

  function reset() {
    stream = null;
    since = null;
    seen = false;
    stalled = false;
  }

  return {
    /** Call each frame. `live`: a camera is chosen and its stream is open;
     * `stream`: that stream (a new one starts a new wait); `video`: the
     * element that shows it. Returns true while the notice should show. */
    update({ live, stream: s, video }) {
      if (!live || !s) {
        reset();
        return false;
      }
      if (s !== stream) {
        reset();
        stream = s;
      }
      if (seen) return false;
      if (hasFrame(video)) {
        seen = true;
        since = null;
        stalled = false;
        return false;
      }
      const t = now();
      if (since === null) since = t;
      stalled = t - since >= timeoutMs;
      return stalled;
    },
    get stalled() {
      return stalled;
    },
  };
}
