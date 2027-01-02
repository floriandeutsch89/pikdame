// Idle guests without a chosen name (game/GuestCleanup.js): who goes, who stays, and
// what the other players of their matches keep.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createGuestCleanup, IDLE_DAYS, RANDOM_NAME } = require('../game/GuestCleanup');
const { createGameHistoryStore } = require('../game/GameHistoryStore');
const { ensureMigrated } = require('../game/Migrations');
const { testPool } = require('./helpers/test-db');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const NOW = Date.UTC(2027, 0, 2, 12);
const daysAgo = (d) => new Date(NOW - d * 24 * 60 * 60 * 1000);

async function addPlayer(pool, name, idle, { updated = idle } = {}) {
  const { rows } = await pool.query(`INSERT INTO players (player_key, player_name, created_at, updated_at, last_seen_at, games_played)
    VALUES (LOWER($1), $1, $2, $3, $4, 1) RETURNING id`, [name, daysAgo(200), daysAgo(updated), idle === null ? null : daysAgo(idle)]);
  return rows[0].id;
}
const names = async (pool) => (await pool.query('SELECT player_name FROM players ORDER BY player_name')).rows.map((r) => r.player_name);

test('only idle guests with a random name go; chosen names, accounts and Stammtisch members stay', async (t) => {
  const pool = testPool(t, 'guests');
  await ensureMigrated(pool);
  for (const n of ['Spieler0', 'Spieler427', 'Spieler 2', 'SPIELER99']) await addPlayer(pool, n, IDLE_DAYS + 1);
  await addPlayer(pool, 'Spieler5', null, { updated: IDLE_DAYS + 1 }); // imported: never marked seen
  for (const n of ['Oma Gerda', 'Spieler', 'Spieler1234', 'Spielerin7', 'Mitspieler12', 'Spieler12a']) await addPlayer(pool, n, 300);
  await addPlayer(pool, 'Spieler10', IDLE_DAYS - 1);
  await addPlayer(pool, 'Spieler11', 300, { updated: 2 }); // a puzzle or floor counts as playing
  const account = await addPlayer(pool, 'Spieler20', 300);
  await addPlayer(pool, 'Spieler21', 300);
  const addUser = (name, playerId) => pool.query(`INSERT INTO users (username, email, password_hash, password_salt, player_id) VALUES ($1, $2, '', '', $3)`,
    [name, `${name.toLowerCase()}@example.org`, playerId]);
  await addUser('Spieler20', account);
  await addUser('Spieler21', null); // signed up, not confirmed yet
  const member = await addPlayer(pool, 'Spieler30', 300);
  const { rows: [table] } = await pool.query(`INSERT INTO stammtische (stammtisch_code, stammtisch_name) VALUES ('STTEST', 'Runde') RETURNING id`);
  await pool.query('INSERT INTO stammtisch_members (stammtisch_id, player_id, player_name) VALUES ($1, $2, $3)', [table.id, member, 'Spieler30']);

  const cleanup = createGuestCleanup(pool, { now: () => NOW, batch: 2 }); // several batches
  assert.equal(await cleanup.prune(), 5);
  assert.deepEqual((await names(pool)).sort(), ['Mitspieler12', 'Oma Gerda', 'Spieler', 'Spieler10', 'Spieler11', 'Spieler12a', 'Spieler1234',
    'Spieler20', 'Spieler21', 'Spieler30', 'Spielerin7'].sort());
  assert.equal(await cleanup.prune(), 0);
});

test('their matches stay for the others: the seat keeps its result and loses the name', async (t) => {
  const pool = testPool(t, 'guests');
  const history = createGameHistoryStore(pool, { legacyGamesFile: null, legacyStatsFile: null });
  await history.saveGame({
    startedAt: NOW - 1000, finishedAt: NOW, rounds: [], finalTotals: { p1: 1010, p2: 400 }, winnerId: 'p1',
    players: [{ id: 'p1', name: 'Spieler427', isBot: false }, { id: 'p2', name: 'Anna', isBot: false }],
  });
  await pool.query('UPDATE players SET created_at = $1, updated_at = $1, last_seen_at = $1', [daysAgo(40)]);
  assert.equal(await createGuestCleanup(pool, { now: () => NOW }).prune(), 1);
  assert.deepEqual(await names(pool), ['Anna']);
  const [g] = await history.gamesOf('Anna');
  assert.deepEqual(g.players.map((p) => p.name), [null, 'Anna']);
  assert.deepEqual(g.finalTotals, { p1: 1010, p2: 400 });
});

test('a guest someone is writing right now is left alone; the timer prunes; a failure is null', async (t) => {
  const pool = testPool(t, 'guests');
  await ensureMigrated(pool);
  const id = await addPlayer(pool, 'Spieler427', 90);
  const cleanup = createGuestCleanup(pool, { now: () => NOW });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM players WHERE id = $1 FOR UPDATE', [id]);
    assert.equal(await cleanup.prune(), 0);
  } finally { await c.query('ROLLBACK'); c.release(); }
  cleanup.start({ firstMs: 5, everyMs: 60000 });
  t.after(() => cleanup.stop());
  const until = Date.now() + 10000;
  while ((await names(pool)).length && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await names(pool), []);

  const logged = [];
  const broken = { query: () => Promise.reject(new Error('down')), connect: () => Promise.reject(new Error('down')) };
  assert.equal(await createGuestCleanup(broken, { logError: (m) => logged.push(m) }).prune(), null);
  assert.equal(logged.length, 1);
});

test('contract: the client still makes up names the cleanup knows, and the server runs it', () => {
  const made = /\|\| `([^`$]*)\$\{Math\.floor\(Math\.random\(\) \* (\d+)\)\}`/.exec(read('public', 'client.js'));
  assert.ok(made, 'currentName() in client.js');
  for (const n of [0, Number(made[2]) - 1]) assert.match(`${made[1]}${n}`.toLowerCase(), new RegExp(RANDOM_NAME));
  assert.match(read('server.js'), /guestCleanup\.start\(\)/);
  assert.match(read('public', 'impressum.html'), new RegExp(`<strong>${IDLE_DAYS} Tagen</strong> ohne Aktivität`));
});
