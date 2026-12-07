// DJ Mode: the set kept on the server (static/js/dj/djSet.js).
//
// The Queue, the Playlist and the Timeline show one set and change it through
// djSet, which saves it with PUT /api/dj/queue on the revision it last read.
// These checks run djSet against a fake server in memory: what is sent, when,
// and what happens when another tab saved first, a save fails, or the server
// leaves out a song that went to the Trash.
//
// Run:  node tests/js/dj-set.test.mjs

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

// ─── A fake /api/dj/queue ───

const server = {
  songs: ['s1', 's2'],
  joins: { s2: { bars: 8, style: 'cut' } },
  rev: 3,
  puts: [],
  down: false,
  gone: new Set(), // songs in the Trash: the server leaves them out
};

function reply(status, data) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

globalThis.fetch = async (url, opts = {}) => {
  if (!String(url).endsWith('/api/dj/queue')) return reply(404, null);
  if (server.down) throw new Error('offline');
  const state = () => ({ songs: [...server.songs], joins: structuredClone(server.joins), rev: server.rev });
  if ((opts.method || 'GET') === 'GET') return reply(200, state());
  const body = JSON.parse(opts.body);
  server.puts.push(body);
  if ('rev' in body && body.rev !== server.rev) return reply(409, { code: 'queue_changed', ...state() });
  for (const id of Object.keys(body.joins)) {
    if (!body.songs.includes(id)) return reply(422, { detail: 'bad_join' });
  }
  server.songs = body.songs.filter((id) => !server.gone.has(id));
  server.joins = Object.fromEntries(Object.entries(body.joins).filter(([id]) => server.songs.includes(id)));
  server.rev += 1;
  return reply(200, state());
};
const quiet = console.warn;
console.warn = () => {};

const settle = () => new Promise((r) => setTimeout(r, 0));
async function idle() {
  for (let i = 0; i < 20; i++) await settle();
}

const { getSet, onSetChange, refreshSet, addToSet, removeFromSet, setJoinOf } = await import('../../static/js/dj/djSet.js');

let told = 0;
onSetChange(() => { told++; });

// ─── Nothing is saved before the server's set is read ───

addToSet('s3', undefined, []);
await idle();
check('an edit before the first read shows at once', getSet().songs.join() === 's3');
check('an edit before the first read is not sent: it would replace the whole Queue', server.puts.length === 0);

await refreshSet();
await idle();
check('after the read, the edit is laid on the server\'s set', server.songs.join() === 's1,s2,s3', server.songs.join());
check('it was sent on the revision read', server.puts[0]?.rev === 3);
check('the stored joins went with it', server.joins.s2?.style === 'cut' && server.joins.s2?.bars === 8);
check('the page shows the server\'s set', getSet().songs.join() === 's1,s2,s3');
check('listeners were told', told > 0);

// ─── Moves, joins and removal ───

addToSet('s3', 0, getSet().songs);
await idle();
check('a song added again moves, it is in the set once', server.songs.join() === 's3,s1,s2');

setJoinOf('s1', { bars: 32, style: 'bassSwap' });
await idle();
check('a join is saved with the set', server.joins.s1?.bars === 32 && server.joins.s1?.style === 'bassSwap');
check('the join shows at once', getSet().joins.s1?.bars === 32);

setJoinOf('s1', { bars: 16, style: 'blend' });
await idle();
check('setting the default join stores none', !('s1' in server.joins));

removeFromSet('s2');
await idle();
check('a song removed leaves the set', server.songs.join() === 's3,s1');
check('and its join goes with it: no join is sent for a song not in the set', !('s2' in server.joins) && !Object.keys(server.puts.at(-1).joins).includes('s2'));

// ─── Another tab saved first ───

server.songs = ['s3', 's1', 's9'];
server.rev += 5; // another tab's save
const before = server.puts.length;
addToSet('s4', undefined, getSet().songs);
await idle();
check('a refused save is laid on the set as it is now and sent again', server.songs.join() === 's3,s1,s9,s4', server.songs.join());
check('it took two sends: refused, then saved', server.puts.length - before === 2);
check('the other tab\'s song stays', getSet().songs.includes('s9'));

// ─── A save that fails ───

server.down = true;
addToSet('s5', undefined, getSet().songs);
await idle();
check('a failed save keeps the edit on screen', getSet().songs.includes('s5'));
check('and the server is unchanged', !server.songs.includes('s5'));
server.down = false;
setJoinOf('s5', { bars: 4, style: 'cut' });
await idle();
check('the next edit sends both', server.songs.includes('s5') && server.joins.s5?.bars === 4);

// ─── A song that went to the Trash ───

server.gone.add('s9');
addToSet('s6', undefined, getSet().songs);
await idle();
check('the server leaves out a song in the Trash, and the page follows it', !getSet().songs.includes('s9') && getSet().songs.includes('s6'));

// ─── An older read does not undo a newer save ───

const rev = server.rev;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if ((opts?.method || 'GET') === 'GET') return reply(200, { songs: ['old'], joins: {}, rev: rev - 2 });
  return realFetch(url, opts);
};
await refreshSet();
check('a read older than the last save is ignored', !getSet().songs.includes('old'));
globalThis.fetch = realFetch;

console.warn = quiet;
console.log(`\n${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
