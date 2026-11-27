// DJ Mode (preview mockup): the pure rules behind a set (static/js/dj/djModel.js).
//
// What the views draw comes from these: the Camelot code of a key, how two
// neighbours fit, where each track sits in the mix, envelope edits, the
// transition presets and the cue sheet. The DOM is not tested here.
//
// Run:  node tests/js/dj-model.test.mjs

import {
  camelot, harmonicMatch, harmonicLevel, compatibleCodes, tempoJump, tempoLevel, transitionHint,
  suggestNext, moveItem, barsToSec, layoutSet, envValue, envMove, envAdd, envRemove,
  fmtClock, fmtPct, cueTime, cueSheet, trackList,
  playingBpm, matchPct, beatStatus, goesWith, GOES_RANK, crossfadeGains, eqDb, eqGain,
  jogSeconds, platterAngle, fadeCountdown, fmtTenths, fmtRecClock, spinStep, SPIN_START_SEC, SPIN_STOP_SEC, songSearchGroups,
} from '../../static/js/dj/djModel.js';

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

// ─── Camelot codes ───

check('G minor is 6A', camelot('G min')?.code === '6A');
check('C major is 8B', camelot('C maj')?.code === '8B');
check('A minor is 8A', camelot('A minor')?.code === '8A');
check('F# minor and Gb minor are both 11A', camelot('F# min')?.code === '11A' && camelot('Gb min')?.code === '11A');
check('Db major and C# major are both 3B', camelot('Db maj')?.code === '3B' && camelot('C# maj')?.code === '3B');
check('"Em" short form is 9A', camelot('Em')?.code === '9A');
check('a bare tonic reads as major', camelot('E')?.code === '12B');
check('no key gives null', camelot(null) === null && camelot('') === null && camelot('H min') === null);

// ─── Harmonic matches ───

check('same code is same', harmonicMatch('A min', 'A min') === 'same');
check('8A to 9A is adjacent', harmonicMatch('A min', 'E min') === 'adjacent');
check('12A to 1A wraps round as adjacent', harmonicMatch('C# min', 'G# min') === 'adjacent');
check('8A to 8B is relative', harmonicMatch('A min', 'C maj') === 'relative');
check('8A to 3A (seven forward) is a boost', harmonicMatch('A min', 'A# min') === 'boost');
check('8A to 9B is diagonal', harmonicMatch('A min', 'G maj') === 'diagonal');
check('8A to 2A clashes', harmonicMatch('A min', 'D# min') === 'clash');
check('a missing key is unknown', harmonicMatch('A min', null) === 'unknown');
check('levels', harmonicLevel('adjacent') === 'good' && harmonicLevel('boost') === 'ok' && harmonicLevel('clash') === 'bad');
check('compatible codes of 6A', JSON.stringify(compatibleCodes('G min')) === JSON.stringify(['6A', '7A', '5A', '6B']));
check('compatible codes of 12B wrap', JSON.stringify(compatibleCodes('E maj')) === JSON.stringify(['12B', '1B', '11B', '12A']));

// ─── Tempo ───

{
  const j = tempoJump(120, 126);
  check('120 to 126 is +5%', near(j.pct, 5) && !j.half);
  const h = tempoJump(140, 70);
  check('140 to 70 is half time at 0%', near(h.pct, 0) && h.half);
  check('a missing BPM gives null', tempoJump(0, 120) === null);
  check('tempo levels', tempoLevel({ pct: 2 }) === 'good' && tempoLevel({ pct: -6 }) === 'ok' && tempoLevel({ pct: 12 }) === 'bad' && tempoLevel(null) === 'unknown');
  const hint = transitionHint({ key: 'A min', bpm: 120 }, { key: 'E min', bpm: 140 });
  check('a good key with a far tempo is bad overall', hint.harmonic === 'good' && hint.tempo === 'bad' && hint.overall === 'bad');
}

{
  const from = { key: 'A min', bpm: 124 };
  const order = suggestNext(from, [
    { id: 'clash', key: 'D# min', bpm: 124 },
    { id: 'next', key: 'E min', bpm: 125 },
    { id: 'far', key: 'E min', bpm: 150 },
  ]).map((c) => c.id);
  check('suggestions put the fitting key and tempo first', order[0] === 'next', order.join(','));
}

// ─── Lists ───

check('moveItem moves down', moveItem(['a', 'b', 'c', 'd'], 0, 2).join('') === 'bcad');
check('moveItem moves up', moveItem(['a', 'b', 'c', 'd'], 3, 1).join('') === 'adbc');
check('moveItem clamps the target', moveItem(['a', 'b', 'c'], 0, 9).join('') === 'bca');

