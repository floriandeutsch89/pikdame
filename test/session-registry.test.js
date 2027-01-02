const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionRegistry, sanitizeName, normalizeCode, generateCode, CODE_ALPHABET, CODE_LENGTH } = require('../game/SessionRegistry');
const { networkKey } = require('../game/ClientNetwork');

function makeRegistry(opts = {}) {
  let fakeNow = 1_000_000;
  const registry = new SessionRegistry(() => ({ fakeGame: true }), {
    now: () => fakeNow,
    ...opts,
  });
  return { registry, advance: (ms) => { fakeNow += ms; } };
}

test('generateCode: richtige Länge, nur erlaubte Zeichen', () => {
  for (let i = 0; i < 200; i++) {
    const code = generateCode();
    assert.equal(code.length, CODE_LENGTH);
    for (const ch of code) assert.ok(CODE_ALPHABET.includes(ch), `unerlaubtes Zeichen: ${ch}`);
  }
});

test('create: liefert Session mit eindeutigem Code und Spiel-Instanz', () => {
  const { registry } = makeRegistry();
  const { session } = registry.create();
  assert.ok(session.code);
  assert.ok(session.game.fakeGame);
  assert.equal(registry.get(session.code), session);
});

test('get: Beitritt nur mit korrektem Code, Normalisierung (Kleinschreibung/Leerzeichen)', () => {
  const { registry } = makeRegistry();
  const { session } = registry.create();
  assert.equal(registry.get(session.code.toLowerCase()), session, 'Kleinschreibung muss funktionieren');
  assert.equal(registry.get(` ${session.code} `), session, 'Leerzeichen müssen ignoriert werden');
  assert.equal(registry.get('FALSCH'), null, 'falscher Code darf keine Session liefern');
  assert.equal(registry.get(''), null);
  assert.equal(registry.get(null), null);
});

test('create: Obergrenze paralleler Sessions wird durchgesetzt (DoS-Schutz)', () => {
  const { registry } = makeRegistry({ maxSessions: 3 });
  registry.create();
  registry.create();
  registry.create();
  const fourth = registry.create();
  assert.ok(fourth.error, 'vierte Session muss abgelehnt werden');
  assert.equal(registry.size, 3);
});

test('cleanup: leere Sessions werden nach TTL entfernt, aktive bleiben', () => {
  const { registry, advance } = makeRegistry({ emptySessionTtlMs: 1000 });
  const { session: stale } = registry.create();
  const { session: fresh } = registry.create();

  advance(1500); // beide über TTL...
  registry.touch(fresh); // ...aber fresh hatte gerade Aktivität

  const removed = registry.cleanup();
  assert.equal(removed, 1);
  assert.equal(registry.get(stale.code), null);
  assert.equal(registry.get(fresh.code), fresh);
});

test('cleanup: Sessions mit verbundenem Socket bleiben trotz Inaktivität (bis maxAge)', () => {
  const { registry, advance } = makeRegistry({ emptySessionTtlMs: 1000, maxSessionAgeMs: 10_000 });
  const { session } = registry.create();
  session.sockets.set('p1', { readyState: 1, close() {} }); // verbunden

  advance(5000);
  assert.equal(registry.cleanup(), 0, 'verbundene Session darf nicht entfernt werden');

  advance(6000); // Gesamtalter > maxAge
  assert.equal(registry.cleanup(), 1, 'nach maxAge wird auch eine verbundene Session entfernt');
});

test('sanitizeName: entfernt HTML/gefährliche Zeichen, erhält Umlaute, begrenzt Länge', () => {
  assert.equal(sanitizeName('<img src=x onerror=alert(1)>'), 'img srcx onerror'); // gefährliche Zeichen raus, auf 16 gekürzt
  assert.equal(sanitizeName('Jörg Müller'), 'Jörg Müller');
  assert.equal(sanitizeName('  viel   Abstand  '), 'viel Abstand');
  assert.equal(sanitizeName('A'.repeat(50)).length, 16);
  assert.equal(sanitizeName('"quotes\'&<>'), 'quotes');
  assert.equal(sanitizeName(123), '');
  assert.equal(sanitizeName(null), '');
});

