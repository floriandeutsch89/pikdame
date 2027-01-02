// game/GuestCleanup.js
// Deletes idle guests who never chose a name ("Spieler427", client.js currentName): they
// filled the statistics board for good. Chosen names, accounts and Stammtisch members stay.
'use strict';
const { ensureMigrated } = require('./Migrations');
const { inTransaction } = require('./Database');

const IDLE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
// Small: each deleted player costs the cascade a scan of play_attempts (docs/developer/schema.md).
const BATCH = 50;
// player_key is lower case; "Spieler 2" is the server's own fallback (GameManager).
const RANDOM_NAME = '^spieler ?[0-9]{1,3}$';

// SKIP LOCKED: a guest being written right now is playing. Unconfirmed sign-ups have no
// player_id yet, so accounts are matched by name too.
const IDLE_GUESTS = `SELECT p.id FROM players p
  WHERE p.player_key ~ $1 AND GREATEST(p.created_at, p.updated_at, p.last_seen_at) < $2
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.player_id = p.id OR LOWER(u.username) = p.player_key)
    AND NOT EXISTS (SELECT 1 FROM stammtisch_members m WHERE m.player_id = p.id)
    AND NOT EXISTS (SELECT 1 FROM stammtische s WHERE s.owner_player_id = p.id)
  ORDER BY p.id LIMIT $3 FOR UPDATE OF p SKIP LOCKED`;

function createGuestCleanup(pool, { now = () => Date.now(), batch = BATCH, logError = (m) => console.error(m) } = {}) {
  let timers = null;

  const pruneBatch = (cutoff) => inTransaction(pool, async (c) => {
    const ids = (await c.query(IDLE_GUESTS, [RANDOM_NAME, cutoff, batch])).rows.map((r) => r.id);
    if (!ids.length) return 0;
    // The match stays for the others; the foreign key alone would keep the name.
    await c.query('UPDATE game_seats SET player_id = NULL, player_name = NULL WHERE player_id = ANY($1::bigint[])', [ids]);
    return (await c.query('DELETE FROM players WHERE id = ANY($1::bigint[])', [ids])).rowCount;
  });

  /** Deletes every idle random-name guest: the count, or null on failure. */
  async function prune() {
    let total = 0;
    try {
      await ensureMigrated(pool);
      const cutoff = new Date(now() - IDLE_DAYS * DAY_MS);
      for (let n = batch; n === batch; total += n) n = await pruneBatch(cutoff);
    } catch (e) {
      logError(`[guests] cleanup failed: ${e.message}`);
      return null;
    } finally {
      if (total) console.log(`[guests] ${total} guest(s) without a chosen name, idle for ${IDLE_DAYS} days, deleted`);
    }
    return total;
  }

  /** Soon after the start, then every few hours; the timers never keep the process alive. */
  function start({ firstMs = 2 * 60 * 1000, everyMs = 6 * 60 * 60 * 1000 } = {}) {
    stop();
    timers = [setTimeout(prune, firstMs), setInterval(prune, everyMs)];
    for (const t of timers) t.unref();
  }

  function stop() {
    if (!timers) return;
    clearTimeout(timers[0]);
    clearInterval(timers[1]);
    timers = null;
  }

  return { prune, start, stop };
}

module.exports = { createGuestCleanup, IDLE_DAYS, RANDOM_NAME };