// ─── Layout ───

check('16 bars at 120 BPM last 32 s', near(barsToSec(16, 120), 32));
{
  const tracks = [{ bpm: 120, duration: 200 }, { bpm: 120, duration: 200 }, { bpm: 60, duration: 100 }];
  const lay = layoutSet(tracks, [{ bars: 16 }, { bars: 8 }], null);
  check('first track starts at 0', lay.items[0].start === 0);
  check('the second starts 32 s before the first ends', near(lay.items[1].start, 168));
  check('an overlap is shared by both tracks', near(lay.items[0].overlapOut, 32) && near(lay.items[1].overlapIn, 32));
  check('the total is the last track\'s end', near(lay.total, lay.items[2].end));
  const curve = layoutSet(tracks, [{ bars: 16 }, { bars: 8 }], () => 125);
  check('a tempo curve stretches every track', near(curve.items[0].rate, 125 / 120) && near(curve.items[0].end, 200 / (125 / 120)));
  const huge = layoutSet([{ bpm: 120, duration: 40 }, { bpm: 120, duration: 40 }], [{ bars: 64 }], null);
  check('an overlap never takes more than half a track', near(huge.items[0].overlapOut, 20));
}

// ─── Envelopes ───

{
  const pts = [{ x: 0, v: 1 }, { x: 0.5, v: 0.5 }, { x: 1, v: 0 }];
  check('envValue interpolates', near(envValue(pts, 0.25), 0.75) && near(envValue(pts, 0.75), 0.25));
  check('envValue holds the ends', envValue(pts, -1) === 1 && envValue(pts, 2) === 0);
  const moved = envMove(pts, 1, 0.9, 2);
  check('a middle point stays before its neighbour and in range', moved[1].x < 1 && moved[1].v === 1);
  const end = envMove(pts, 2, 0.4, 0.3);
  check('an end point keeps its x', end[2].x === 1 && near(end[2].v, 0.3));
  const tempo = envMove([{ x: 0, v: 120 }, { x: 1, v: 130 }], 0, 0, 500, { lo: 80, hi: 180 });
  check('a value is clamped to the envelope range', tempo[0].v === 180);
  const added = envAdd(pts, 0.25);
  check('envAdd puts a point on the line in order', added.index === 1 && near(added.points[1].v, 0.75) && added.points.length === 4);
  check('envAdd refuses a point on top of another', envAdd(pts, 0.5).index === -1);
  check('envRemove keeps the end points', envRemove(pts, 0).length === 3 && envRemove(pts, 1).length === 2);
}

// ─── Time and cue sheets ───

check('fmtClock', fmtClock(187) === '3:07' && fmtClock(3725) === '1:02:05');
check('fmtPct uses a real minus', fmtPct(-1.04) === '−1.0' && fmtPct(2.36) === '+2.4' && fmtPct(0) === '±0.0');
check('cueTime counts 75 frames a second', cueTime(61.5) === '01:01:38');
{
  const tracks = [{ title: 'One', artist: 'A' }, { title: 'Two "B"', artist: '' }];
  const lay = { items: [{ start: 0, overlapIn: 0 }, { start: 100, overlapIn: 20 }], total: 300 };
  const cue = cueSheet({ title: 'Set', performer: 'Me', file: 'set.wav', tracks, layout: lay });
  check('the cue sheet names the file', cue.includes('FILE "set.wav" WAVE'));
  check('the second track starts mid-transition', cue.includes('INDEX 01 01:50:00'));
  check('quotes in a title cannot break the sheet', cue.includes('TITLE "Two \'B\'"'));
  check('a track without an artist has no PERFORMER line', cue.split('TRACK 02')[1].includes('PERFORMER') === false);
  const list = trackList({ tracks, layout: lay });
  check('the track list starts at 0:00', list.startsWith('0:00 A - One\n1:50 Two'));
}

// ─── Live decks ───

check('playingBpm moves the BPM by the speed fader', near(playingBpm(120, 5), 126) && playingBpm(0, 5) === null);
check('matchPct finds the speed that plays 123 at 124', near(playingBpm(123, matchPct(123, 124)), 124));
check('matchPct holds the speed fader range', matchPct(100, 140) === 8 && matchPct(140, 100) === -8);
check('beats line up at the same tenth of a BPM', beatStatus(124, 124.04).lined && !beatStatus(124, 124.2).lined && !beatStatus(124, null).lined);

