/** Who may open and restart tables, on a real server: a limit per visitor
 *  network, one seat per connection, a rematch only after the match. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { freePort } = require('./helpers/free-port');
const { testDatabaseUrl } = require('./helpers/test-db');

const LIMIT = 3;
let port = 0;
let server = null;
let dataDir = null;

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikdame-limits-'));
  port = await freePort();
  server = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, PIKDAME_DATABASE_URL: testDatabaseUrl('session_limits'), PORT: String(port), PIKDAME_DATA_DIR: dataDir,
      PIKDAME_TRUST_PROXY: '1', PIKDAME_MAX_SESSIONS_PER_NETWORK: String(LIMIT), PIKDAME_ONNX: '0',
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 15000;
  for (;;) {
    const up = await fetch(`http://127.0.0.1:${port}/healthz`).then(() => true, () => false);
    if (up) return;
    if (Date.now() > deadline) throw new Error('server did not come up');
    await new Promise((r) => setTimeout(r, 100));
  }
});
test.after(async () => {
  const gone = new Promise((r) => server.once('exit', r));
  server.kill();
  await gone;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A client behind the proxy; `until(pred)` also looks at messages that already arrived. */
async function connect(t, ip) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'X-Forwarded-For': ip } });
  const seen = [];
  const waiting = new Set();
  ws.on('message', (raw) => { seen.push(JSON.parse(raw)); for (const check of [...waiting]) check(); });
  t.after(() => ws.close());
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    seen,
    send: (msg) => ws.send(JSON.stringify(msg)),
    until: (pred, from = 0) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(check); reject(new Error(`timeout; last: ${JSON.stringify(seen.at(-1)).slice(0, 200)}`)); }, 8000);
      function check() {
        const hit = seen.slice(from).find(pred);
        if (!hit) return;
        clearTimeout(timer); waiting.delete(check); resolve(hit);
      }
      waiting.add(check); check();
    }),
  };
}
const isType = (type) => (m) => m.type === type;
const inPhase = (phase) => (m) => m.type === 'state' && m.state.phase === phase;

test('one connection cannot fill the server; other networks still get a table', async (t) => {
  const greedy = await connect(t, '2001:db8:1:2::1');
  for (let i = 0; i < LIMIT + 2; i++) greedy.send({ type: 'createSession', name: 'Gast' });
  const refused = await greedy.until(isType('error'));
  assert.match(refused.error, /^Von deinem Anschluss sind gerade sehr viele Spiele offen/);
  await greedy.until(() => greedy.seen.filter(isType('joined')).length === LIMIT && greedy.seen.filter(isType('error')).length === 2);

  const neighbour = await connect(t, '2001:db8:1:2:ffff::9'); // another address of the same line
  neighbour.send({ type: 'startTutorial', name: 'Gast' });
  assert.match((await neighbour.until(isType('error'))).error, /^Von deinem Anschluss/);

  const other = await connect(t, '198.51.100.4');
  other.send({ type: 'createSession', name: 'Ada' });
  await other.until(isType('joined'));
});

test('a connection that opens another table leaves the seat it held', async (t) => {
  const anna = await connect(t, '198.51.100.10');
  anna.send({ type: 'createSession', name: 'Anna' });
  const first = await anna.until(isType('joined'));
  const ben = await connect(t, '198.51.100.11');
  ben.send({ type: 'joinSession', code: first.sessionCode, name: 'Ben' });
  await ben.until(isType('joined'));

  const before = ben.seen.length;
  anna.send({ type: 'createSession', name: 'Anna' });
  const second = await anna.until((m) => m.type === 'joined' && m.sessionCode !== first.sessionCode);
  await ben.until((m) => m.type === 'state' && m.state.players.some((p) => p.id === first.playerId && !p.connected), before);

  // The new seat is the one that acts, and the old one is still hers to return to.
  anna.send({ type: 'joinSession', code: second.sessionCode, name: 'Anna', playerId: second.playerId, playerToken: second.playerToken });
  await anna.until(() => anna.seen.filter(isType('joined')).length === 3); // concurrent joins finish in any order
  const mark = ben.seen.length;
  anna.send({ type: 'joinSession', code: first.sessionCode, name: 'Anna', playerId: first.playerId, playerToken: first.playerToken });
  await ben.until((m) => m.type === 'state' && m.state.players.some((p) => p.id === first.playerId && p.connected), mark);
});

test('a rematch needs a finished match', async (t) => {
  const anna = await connect(t, '198.51.100.20');
  anna.send({ type: 'createSession', name: 'Anna' });
  const { sessionCode, playerId } = await anna.until(isType('joined'));
  const ben = await connect(t, '198.51.100.21');
  ben.send({ type: 'joinSession', code: sessionCode, name: 'Ben' });
  await ben.until(isType('joined'));
  ben.send({ type: 'lobbyReady' });
  anna.send({ type: 'lobbyReady' });
  anna.send({ type: 'startGame', houseRules: {} });
  await ben.until((m) => m.type === 'state' && ['cutting', 'playing'].includes(m.state.phase));

  const before = ben.seen.length;
  ben.send({ type: 'rematch' });
  const refused = await ben.until(isType('error'), before);
  assert.equal(refused.error, 'Eine neue Partie gibt es erst, wenn diese zu Ende ist.');
  assert.ok(!ben.seen.slice(before).some(inPhase('lobby')), 'the match goes on');

  // Both give up: the match is over, and now the same message opens the lobby.
  for (const c of [anna, ben]) c.send({ type: 'performCut', position: 0.5 });
  await ben.until(inPhase('playing'));
  anna.send({ type: 'forfeitRound' });
  ben.send({ type: 'forfeitRound' });
  await ben.until(inPhase('gameOver'));
  const over = ben.seen.length;
  ben.send({ type: 'rematch' });
  await ben.until(inPhase('lobby'), over);
  // The slower tap of the other player changes nothing and is no error.
  const errors = anna.seen.filter(isType('error')).length;
  anna.send({ type: 'rematch' });
  anna.send({ type: 'setDealer', playerId });
  await anna.until((m) => m.type === 'state' && m.state.phase === 'lobby', anna.seen.length);
  assert.equal(anna.seen.filter(isType('error')).length, errors);
});