test('normalizeCode: Großschreibung, Sonderzeichen raus, Länge begrenzt', () => {
  assert.equal(normalizeCode('ab-c 12x'), 'ABC12X');
  assert.equal(normalizeCode('abcdefghij'), 'ABCDEF');
  assert.equal(normalizeCode(null), '');
});

test('cleanup: a solo game still waiting for its player outlives the empty-session TTL', () => {
  let fakeNow = 1_000_000;
  const games = [];
  const registry = new SessionRegistry(() => {
    const g = { soloPausedUntil: null, destroy() {} };
    games.push(g);
    return g;
  }, { now: () => fakeNow });
  const { session: held } = registry.create();
  const { session: idle } = registry.create();
  held.game.soloPausedUntil = fakeNow + 10 * 60 * 60 * 1000; // challenge: until the day ends
  fakeNow += 2 * 60 * 60 * 1000;
  registry.cleanup();
  assert.equal(registry.get(held.code), held, 'the waiting challenge survives');
  assert.equal(registry.get(idle.code), null, 'an ordinary empty session is still reaped');
  fakeNow += 9 * 60 * 60 * 1000; // deadline passed
  registry.cleanup();
  assert.equal(registry.get(held.code), null, 'reaped once its own deadline has passed');
});

test('create: one network has a limit of its own, others and unknown ones are not affected', () => {
  const { registry } = makeRegistry({ maxSessionsPerNetwork: 2 });
  registry.create({ openedFrom: '203.0.113.7' });
  registry.create({ openedFrom: '203.0.113.7' });
  assert.ok(registry.create({ openedFrom: '203.0.113.7' }).error);
  assert.ok(registry.create({ openedFrom: '203.0.113.8' }).session, 'another visitor still gets a table');
  for (let i = 0; i < 4; i++) assert.ok(registry.create({ openedFrom: null }).session, 'no visitor address: only the total counts');
});

test('create: at the limit only a table nobody uses makes room', () => {
  let fakeNow = 1_000_000;
  const removed = [];
  const registry = new SessionRegistry(() => ({ phase: 'lobby', destroy() {} }), {
    now: () => fakeNow, maxSessionsPerNetwork: 3, onRemove: (s) => removed.push(s.code),
  });
  const open = () => registry.create({ openedFrom: 'net' });
  const running = open().session;
  running.game.phase = 'playing'; // its player is away, the match goes on
  const seated = open().session;
  seated.sockets.set('p1', { readyState: 1 });
  const empty = open().session;
  assert.ok(open().error, 'a fresh table is never given up: its join may still be under way');
  fakeNow += 2 * 60 * 1000;
  const next = open().session;
  assert.ok(next, 'the idle empty lobby made room');
  assert.deepEqual(removed, [empty.code]);
  assert.ok(registry.get(running.code) && registry.get(seated.code));
  next.sockets.set('p1', { readyState: 1 });
  fakeNow += 2 * 60 * 1000;
  assert.ok(open().error, 'nothing left to give up');
});

test('networkKey: IPv4 as is, IPv6 by /64, internal addresses identify nobody', () => {
  assert.equal(networkKey('203.0.113.7'), '203.0.113.7');
  assert.equal(networkKey('::ffff:203.0.113.7'), '203.0.113.7');
  const home = networkKey('2001:db8:1:2::1');
  assert.equal(networkKey('2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd'), home, 'same line, other device');
  assert.notEqual(networkKey('2001:db8:1:3::1'), home);
  assert.equal(networkKey('2001:db8::1'), '2001:db8:0:0::/64');
  for (const ip of ['127.0.0.1', '::1', '::ffff:172.18.0.1', '10.1.2.3', '192.168.178.20', 'fd00::5', 'fe80::1%eth0', 'unknown', '', undefined, 'x]/']) {
    assert.equal(networkKey(ip), null, String(ip));
  }
});
