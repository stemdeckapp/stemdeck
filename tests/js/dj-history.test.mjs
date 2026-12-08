// DJ Mode: undo and redo for the set (static/js/dj/djHistory.js).
//
// These checks hold: a step undone gives back the set before it, and
// redone the set after it, for every kind of edit (a song added, moved,
// taken out with its join, a join's length, Free length, style, fades,
// curve, outAt and inFrom); a step laid on a set another tab or the Trash
// changed since keeps that change; a join-only step never reorders the
// songs; the run's lock check; the history's cap, and a new edit clearing
// what could be redone. The DOM and the server are not tested here.
//
// Run:  node tests/js/dj-history.test.mjs

import { applyStep, keepsLock, createHistory, sameSet, snapshot, HISTORY_MAX } from '../../static/js/dj/djHistory.js';
import { setPlace, setAppend, setRemove, setJoin } from '../../static/js/dj/djModel.js';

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
const show = (s) => JSON.stringify(s);

const base = {
  songs: ['a', 'b', 'c', 'd'],
  joins: { b: { bars: 8, style: 'cut' }, c: { bars: 16, style: 'blend', fadeOut: 0.25, curve: 'smooth' } },
};

// Every kind of edit, undone and redone on the set it left.
const edits = {
  'a song added': (s) => setAppend(s, 'e'),
  'a song put in the middle': (s) => setPlace(s, 'e', 'a'),
  'a song moved': (s) => setPlace(s, 'a', 'c'),
  'a song taken out, with its join': (s) => setRemove(s, 'b'),
  'a join\'s length': (s) => setJoin(s, 'd', { bars: 4, style: 'blend' }),
  'a Free length': (s) => setJoin(s, 'c', { ...s.joins.c, beats: 22 }),
  'a cut\'s Free length in ms': (s) => setJoin(s, 'b', { ...s.joins.b, ms: 1250 }),
  'a style': (s) => setJoin(s, 'b', { bars: 8, style: 'drumsOut' }),
  'the fades': (s) => setJoin(s, 'c', { ...s.joins.c, fadeOut: 0.5, fadeIn: 0.6 }),
  'the curve': (s) => setJoin(s, 'c', { ...s.joins.c, curve: 'linear' }),
  'outAt': (s) => setJoin(s, 'c', { ...s.joins.c, outAt: 90, outFor: 'b' }),
  'inFrom': (s) => setJoin(s, 'd', { bars: 16, style: 'blend', inFrom: 3.5 }),
  'a join put back on the default': (s) => setJoin(s, 'b', { bars: 16, style: 'blend' }),
};
for (const [name, op] of Object.entries(edits)) {
  const before = snapshot(base);
  const after = op(base);
  const undone = applyStep(after, after, before);
  const redone = applyStep(undone, before, after);
  check(`${name}: undo gives back the set before, redo the set after`, sameSet(undone, before) && sameSet(redone, after), `${show(undone)} / ${show(redone)}`);
}

// ─── Laid on a set that changed since ───

{
  const before = snapshot(base);
  const after = setPlace(base, 'a', 'c'); // b c a d
  // Another tab added 'x' after 'c' and took out 'd' meanwhile.
  const now = setRemove(setPlace(after, 'x', 'c'), 'd'); // b c x a
  const undone = applyStep(now, after, before);
  check('a move undone puts the song back, keeps a song added since, and does not bring back one taken out since', show(undone.songs) === show(['a', 'b', 'c', 'x']), show(undone.songs));
  const joinStep = { from: setJoin(base, 'd', { bars: 4, style: 'blend' }), to: snapshot(base) };
  const reordered = { ...joinStep.from, songs: ['d', 'c', 'b', 'a'] };
  const joinUndone = applyStep(reordered, joinStep.from, joinStep.to);
  check('a join change undone leaves the order another tab made alone', show(joinUndone.songs) === show(['d', 'c', 'b', 'a']) && joinUndone.joins.d === undefined, show(joinUndone));
  const otherJoin = setJoin(joinStep.from, 'c', { bars: 32, style: 'blend' });
  const keepsOther = applyStep(otherJoin, joinStep.from, joinStep.to);
  check('undoing one join keeps another join changed since', keepsOther.joins.c?.bars === 32 && keepsOther.joins.d === undefined);
  const removed = setRemove(base, 'b');
  const goneElsewhere = setRemove(removed, 'c');
  const back = applyStep(goneElsewhere, removed, snapshot(base));
  check('a removal undone brings the song and its join back, not another removed since', show(back.songs) === show(['a', 'b', 'd']) && back.joins.b?.style === 'cut' && back.joins.c === undefined, show(back));
  check('joins only of songs in the set are kept', Object.keys(back.joins).every((id) => back.songs.includes(id)));
}

// ─── The run's lock ───

{
  check('no run: every step is allowed', keepsLock(['a', 'b'], ['b', 'a'], -1));
  check('the locked songs in their places: allowed', keepsLock(['a', 'b', 'c', 'd'], ['a', 'b', 'd', 'c'], 1));
  check('a locked song moved: refused', !keepsLock(['a', 'b', 'c'], ['b', 'a', 'c'], 1));
  check('a song put before a locked one: refused', !keepsLock(['a', 'b', 'c'], ['a', 'x', 'b', 'c'], 1));
  check('a locked song taken out: refused', !keepsLock(['a', 'b', 'c'], ['a', 'c'], 1));
}

// ─── The history ───

{
  const h = createHistory(3);
  const s0 = snapshot(base);
  const s1 = setAppend(s0, 'e');
  const s2 = setRemove(s1, 'a');
  check('an edit that changed nothing is not a step', !h.push(s0, snapshot(s0)) && !h.canUndo());
  h.push(s0, s1);
  h.push(s1, s2);
  check('two edits: two steps to undo, none to redo', h.size().undo === 2 && !h.canRedo());
  const u = h.peekUndo();
  check('the step to undo goes from the last edit\'s after to its before', sameSet(u.from, s2) && sameSet(u.to, s1));
  h.undone(true);
  check('undone: it can be redone', h.size().undo === 1 && h.canRedo() && sameSet(h.peekRedo().to, s2));
  h.redone(true);
  check('redone: it can be undone again', h.size().undo === 2 && !h.canRedo());
  h.undone(true);
  h.push(s1, setAppend(s1, 'f'));
  check('a new edit clears what could be redone', !h.canRedo() && h.size().undo === 2);
  h.undone(false);
  check('a step refused is dropped, not kept to redo', h.size().undo === 1 && !h.canRedo());
  for (let k = 0; k < 6; k++) h.push(s0, setAppend(s0, `n${k}`));
  check('the history keeps its last steps only', h.size().undo === 3);
  check('a page\'s history holds HISTORY_MAX steps', createHistory().size().undo === 0 && HISTORY_MAX === 100);
  const live = { songs: ['a'], joins: {} };
  const h2 = createHistory();
  h2.push(live, { songs: ['a', 'b'], joins: {} });
  live.songs.push('z');
  check('a step keeps its own copy of the set', show(h2.peekUndo().to.songs) === show(['a']));
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
