// Performance Mode's recorded tracks in the Backing track
// (static/js/streamer/backingTracksModel.js).
//
// Run:  node tests/js/streamer-backing-tracks.test.mjs
import {
  backingTrackRows, showsBackingTracks, anyTrackMuted, backingTracksUsable, trackMuteAction, backingTracksSig,
} from "../../static/js/streamer/backingTracksModel.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// A song with stems, two recorded tracks from Advanced, an empty third track
// and Performance's own track.
const T1 = "k00000001";
const T2 = "k00000002";
const T3 = "k00000003";
const PERF = "k0000000f";
const tracks = [
  { id: T1, name: "Track 1", url: "/t1.wav" },
  { id: T2, name: "Track 2", url: "/t2.wav" },
  { id: T3, name: "Track 3", url: null },
  { id: PERF, name: "Performance", url: "/p.wav" },
];
const lanes = ["drums", "bass", "vocals", "original", T1, T2, T3, PERF];
const mix = {
  drums: { muted: false }, bass: { muted: true }, vocals: { muted: false }, original: { muted: false },
  [T1]: { muted: false }, [T2]: { muted: true }, [T3]: { muted: false }, [PERF]: { muted: false },
};
const rows = backingTrackRows({ tracks, lanes, mix, performanceIds: [PERF] });

// The list
check("rows: the recorded tracks, in track order", eq(rows.map((r) => r.id), [T1, T2]), JSON.stringify(rows));
check("rows: named by the track's own name", eq(rows.map((r) => r.name), ["Track 1", "Track 2"]));
check("rows: each with its mute in the mix in force", eq(rows.map((r) => r.muted), [false, true]));
check("rows: never a stem, even a muted one", !rows.some((r) => ["drums", "bass", "vocals", "original"].includes(r.id)));
check("rows: never Performance's own track", !rows.some((r) => r.id === PERF));
check("rows: a track without a take to play is left out", !rows.some((r) => r.id === T3));
check("rows: either Performance id leaves its track out",
  !backingTrackRows({ tracks, lanes, mix, performanceIds: [null, PERF] }).some((r) => r.id === PERF)
  && !backingTrackRows({ tracks, lanes, mix, performanceIds: [PERF, null] }).some((r) => r.id === PERF));
check("rows: with no Performance track known, a recorded track named Performance is listed",
  backingTrackRows({ tracks, lanes, mix }).some((r) => r.id === PERF));
check("rows: a track not loaded is left out (another song's list)",
  eq(backingTrackRows({ tracks, lanes: ["drums", T2], mix, performanceIds: [PERF] }).map((r) => r.id), [T2]));
check("rows: a track with no mix entry is left out",
  eq(backingTrackRows({ tracks, lanes, mix: { [T1]: { muted: false } }, performanceIds: [PERF] }).map((r) => r.id), [T1]));
check("rows: a track with no name is named by its id",
  backingTrackRows({ tracks: [{ id: T1, name: "  ", url: "/a" }], lanes: [T1], mix })[0]?.name === T1);
check("rows: a name that is not a track id is never a row",
  eq(backingTrackRows({ tracks: [{ id: "guitar", name: "Guitar", url: "/g" }], lanes: ["guitar"], mix: { guitar: { muted: false } } }), []));
check("rows: none for no tracks or bad input",
  eq(backingTrackRows({ tracks: [], lanes, mix }), []) && eq(backingTrackRows({ tracks: null }), []) && eq(backingTrackRows(), []));

// Shown or hidden
check("shows: a song with a recorded track", showsBackingTracks(rows));
check("hidden: a song with no recorded track", !showsBackingTracks([]) && !showsBackingTracks(null)
  && !showsBackingTracks(backingTrackRows({ tracks: [tracks[3]], lanes, mix, performanceIds: [PERF] })));

// The button's mark
check("marked: a recorded track is muted", anyTrackMuted(rows));
check("not marked: none muted", !anyTrackMuted(rows.map((r) => ({ ...r, muted: false }))) && !anyTrackMuted(null));

// When the mutes can change
const ok = { mode: "streamer", switching: false, locked: false };
check("usable: Performance's own mix, no take open", backingTracksUsable(ok));
check("not usable: another mode's mix", !backingTracksUsable({ ...ok, mode: "daw" }) && !backingTracksUsable({ ...ok, mode: "practice" }));
check("not usable: the mix is switching", !backingTracksUsable({ ...ok, switching: true }));
check("not usable: a take is open", !backingTracksUsable({ ...ok, locked: true }));
check("not usable: nothing known", !backingTracksUsable() && !backingTracksUsable({}));

// What a press does
check("toggle: a listed track", trackMuteAction(rows, T1, ok) === "toggle" && trackMuteAction(rows, T2, ok) === "toggle");
check("none: a track not listed (a stem, Performance's own, an empty one)",
  ["drums", PERF, T3, "", null].every((id) => trackMuteAction(rows, id, ok) === "none"));
check("none: while a take is open, the mix switches, or in another mode",
  trackMuteAction(rows, T1, { ...ok, locked: true }) === "none"
  && trackMuteAction(rows, T1, { ...ok, switching: true }) === "none"
  && trackMuteAction(rows, T1, { ...ok, mode: "daw" }) === "none");
check("none: no rows", trackMuteAction(null, T1, ok) === "none" && trackMuteAction([], T1, ok) === "none");

// The list repaints when what it shows changes
const sig = backingTracksSig(rows, true);
check("sig: same rows, same sig", sig === backingTracksSig(backingTrackRows({ tracks, lanes, mix, performanceIds: [PERF] }), true));
check("sig: a mute changes it", sig !== backingTracksSig(rows.map((r) => (r.id === T1 ? { ...r, muted: true } : r)), true));
check("sig: a rename changes it", sig !== backingTracksSig(rows.map((r) => (r.id === T1 ? { ...r, name: "Lead" } : r)), true));
check("sig: usable or not changes it", sig !== backingTracksSig(rows, false));
check("sig: a track added changes it", sig !== backingTracksSig([...rows, { id: T3, name: "Track 3", muted: false }], true));
check("sig: no rows", backingTracksSig(null, false) === "0|");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
