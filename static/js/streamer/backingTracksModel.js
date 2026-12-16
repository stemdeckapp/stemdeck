// The recorded tracks inside Performance's Backing track (streamer.js
// paintBackingTracks). A track recorded in Advanced ("Track 1", "Track 2")
// plays with the stems in Performance, is heard while a take records and is
// mixed into the export, so Performance lists it under the Backing lane's
// Tracks button with a mute of its own. The mute is the lane's own mute in
// Performance's record of the song (mixer.toggleStemMute): playback, the
// recording and the export all read it, and no other mode sees it.
// Pure functions only, so node can test them (tests/js/streamer-backing-tracks.test.mjs).

import { isTakeName } from "../constants.js";

/**
 * The rows: [{ id, name, muted }], in track order.
 *   tracks         the song's recording tracks as the studio loaded them
 *                  (takeLanes.getTracks: { id, name, url }, in track order)
 *   lanes          the lane names loaded now (trackIndex's keys)
 *   mix            the mix in force (mixerState: { [lane]: { muted } })
 *   performanceIds Performance's own track ids: never a row, it is the take
 *                  lane, with its own mute
 * A track is a row when it is a recording track, loaded, in the mix and has
 * a take to play (a track without one is silent: nothing to mute). Stems are
 * never rows: "I play" and the Backing slider cover them.
 */
export function backingTrackRows({ tracks, lanes, mix, performanceIds = [] } = {}) {
  if (!Array.isArray(tracks)) return [];
  const loaded = new Set(Array.isArray(lanes) ? lanes : []);
  const own = new Set((performanceIds || []).filter(Boolean));
  const rows = [];
  for (const tr of tracks) {
    const id = tr?.id;
    if (!isTakeName(id) || own.has(id) || !loaded.has(id) || !tr.url) continue;
    const m = mix?.[id];
    if (!m) continue;
    const name = typeof tr.name === "string" && tr.name.trim() ? tr.name : id;
    rows.push({ id, name, muted: Boolean(m.muted) });
  }
  return rows;
}

/** Whether the Tracks button shows: the song has a recorded track to mute. */
export function showsBackingTracks(rows) {
  return Array.isArray(rows) && rows.length > 0;
}

/** Whether any row is muted (the Tracks button is marked, so a muted track
 * is never out of sight). */
export function anyTrackMuted(rows) {
  return Array.isArray(rows) && rows.some((r) => r.muted);
}

/**
 * Whether the mutes can change now: Performance's own mix is the one open
 * (`mode` "streamer", not `switching` to another), and no take is open
 * (`locked`: the take hears the backing it began with, as "I play" and the
 * take lane's mute do).
 */
export function backingTracksUsable({ mode, switching = false, locked = false } = {}) {
  return mode === "streamer" && !switching && !locked;
}

/** What pressing row `id`'s mute does: "toggle" or "none". */
export function trackMuteAction(rows, id, state = {}) {
  if (!backingTracksUsable(state) || !id || !Array.isArray(rows)) return "none";
  return rows.some((r) => r.id === id) ? "toggle" : "none";
}

/** What the rows show, as a string: the panel is rebuilt when it changes. */
export function backingTracksSig(rows, usable) {
  const list = Array.isArray(rows) ? rows : [];
  return `${usable ? 1 : 0}|${list.map((r) => `${r.id}:${r.muted ? 1 : 0}:${r.name}`).join(",")}`;
}