{
  // The design's library against deck A (Second Wind, B min, 124) and deck
  // B (Come as You Are, E min, matched to 124).
  const A = { key: 'B min', bpm: 124 };
  const B = { key: 'E min', bpm: 124 };
  const g = (key, bpm) => goesWith({ key, bpm }, A, B);
  check('Glass Rooms (D maj, 128) fits both decks', g('D maj', 128).kind === 'both' && g('D maj', 128).level === 'good');
  check('Paper Satellites (A min, 126) fits after B', g('A min', 126).kind === 'afterB' && g('A min', 126).level === 'good');
  check('Harbour Lights (F# min, 118) fits after A, a bigger tempo step', g('F# min', 118).kind === 'afterA' && g('F# min', 118).level === 'ok');
  check('Bohemian Rhapsody (G min, 144) is much faster', g('G min', 144).kind === 'faster' && g('G min', 144).level === 'bad');
  check('a slow song is much slower', g('B min', 100).kind === 'slower');
  check('a key that fits neither deck clashes', g('C# maj', 124).kind === 'clash');
  check('a song with no key is not known', g(null, 124).kind === 'unknown');
  check('one empty deck rates against the other', goesWith({ key: 'B min', bpm: 124 }, A, null).kind === 'afterA');
  check('no deck at all is unknown', goesWith({ key: 'B min', bpm: 124 }, null, null).kind === 'unknown');
  check('fitting songs sort before clashes', GOES_RANK.both < GOES_RANK.afterA && GOES_RANK.faster < GOES_RANK.clash);
}

{
  const mid = crossfadeGains(0);
  check('the crossfader centre is equal power', near(mid.a, Math.SQRT1_2) && near(mid.b, Math.SQRT1_2));
  const left = crossfadeGains(-1);
  check('the crossfader full left is all A', near(left.a, 1) && near(left.b, 0));
  check('the crossfader is held to its range', near(crossfadeGains(5).b, 1));
}

check('an EQ knob at 0 is flat', eqDb(0) === 0 && near(eqGain(0), 1));
check('an EQ knob full down kills the band', eqDb(-1) === -Infinity && eqGain(-1) === 0);
check('an EQ knob full up is +6 dB', eqDb(1) === 6 && near(eqGain(1), 10 ** (6 / 20)));
check('an EQ knob half down is -13 dB', near(eqDb(-0.5), -13));
check('one platter turn is 1.8 s of song', near(jogSeconds(2 * Math.PI), 1.8) && near(jogSeconds(-Math.PI), -0.9));
check('the platter angle turns with the song', near(platterAngle(0.45), 90) && near(platterAngle(1.8), 0));
{
  // 224 s at 123 BPM played at +0.8%: 180 s left at song speed.
  const wait = fadeCountdown({ duration: 224, pos: 44, bpm: 123, pct: 0 }, 16);
  check('the fade starts its length before the song ends', near(wait, 180 - barsToSec(16, 123)));
  check('a fade never starts in the past', fadeCountdown({ duration: 10, pos: 9, bpm: 120, pct: 0 }, 16) === 0);
}
check('fmtTenths shows minutes, seconds and tenths', fmtTenths(242.6) === '4:02.6' && fmtTenths(59.99) === '0:59.9' && fmtTenths(-3) === '0:00.0');
check('fmtRecClock counts minutes and seconds', fmtRecClock(0) === '00:00' && fmtRecClock(75.9) === '01:15' && fmtRecClock(3725) === '1:02:05');

