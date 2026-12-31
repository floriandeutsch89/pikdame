// Playing by keyboard, the German card faces and the landscape column widths.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const pub = path.join(__dirname, '..', 'public');

async function boot(t, { stored = {}, parentWidth = 874, landscape = false } = {}) {
  const dom = new JSDOM(fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), { url: 'https://play.example/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  for (const [k, v] of Object.entries(stored)) window.localStorage.setItem(k, v);
  const errors = [];
  const sent = [];
  window.matchMedia = (q) => ({ matches: landscape && /orientation: landscape/.test(q), addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  window.scrollTo = () => {};
  window.Element.prototype.scrollIntoView = () => {};
  const proto = window.HTMLElement.prototype;
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return this.id === 'handWrapper' ? parentWidth : 0; } });
  Object.defineProperty(proto, 'offsetWidth', { configurable: true, get() { return this.classList.contains('card') ? (landscape ? 44 : 60) : 0; } });
  let depth = 0;
  window.requestAnimationFrame = (cb) => {
    if (depth > 4) return 0;
    depth += 1;
    try { cb(Date.now()); } finally { depth -= 1; }
    return 0;
  };
  window.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ version: '0.0.0-test' }), text: () => Promise.resolve('') });
  let ws = null;
  window.WebSocket = class {
    constructor() { this.ls = {}; ws = this; this.readyState = 1; setTimeout(() => this.emit('open', {}), 0); }
    addEventListener(k, f) { (this.ls[k] = this.ls[k] || []).push(f); }
    removeEventListener() {}
    emit(k, ev) { if (typeof this[`on${k}`] === 'function') this[`on${k}`](ev); for (const f of this.ls[k] || []) f(ev); }
    send(m) { sent.push(JSON.parse(m)); }
    close() {}
  };
  window.WebSocket.OPEN = 1;
  window.WebSocket.CONNECTING = 0;
  window.addEventListener('error', (e) => errors.push(String(e.message || e.error)));
  for (const src of ['i18n.js', 'client.js']) window.eval(fs.readFileSync(path.join(pub, src), 'utf8'));
  await new Promise((r) => setTimeout(r, 10));
  const say = (m) => ws.emit('message', { data: JSON.stringify(m) });
  say({ type: 'joined', playerId: 'p1', playerToken: 't', sessionCode: 'ABCD' });
  const doc = window.document;
  return {
    window, doc, errors, sent,
    feed: (state) => say({ type: 'state', state }),
    key: (k) => (doc.activeElement || doc.body).dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })),
  };
}

const card = (id) => ({ id, suit: id[0], rank: id.slice(1) });
const HAND = ['D6', 'DJ', 'H7', 'SQ'];
function state({ hand = HAND, turnPhase = 'meld', cur = 'p1', melds = [], log = [] } = {}) {
  return {
    phase: 'playing', roundNumber: 1, currentPlayerId: cur, turnPhase, dealerId: 'b1', turnDeadline: null,
    discardTop: card('HQ'), drawPileCount: 40, discardPileCount: 4, log, tableMelds: melds, lobbyReady: [], nextRoundReady: [],
    houseRules: {}, totals: { p1: 0, b1: 0 },
    players: [
      { id: 'p1', name: 'Flo', isBot: false, connected: true, handCount: hand.length, hand: hand.map(card) },
      { id: 'b1', name: 'Gisela', isBot: true, connected: true, handCount: 15, botDifficulty: 'zen' },
    ],
  };
}
const focused = (c) => c.doc.activeElement.dataset.cardId;

test('keyboard: draw, move through the hand, select, and the focus survives every render', async (t) => {
  const c = await boot(t);
  c.key('Tab'); // the last input is a key
  c.feed(state({ turnPhase: 'draw', hand: ['D6', 'DJ', 'SQ'] }));
  const pile = c.doc.querySelector('#drawPile .pile-card');
  assert.equal(c.doc.activeElement, pile, 'my turn: the draw pile has the focus');
  assert.equal(pile.getAttribute('aria-label'), 'Nachziehstapel, 40 Karten');
  c.key('Enter');
  assert.equal(c.sent.filter((m) => m.type === 'drawFromPile').length, 1, 'one draw, not two');

  c.feed(state());
  assert.equal(focused(c), 'H7', 'the drawn card takes the focus');
  assert.equal(c.doc.querySelectorAll('#hand .card[tabindex="0"]').length, 1, 'the hand is one tab stop');
  c.key('ArrowRight');
  assert.equal(focused(c), 'SQ');
  c.key('ArrowRight');
  assert.equal(focused(c), 'SQ', 'stops at the end');
  c.key(' ');
  assert.equal(focused(c), 'SQ', 'the hand was rebuilt, the focus is back');
  assert.equal(c.doc.activeElement.getAttribute('aria-selected'), 'true');
  assert.equal(c.doc.activeElement.getAttribute('aria-label'), 'Pik Dame');
  c.key('Home');
  assert.equal(focused(c), 'D6');
  c.feed(state({ cur: 'b1', turnPhase: 'draw', hand: ['D6', 'DJ', 'H7'] }));
  assert.equal(focused(c), 'D6', 'the others play: I can still look through my hand');
  c.feed(state({ turnPhase: 'draw', hand: ['D6', 'DJ', 'H7'] }));
  assert.equal(c.doc.activeElement, pile, 'my next turn starts at the draw pile again');
  c.doc.querySelector('#hand .card').focus();
  c.feed(state({ turnPhase: 'draw', hand: ['D6', 'DJ', 'H7'] }));
  assert.equal(focused(c), 'D6', 'a later render does not pull me away');
  assert.deepEqual(c.errors, []);
});

