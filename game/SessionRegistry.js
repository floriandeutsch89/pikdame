// game/SessionRegistry.js
// Verwaltung paralleler Spiel-Sessions für den (öffentlich hostbaren) Server.
// Jede Session hat einen kryptographisch zufälligen, kurzen Beitritts-Code -
// NUR wer den Code kennt, kann beitreten. Enthält außerdem die nötigen
// Schutzmechanismen für einen öffentlichen Betrieb: Obergrenze paralleler
// Sessions (Speicher-/DoS-Schutz) und automatisches Aufräumen inaktiver
// Sessions (sonst wächst der Speicher eines lange laufenden Containers
// unbegrenzt).
const crypto = require('crypto');

// Alphabet ohne leicht verwechselbare Zeichen (kein O/0, I/1/L, U/V):
// gut vorlesbar und auf dem Handy tippbar.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTWXYZ23456789';
const CODE_LENGTH = 6;

const DEFAULTS = {
  // Gemessen (scripts/load-test.js): 500 parallele Partien laufen sauber -
  // Event-Loop-Latenz im Median 0 ms, p95 1 ms, ~100 MB RSS. Bei 200 lag das
  // alte Limit GENAU auf dem Zielwert, d. h. die 201. Partie wurde bereits
  // abgewiesen. Mit 500 ist Luft nach oben; per PIKDAME_MAX_SESSIONS anpassbar.
  maxSessions: 500,
  // Live sessions one visitor network may have opened (`openedFrom`): a family or a club evening fits.
  maxSessionsPerNetwork: 20,
  // A table nobody sits at and nobody plays may make room for a new one of the same network after this.
  replaceableAfterMs: 60 * 1000,
  // Session ohne verbundene Spieler wird nach dieser Inaktivität entfernt.
  emptySessionTtlMs: 30 * 60 * 1000, // 30 Minuten
  // Harte Obergrenze, selbst wenn noch jemand verbunden ist (hängende Sockets).
  maxSessionAgeMs: 24 * 60 * 60 * 1000, // 24 Stunden
};

function generateCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

/**
 * Entfernt alles aus Nutzereingaben (Spieler-/Teamnamen), was in HTML-Kontexten
 * gefährlich werden könnte, und begrenzt die Länge. Whitelist statt Blacklist:
 * Buchstaben (inkl. Umlaute), Ziffern, Leerzeichen und wenige harmlose Zeichen.
 */
function sanitizeName(raw, maxLen = 16) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[^\p{L}\p{N} ._\-!?]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned;
}

function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LENGTH);
}

class SessionRegistry {
  /**
   * @param {(session) => GameManager} createGame - Fabrik, die pro Session
   *   einen GameManager erzeugt (bekommt das Session-Objekt, um sendTo an
   *   die Session-Sockets zu binden).
   * @param {object} options - Limits/TTLs (siehe DEFAULTS), now() injizierbar für Tests.
   */
  constructor(createGame, options = {}) {
    this.createGame = createGame;
    this.options = { ...DEFAULTS, ...options };
    this.now = options.now || (() => Date.now());
    // Called with each session before it goes (delete or cleanup); a throw never stops the removal.
    this.onRemove = typeof options.onRemove === 'function' ? options.onRemove : null;
    this.sessions = new Map(); // code -> { code, game, sockets: Map<playerId, ws>, createdAt, lastActivity }
  }

  _removing(session) {
    if (!this.onRemove || !session) return;
    try { this.onRemove(session); } catch (e) { /* never blocks the cleanup */ }
  }

  /** Nobody connected, no match running, idle for a moment (a join may still be under way). */
  _isReplaceable(session) {
    const phase = session.game && session.game.phase;
    if (phase !== 'lobby' && phase !== 'gameOver' && phase !== 'abandoned') return false;
    if (this.now() - session.lastActivity < this.options.replaceableAfterMs) return false;
    return ![...session.sockets.values()].some((ws) => ws && ws.readyState === 1);
  }