// ─── The disc ───
{
  const FRAME = 1 / 60;
  // Play `seconds` of frames at `rate` from song second `pos`; returns the
  // state and the degrees turned in the last second.
  const play = (s, { seconds, rate = 1, playing = true, pos = s.pos ?? 0 }) => {
    let p = pos;
    const angles = [];
    const n = Math.round(seconds / FRAME);
    for (let i = 0; i < n; i++) {
      if (playing) p += rate * FRAME;
      s = spinStep(s, { dt: FRAME, pos: p, playing, rate });
      angles.push(s.angle);
    }
    let turned = 0;
    for (let i = Math.max(1, n - 60); i < n; i++) turned += ((angles[i] - angles[i - 1]) + 360) % 360;
    return { s, turned };
  };
  const rest = { angle: 0, ease: 0, speed: 0, pos: null };
  const one = play(rest, { seconds: 3, rate: 1 });
  check('at 1x the disc turns at 33 1/3 rpm (200 degrees a second)', Math.abs(one.turned - 200) < 1, `${one.turned.toFixed(2)} deg/s`);
  const fast = play(rest, { seconds: 3, rate: 1.08 });
  check('at 1.08x it turns 8% faster', Math.abs(fast.turned - 216) < 1, `${fast.turned.toFixed(2)} deg/s`);
  const start = play(rest, { seconds: SPIN_START_SEC, rate: 1 });
  check('starting, it comes up to speed rather than jumping to it', start.turned / (SPIN_START_SEC * 200) < 0.7);
  check('and is at full speed once SPIN_START_SEC has passed', near(play(rest, { seconds: SPIN_START_SEC + 0.02 }).s.ease, 1));
  const half = play(one.s, { seconds: SPIN_STOP_SEC / 2, playing: false });
  check('stopping, it brakes evenly: half way through, half speed', Math.abs(half.s.ease - 0.5) < 0.05);
  const stopping = play(one.s, { seconds: SPIN_STOP_SEC + 0.02, playing: false });
  check('and has stopped once SPIN_STOP_SEC has passed', stopping.s.ease === 0);
  const stopped = play(stopping.s, { seconds: 1, playing: false });
  const held = play(stopped.s, { seconds: 1, playing: false });
  check('paused, it holds still', held.turned === 0 && held.s.angle === stopped.s.angle);
  // A seek of 0.45 s of song (a quarter turn) while playing.
  const before = one.s;
  const jumped = spinStep(before, { dt: FRAME, pos: before.pos + 0.45, playing: true, rate: 1 });
  check('a seek moves it at once by the song it skipped', near(((jumped.angle - before.angle) + 360) % 360, 90, 1e-6));
  const back = spinStep(before, { dt: FRAME, pos: before.pos - 1.8, playing: true, rate: 1 });
  check('a jump back (a loop pass, Cue) moves it back', near(back.angle, before.angle, 1e-6));
  // Stopped, a drag on the platter moves the song and the disc with the hand.
  const dragged = spinStep(stopped.s, { dt: FRAME, pos: stopped.s.pos + 0.1, playing: false, rate: 1 });
  check('stopped, a drag turns it with the hand', near(((dragged.angle - stopped.s.angle) + 360) % 360, 20, 1e-6));
  check('the angle stays between 0 and 360', [one, fast, stopped].every((x) => x.s.angle >= 0 && x.s.angle < 360));
  check('a long frame (a hidden tab) counts as at most 0.1 s', spinStep(rest, { dt: 30, pos: 0, playing: true, rate: 1 }).ease < 0.5);
}

// ── The song search: the library first, then online, then other imports ──
{
  const local = [{ id: 'a' }, { id: 'b' }];
  const item = (url, title = url) => ({ url, title });
  const online = [item('u1'), item('u2'), item('u-lib'), item('u1'), item('u3')];
  const imports = new Map([
    ['u2', { phase: 'running', item: item('u2') }],
    ['u9', { phase: 'waiting', item: item('u9') }],
    ['u8', { phase: 'done', item: item('u8') }],
  ]);
  const librarySources = new Set(['u-lib']);
  const g = songSearchGroups({ local, online, imports, librarySources });
  check('the groups come in order: library, online, importing', g.map((x) => x.kind).join() === 'local,online,importing', JSON.stringify(g.map((x) => x.kind)));
  check('the library songs come first, as they are', g[0].rows === local);
  check('a result the library has, or one listed twice, is shown once or not at all', g[1].rows.map((r) => r.item.url).join() === 'u1,u2,u3');
  check('a result being imported carries its import', g[1].rows[1].import?.phase === 'running' && g[1].rows[0].import === null);
  check('an import no longer among the results keeps a row of its own', g[2].rows.length === 1 && g[2].rows[0].item.url === 'u9');
  check('a finished import is a library song, not an import', !g.some((x) => x.rows.some((r) => r.item?.url === 'u8')));
  const off = songSearchGroups({ local, online: null, imports: new Map(), librarySources });
  check('with online search off there is only the library', off.length === 1 && off[0].kind === 'local');
  const none = songSearchGroups({ local: [], online: [], imports: new Map(), librarySources });
  check('empty groups are left out', none.length === 0);
  const offImporting = songSearchGroups({ local: [], online: null, imports: new Map([['u9', { phase: 'waiting', item: item('u9') }]]), librarySources });
  check('turned off, an import under way still shows', offImporting.length === 1 && offImporting[0].kind === 'importing');
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
