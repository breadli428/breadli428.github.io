// Leaderboard for the games on breadli428.github.io: a Cloudflare Worker with a D1 database bound as `DB`.
//
//   GET  /?game=<id>                         -> { entries: [...] }          the top 10 for that game
//   POST /  { game, name, you, them }        -> { entries: [...], placed }  placed: the new entry's place (0 = first), or -1
//
// An entry is { name, country, date, you, them }. For the two games played against Chenhao (table tennis, soccer),
// `you` : `them` is the final score and the fewer points Chenhao got, the higher the entry ranks. For the two solo
// games (dim sum, air traffic), `you` is the score, `them` is 0, and the higher score ranks higher. Ties go to
// whoever was there first. A score gets on the board only if it beats at least one entry already there, and the
// board keeps the best ten. The country comes from Cloudflare's own lookup of the visitor's address
// (request.cf.country); the address itself is never read or stored. The date is the server's, in UTC.
//
// See README.md in this folder for how to deploy it.

const ORIGINS = ['https://breadli428.github.io', 'http://localhost:1313', 'http://127.0.0.1:1313'];   // pages allowed to call this
const TOP = 10;

// Per game: whether it is a duel against Chenhao, Chenhao's own entry [you, them], and which scores can really happen.
const GAMES = {
  'table-tennis': { duel: true, seed: [11, 3], real: (you, them) => you >= 11 && you <= 99 && you - them >= 2 && (you === 11 || you - them === 2) },
  'soccer': { duel: true, seed: [5, 3], real: (you, them) => you === 5 && them < 5 },
  'dim-sum': { duel: false, seed: [180, 0], real: (you, them) => you >= 1 && you <= 430 && them === 0 },
  'air-traffic': { duel: false, seed: [50, 0], real: (you, them) => you >= 1 && you <= 2000 && them === 0 },
};
const SEED = { name: 'Chenhao', country: 'CH', date: '2026-12-26' };

// What entries are sorted by: the lower, the better.
const order = (game, you, them) => (GAMES[game].duel ? them : -you);

let ready = null;                                                   // the table is made on first use, once per start of the Worker
function table(env) {
  if (!ready) {
    ready = env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS scores (id INTEGER PRIMARY KEY AUTOINCREMENT, game TEXT NOT NULL, name TEXT NOT NULL, ' +
      'country TEXT NOT NULL, date TEXT NOT NULL, you INTEGER NOT NULL, them INTEGER NOT NULL, ord INTEGER NOT NULL)'
    ).run().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// The board for a game: the stored entries and Chenhao's own, best first, at most ten.
async function board(env, game) {
  await table(env);
  const { results } = await env.DB.prepare(
    'SELECT id, name, country, date, you, them, ord FROM scores WHERE game = ?1 ORDER BY ord ASC, id ASC LIMIT ?2'
  ).bind(game, TOP).run();
  const [you, them] = GAMES[game].seed;
  const all = [{ id: 0, ...SEED, you, them, ord: order(game, you, them) }, ...(results || [])];
  return all.sort((a, b) => a.ord - b.ord || a.id - b.id).slice(0, TOP);
}

const shown = (entries, mine) => entries.map((e) => ({ name: e.name, country: e.country, date: e.date, you: e.you, them: e.them, ...(e.id === mine ? { mine: true } : {}) }));

// A name as it will be stored: no control characters, single spaces, at most 20 characters.
function tidy(name) {
  if (typeof name !== 'string') return '';
  const clean = name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, 20).join('').trim();
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

      if (request.method === 'GET') {
        const game = new URL(request.url).searchParams.get('game');
        if (!Object.hasOwn(GAMES, game)) return reply({ error: 'Unknown game.' }, 400);
        return reply({ entries: shown(await board(env, game)) });
      }

      if (request.method === 'POST') {
        if (!ORIGINS.includes(origin)) return reply({ error: 'Not allowed from here.' }, 403);
        const text = await request.text();
        if (text.length > 1000) return reply({ error: 'Too long.' }, 400);
        let data;
        try { data = JSON.parse(text); } catch (e) { return reply({ error: 'Not JSON.' }, 400); }
        const { game } = data || {}, you = data && data.you, them = data && data.them, name = tidy(data && data.name);
        if (!Object.hasOwn(GAMES, game)) return reply({ error: 'Unknown game.' }, 400);
        if (!Number.isInteger(you) || !Number.isInteger(them) || you < 0 || them < 0 || !GAMES[game].real(you, them)) return reply({ error: 'Not a score this game can end on.' }, 400);
        if (!name) return reply({ error: 'A name is needed.' }, 400);

        const ord = order(game, you, them), before = await board(env, game);
        if (!before.some((e) => ord < e.ord)) return reply({ entries: shown(before), placed: -1 });   // it beats nothing on the board

        const cf = request.cf || {}, country = typeof cf.country === 'string' && /^[A-Z]{2}$/.test(cf.country) && cf.country !== 'XX' ? cf.country : '';
        const date = new Date().toISOString().slice(0, 10);
        // Add it, and in the same transaction drop whatever no longer makes the ten.
        const [added] = await env.DB.batch([
          env.DB.prepare('INSERT INTO scores (game, name, country, date, you, them, ord) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)').bind(game, name, country, date, you, them, ord),
          env.DB.prepare('DELETE FROM scores WHERE game = ?1 AND id NOT IN (SELECT id FROM scores WHERE game = ?1 ORDER BY ord ASC, id ASC LIMIT ?2)').bind(game, TOP),
        ]);
        const mine = added.meta.last_row_id, after = await board(env, game);
        return reply({ entries: shown(after, mine), placed: after.findIndex((e) => e.id === mine) });
      }

      return reply({ error: 'Use GET or POST.' }, 405);
    } catch (e) {
      return reply({ error: 'The leaderboard is having trouble. Try again in a moment.' }, 500);
    }
  },
};