  /** True when `network` may open one more session; gives up its oldest replaceable one if needed. */
  _hasRoomFor(network) {
    const own = [...this.sessions.values()].filter((s) => s.openedFrom === network);
    if (own.length < this.options.maxSessionsPerNetwork) return true;
    const oldest = own.filter((s) => this._isReplaceable(s)).sort((a, b) => a.lastActivity - b.lastActivity)[0];
    if (!oldest) return false;
    this.delete(oldest.code);
    return true;
  }

  /** @param {object} extra - session fields; `openedFrom` (networkKey, null = unknown) counts towards the network's limit. */
  create(extra = {}) {
    if (extra.openedFrom && !this._hasRoomFor(extra.openedFrom)) {
      return { error: 'Von deinem Anschluss sind gerade sehr viele Spiele offen - bitte beende erst eines davon.' };
    }
    if (this.sessions.size >= this.options.maxSessions) {
      return { error: 'Der Server ist derzeit voll - bitte später erneut versuchen.' };
    }
    let code;
    do {
      code = generateCode();
    } while (this.sessions.has(code));

    const session = {
      code,
      sockets: new Map(),
      createdAt: this.now(),
      lastActivity: this.now(),
      // Challenge sessions carry their seed/date so createGame can pass
      // them into the GameManager (identical decks for everyone).
      ...extra,
    };
    session.game = this.createGame(session);
    this.sessions.set(code, session);
    return { session };
  }

  /**
   * Stellt eine Session aus einem Snapshot wieder her (Deployment-Neustart):
   * gleicher Code, frischer GameManager (der Aufrufer spielt den Spielzustand
   * per Object.assign ein). Zu alte Snapshots werden abgelehnt.
   */
  restore({ code, createdAt, lastActivity }) {
    if (!code || this.sessions.has(code)) return null;
    if (this.sessions.size >= this.options.maxSessions) return null;
    if (this.now() - (createdAt || 0) > this.options.maxSessionAgeMs) return null;
    const session = {
      code,
      sockets: new Map(),
      createdAt: createdAt || this.now(),
      lastActivity: this.now(), // frisch anfassen, damit der Cleanup Zeit für Reconnects lässt
    };
    session.game = this.createGame(session);
    this.sessions.set(code, session);
    return session;
  }

  get(rawCode) {
    const code = normalizeCode(rawCode);
    return this.sessions.get(code) || null;
  }

  touch(session) {
    session.lastActivity = this.now();
  }

  delete(code) {
    const session = this.sessions.get(code);
    this._removing(session);
    if (session && session.game && typeof session.game.destroy === 'function') {
      session.game.destroy();
    }
    this.sessions.delete(code);
  }

  /**
   * Entfernt inaktive Sessions. Wird periodisch aufgerufen.
   * Gibt die Anzahl entfernter Sessions zurück.
   */
  cleanup() {
    const now = this.now();
    let removed = 0;
    for (const [code, session] of this.sessions) {
      const connected = [...session.sockets.values()].some((ws) => ws && ws.readyState === 1);
      const idleFor = now - session.lastActivity;
      const age = now - session.createdAt;
      // A solo game waiting for its player (daily challenge: until the day
      // ends) owns its own deadline - the empty-session TTL must not cut it.
      const heldUntil = session.game && session.game.soloPausedUntil;
      const held = typeof heldUntil === 'number' && heldUntil > now;
      const emptyAndStale = !connected && !held && idleFor > this.options.emptySessionTtlMs;
      const tooOld = age > this.options.maxSessionAgeMs;
      if (emptyAndStale || tooOld) {
        for (const ws of session.sockets.values()) {
          try {
            if (ws && ws.readyState === 1) ws.close();
          } catch (e) {
            /* Socket war schon zu */
          }
        }
        this._removing(session);
        if (session.game && typeof session.game.destroy === 'function') {
          session.game.destroy();
        }
        this.sessions.delete(code);
        removed++;
      }
    }
    return removed;
  }

  get size() {
    return this.sessions.size;
  }
}

module.exports = { SessionRegistry, sanitizeName, normalizeCode, generateCode, CODE_ALPHABET, CODE_LENGTH };