test('keyboard: a selected card goes onto my own meld; the others\' melds only read out', async (t) => {
  const run = (id, ownerId) => ({ id, ownerId, type: 'run', suit: 'H', slots: ['H8', 'H9', 'H10'].map((x) => ({ real: card(x) })) });
  const c = await boot(t);
  c.key('Tab');
  c.feed(state({ melds: [run('m1', 'p1'), run('m2', 'b1')] }));
  c.doc.querySelector('#hand .card[data-card-id="H7"]').click();
  const mine = c.doc.querySelector('.meldGroup[data-meld-id="m1"]');
  const other = c.doc.querySelector('.meldGroup[data-meld-id="m2"]');
  assert.equal(mine.getAttribute('aria-label'), 'Hier anlegen – Folge: Herz 8, Herz 9, Herz 10');
  assert.equal(other.getAttribute('role'), 'img');
  assert.equal(other.tabIndex, -1);
  mine.focus();
  c.key('Enter');
  const { type, meldId, cardId } = c.sent[c.sent.length - 1];
  assert.deepEqual({ type, meldId, cardId }, { type: 'layOff', meldId: 'm1', cardId: 'H7' });
});

test('touch and mouse players keep their focus where it is', async (t) => {
  const c = await boot(t);
  c.doc.body.dispatchEvent(new c.window.Event('pointerdown', { bubbles: true }));
  c.feed(state({ turnPhase: 'draw' }));
  c.feed(state());
  assert.equal(c.doc.activeElement, c.doc.body);
});

test('card faces: B and D in German, J and Q by option and in English', async (t) => {
  const log = [{ t: 1, text: 'Gisela wirft Herz-Q ab.' }];
  const faces = (c) => [...c.doc.querySelectorAll('#hand .card .corner > span:first-child')].map((n) => n.textContent).join(' ');
  const c = await boot(t);
  c.feed(state({ log }));
  assert.equal(faces(c), '6 B 7 D');
  assert.equal(c.doc.getElementById('discardTopCard').textContent, 'D♥');
  assert.equal(c.doc.getElementById('logEntries').textContent, 'Gisela wirft Herz-D ab.');
  assert.equal(c.doc.querySelector('.miniPikdame b').textContent, 'D');
  c.doc.getElementById('germanRanksCheckbox').click();
  assert.equal(faces(c), '6 J 7 Q', 'switched off: at once, without a new state');
  assert.equal(c.window.localStorage.getItem('pikdame_german_ranks'), 'off');
  assert.equal(c.doc.getElementById('discardTopCard').textContent, 'Q♥');

  const en = await boot(t, { stored: { pikdame_lang: 'en' } });
  en.feed(state({ log }));
  assert.equal(faces(en), '6 J 7 Q');
  assert.ok(en.doc.getElementById('germanRanksItem').classList.contains('hidden'), 'nothing to choose in English');
});

test('the 100 hangs under the index, not at the covered right edge', async (t) => {
  const c = await boot(t);
  c.feed(state());
  assert.ok(c.doc.querySelector('#hand .card[data-card-id="SQ"] .corner > .pikdame-tag'));
});

test('landscape: a full hand of 15 has a 44 px strip per card', async (t) => {
  const ids = ['D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8'];
  const strip = async (o) => {
    const c = await boot(t, o);
    c.feed(state({ hand: ids }));
    return parseFloat(c.doc.querySelectorAll('#hand .card')[1].style.marginLeft);
  };
  assert.equal(44 + await strip({ landscape: true }), 44);
  const small = 44 + await strip({ landscape: true, parentWidth: 651 });
  assert.ok(small > 38 && small < 44, `iPhone SE on its side: ${small}px, all in view`);
});

test('meld columns: as few rows as fit, never wider than the room', async (t) => {
  const { planMeldColumns, columnWidthFor } = (await boot(t)).window.PikdameMeldColumns;
  assert.equal(columnWidthFor([68, 68, 68], 1, 6), 216);
  assert.equal(columnWidthFor([68, 68, 68], 2, 6), 142);
  // The table of the review: 2 + 6 + 3 + 3 melds in 730 px fit in two rows.
  const cols = planMeldColumns([[82, 82], [68, 68, 68, 68, 96, 68], [68, 68, 68], [68, 68, 68]], 730);
  assert.ok(cols.reduce((a, b) => a + b, 0) + 24 <= 730, String(cols));
  assert.ok(cols[1] > cols[0], 'who laid more gets more');
  const full = Array.from({ length: 4 }, () => Array(12).fill(68));
  assert.ok(planMeldColumns(full, 730).reduce((a, b) => a + b, 0) + 24 <= 730, 'a crowded table grows down, not out');
});
