// Changing the sign-in methods needs a recent sign-in or a confirmation (/api/reauth):
// a sign-in token alone must not be able to add a passkey or set a password.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const { JSDOM, VirtualConsole } = require('jsdom');
const { freePort } = require('./helpers/free-port');
const { testDatabaseUrl } = require('./helpers/test-db');
const { softAuthenticator } = require('./helpers/soft-authenticator');
const { call, createAdminAccount } = require('./helpers/admin-session');

const FLO = { name: 'Flo', email: 'flo@example.org', password: 'long-password-1' };
const EVA = { name: 'Eva', email: 'eva@example.org', password: 'long-password-2' };

async function bootServer(t) {
  const databaseUrl = testDatabaseUrl('reauth');
  for (const account of [FLO, EVA]) await createAdminAccount(databaseUrl, account);
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikdame-reauth-'));
  const server = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), PIKDAME_DATA_DIR: dataDir, PIKDAME_BASE_URL: origin, PIKDAME_SMTP_HOST: '',
      PIKDAME_DATABASE_URL: databaseUrl, PIKDAME_ADMINS: '', PIKDAME_TRUST_PROXY: '1', PIKDAME_ONNX: '0' },
    stdio: 'ignore',
  });
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  t.after(async () => {
    await pool.end();
    const gone = server.exitCode !== null ? null : new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  for (let i = 0; ; i++) {
    try { if ((await call(port, 'GET', '/healthz')).status === 200) break; } catch (e) { /* booting */ }
    if (i > 150) throw new Error('server did not come up');
    await new Promise((r) => setTimeout(r, 100));
  }
  // A new address per request: this is not about the limit per IP.
  let n = 0;
  const post = (p, json) => { n += 1; return call(port, 'POST', p, { json, headers: { 'X-Forwarded-For': `10.1.${n >> 8}.${n & 255}` } }); };
  const signIn = async (a, password = a.password) => (await post('/api/login', { username: a.email, password })).json.token;
  /** All sign-ins started an hour ago. */
  const age = () => pool.query("UPDATE login_sessions SET created_at = now() - interval '1 hour', authenticated_at = now() - interval '1 hour'");
  return { origin, post, signIn, age };
}

async function addPasskey(post, token, auth) {
  const o = await post('/api/passkey/add/options', { token });
  assert.strictEqual(o.status, 200, o.body);
  const r = await post('/api/passkey/add/verify', { token, flowId: o.json.flowId, response: auth.create(o.json.options) });
  assert.strictEqual(r.status, 200, r.body);
}

test('server: an older sign-in changes no sign-in method until it is confirmed, each sign-in for itself', async (t) => {
  const { post, signIn, age, origin } = await bootServer(t);
  const [mine, stolen] = [await signIn(FLO), await signIn(FLO)];
  const key = softAuthenticator(origin, 'localhost');
  await addPasskey(post, mine, key); // just signed in: no confirmation
  await age();

  const changes = (token) => [
    ['/api/passkey/add/options', { token }],
    ['/api/passkey/delete', { token, id: key.id }],
    ['/api/password/set', { token, password: 'attacker-pass' }],
    ['/api/password/remove', { token }],
  ];
  const assertRefused = async (token) => {
    for (const [p, body] of changes(token)) {
      const r = await post(p, body);
      assert.deepStrictEqual([r.status, r.json.reason], [403, 'reauth'], p);
    }
  };
  await assertRefused(mine);
  assert.strictEqual((await post('/api/account/methods', { token: mine })).json.passkeys.length, 1, 'looking is free');

  // Confirmed with the password.
  const wrong = await post('/api/reauth/verify', { token: mine, password: 'nope' });
  assert.deepStrictEqual([wrong.status, wrong.json.error], [401, 'Das Passwort stimmt nicht.']);
  assert.strictEqual((await post('/api/reauth/verify', { token: 'nope', password: FLO.password })).status, 401);
  await assertRefused(mine);
  assert.deepStrictEqual((await post('/api/reauth/verify', { token: mine, password: FLO.password })).json, { ok: true });
  assert.strictEqual((await post('/api/passkey/add/options', { token: mine })).status, 200);
  await assertRefused(stolen);

  // Confirmed with the passkey; somebody else's passkey or a flow of another account does not count.
  await age();
  const start = async (token) => (await post('/api/reauth/start', { token })).json;
  const evaToken = await signIn(EVA);
  const evaKey = softAuthenticator(origin, 'localhost');
  await addPasskey(post, evaToken, evaKey);
  let flow = (await start(mine)).passkey;
  assert.deepStrictEqual(flow.options.allowCredentials.map((c) => c.id), [key.id]);
  assert.strictEqual((await post('/api/reauth/verify', { token: mine, flowId: flow.flowId, response: evaKey.get(flow.options) })).status, 401);
  flow = (await start(evaToken)).passkey;
  assert.strictEqual((await post('/api/reauth/verify', { token: mine, flowId: flow.flowId, response: evaKey.get(flow.options) })).status, 401);
  flow = (await start(mine)).passkey;
  assert.strictEqual((await post('/api/reauth/verify', { token: mine, flowId: flow.flowId, response: key.get(flow.options, { userVerified: false }) })).status, 401, 'needs Face ID or the PIN');
  await assertRefused(mine);
  flow = (await start(mine)).passkey;
  assert.deepStrictEqual((await post('/api/reauth/verify', { token: mine, flowId: flow.flowId, response: key.get(flow.options) })).json, { ok: true });

  // The new password ends the other sign-in.
  assert.deepStrictEqual((await post('/api/password/set', { token: mine, password: 'brand-new-pass' })).json, { ok: true, otherSessions: 1 });
  assert.strictEqual((await post('/api/me', { token: mine })).json.username, 'Flo');
  assert.strictEqual((await post('/api/account/methods', { token: stolen })).status, 401);
  assert.strictEqual((await post('/api/account/methods', { token: evaToken })).status, 200, 'another account is untouched');
});

test('server: five refused confirmations lock the account\'s confirmations, also when sent at once', async (t) => {
  const { post, signIn, age } = await bootServer(t);
  const [flo, eva] = [await signIn(FLO), await signIn(EVA)];
  await age();
  const tries = await Promise.all(Array.from({ length: 12 }, (_, i) => post('/api/reauth/verify', { token: flo, password: `guess-${i}` })));
  assert.deepStrictEqual([401, 429].map((s) => tries.filter((r) => r.status === s).length), [5, 7]);
  assert.strictEqual((await post('/api/reauth/verify', { token: flo, password: FLO.password })).status, 429, 'the right one is too late');
  assert.strictEqual((await post('/api/reauth/verify', { token: eva, password: EVA.password })).status, 200, 'other accounts are not locked');
  const again = await signIn(FLO);
  assert.strictEqual((await post('/api/password/set', { token: again, password: 'brand-new-pass' })).status, 200, 'a new sign-in is the way out');
});

// --- The client ---------------------------------------------------------------
const pub = path.join(__dirname, '..', 'public');

/** The real page, signed in, with the account sheet open; api(path, body) answers. */
async function openAccount(t, api) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push(e));
  const { window } = new JSDOM(fs.readFileSync(path.join(pub, 'index.html'), 'utf8'),
    { url: 'https://play.example/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
  t.after(() => window.close());
  window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  window.requestAnimationFrame = () => 0;
  window.scrollTo = () => {};
  window.WebSocket = class { constructor() { this.readyState = 0; } addEventListener() {} removeEventListener() {} send() {} close() {} };
  window.SimpleWebAuthnBrowser = {
    browserSupportsWebAuthn: () => true,
    startAuthentication: async ({ optionsJSON }) => {
      if (optionsJSON.challenge !== 'reauth') return new Promise(() => {}); // autofill waits
      return { signed: optionsJSON.challenge };
    },
    startRegistration: async () => ({ created: true }),
  };
  const calls = [];
  window.fetch = (u, opts = {}) => {
    const p = String(u).replace(/^https:\/\/play\.example/, '').split('?')[0];
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push([p, body]);
    const reply = p === '/statusz' ? { accountsEnabled: true, passkeysEnabled: true } : p === '/api/me' ? { ok: true, username: 'Ben' } : api(p, body) || {};
    return Promise.resolve({ ok: true, json: () => Promise.resolve(reply), text: () => Promise.resolve('') });
  };
  window.sessionStorage.setItem('pikdame_splash_seen', '1');
  window.localStorage.setItem('pikdame_account_token', 'tok');
  for (const src of ['i18n.js', 'client.js']) window.eval(fs.readFileSync(path.join(pub, src), 'utf8'));
  const $ = (id) => window.document.getElementById(id);
  const shown = (id) => !$(id).classList.contains('hidden');
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
  const sent = (p) => calls.filter((c) => c[0] === p).map((c) => c[1]);
  const submit = (id) => $(id).dispatchEvent(new window.Event('submit', { cancelable: true }));
  await flush();
  $('accountBtn').click();
  await flush();
  return { $, shown, flush, sent, submit, errors };
}

test('client: a password change asks for a confirmation, then goes through with what was typed', async (t) => {
  let fresh = false;
  const c = await openAccount(t, (p, body) => ({
    '/api/account/methods': { ok: true, hasPassword: true, passkeysAvailable: true, passkeys: [], reviewMail: false },
    '/api/password/set': fresh ? { ok: true, otherSessions: 2 } : { error: 'x', reason: 'reauth' },
    '/api/reauth/start': { ok: true, hasPassword: true, passkey: null },
    '/api/reauth/verify': body && body.password === 'old-pass' ? (fresh = true, { ok: true }) : { error: 'Das Passwort stimmt nicht.' },
  }[p]));
  c.$('accSetPasswordBtn').click();
  c.$('accNewPass').value = 'new-password';
  c.submit('accSetPasswordForm');
  await c.flush();
  assert.ok(c.shown('accountReauth') && !c.shown('accountMethods'));
  assert.ok(c.shown('accReauthPassword') && !c.shown('accReauthPasskeyBtn'));
  c.$('accReauthPass').value = 'wrong';
  c.submit('accountReauth');
  await c.flush();
  assert.match(c.$('accountStatus').textContent, /stimmt nicht/);
  assert.ok(c.shown('accountReauth'), 'another try');
  c.$('accReauthPass').value = 'old-pass';
  c.submit('accountReauth');
  await c.flush();
  assert.ok(!c.shown('accountReauth') && c.shown('accountMethods'));
  assert.deepStrictEqual(c.sent('/api/password/set').map((b) => b.password), ['new-password', 'new-password']);
  assert.match(c.$('accountStatus').textContent, /anderen Geräten bist du jetzt abgemeldet/);
  assert.strictEqual(c.$('accReauthPass').value, '');
  assert.deepStrictEqual(c.errors, []);
});

test('client: a passkey confirms too; cancelling or reopening the sheet leaves everything as it was', async (t) => {
  let fresh = false;
  const c = await openAccount(t, (p) => ({
    '/api/account/methods': { ok: true, hasPassword: false, passkeysAvailable: true, passkeys: [{ id: 'pk', name: 'iPhone', createdAt: 1 }], reviewMail: false },
    '/api/passkey/add/options': fresh ? { options: {}, flowId: 'add' } : { error: 'x', reason: 'reauth' },
    '/api/passkey/add/verify': { ok: true },
    '/api/reauth/start': { ok: true, hasPassword: false, passkey: { flowId: 'f1', options: { challenge: 'reauth' } } },
    '/api/reauth/verify': (fresh = fresh || p === '/api/reauth/verify', { ok: true }),
  }[p]));
  const ask = async () => { c.$('accAddPasskeyBtn').click(); await c.flush(); };
  await ask();
  assert.ok(c.shown('accReauthPasskeyBtn') && !c.shown('accReauthPassword'));
  c.$('accReauthCancelBtn').click();
  await c.flush();
  assert.ok(!c.shown('accountReauth') && c.shown('accountMethods'));
  await ask();
  c.$('accountCloseBtn').click();
  c.$('accountBtn').click();
  await c.flush();
  assert.ok(!c.shown('accountReauth') && c.shown('accountMethods'), 'an abandoned confirmation does not block the sheet');
  await ask();
  c.$('accReauthPasskeyBtn').click();
  await c.flush();
  assert.deepStrictEqual(c.sent('/api/reauth/verify').map((b) => [b.token, b.flowId, b.response]), [['tok', 'f1', { signed: 'reauth' }]]);
  assert.match(c.$('accountStatus').textContent, /Leg jetzt deinen Passkey an/);
  await ask();
  assert.strictEqual(c.sent('/api/passkey/add/verify').length, 1);
  assert.match(c.$('accountStatus').textContent, /Passkey hinzugefügt/);
  assert.deepStrictEqual(c.errors, []);
});
