// Durable single-writer store for the Model Kit host service.
// One SQLite file holds the serialized engine state, host metadata, an activity log and the
// Priors poll history. Every mutation is committed in a transaction together with its event.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const MAX_EVENTS = 600;
const MAX_POLLS = 120;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS engine_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    json TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    wall_at INTEGER NOT NULL,
    type TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail TEXT
  );
  CREATE TABLE IF NOT EXISTS priors_polls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    status TEXT NOT NULL,
    version TEXT,
    date TEXT,
    error TEXT,
    duration_ms INTEGER NOT NULL
  );
`;

export class Store {
  /** @param {string} dbPath Path to the SQLite file, or ":memory:". */
  constructor(dbPath) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.db.exec(SCHEMA);
    this.stmts = {
      readState: this.db.prepare("SELECT json, revision, updated_at FROM engine_state WHERE id = 1"),
      upsertState: this.db.prepare(
        "INSERT INTO engine_state (id, json, revision, updated_at) VALUES (1, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET json = excluded.json, revision = excluded.revision, updated_at = excluded.updated_at",
      ),
      getMeta: this.db.prepare("SELECT value FROM meta WHERE key = ?"),
      setMeta: this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      insertEvent: this.db.prepare("INSERT INTO events (at, wall_at, type, summary, detail) VALUES (?, ?, ?, ?, ?)"),
      trimEvents: this.db.prepare("DELETE FROM events WHERE seq <= (SELECT MAX(seq) FROM events) - ?"),
      recentEvents: this.db.prepare("SELECT seq, at, wall_at AS wallAt, type, summary, detail FROM events ORDER BY seq DESC LIMIT ?"),
      insertPoll: this.db.prepare("INSERT INTO priors_polls (at, ok, status, version, date, error, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)"),
      trimPolls: this.db.prepare("DELETE FROM priors_polls WHERE id <= (SELECT MAX(id) FROM priors_polls) - ?"),
      recentPolls: this.db.prepare("SELECT id, at, ok, status, version, date, error, duration_ms AS durationMs FROM priors_polls ORDER BY id DESC LIMIT ?"),
      clearEvents: this.db.prepare("DELETE FROM events"),
      clearPolls: this.db.prepare("DELETE FROM priors_polls"),
    };
  }

  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already be rolled back by SQLite.
      }
      throw err;
    }
  }

  readState() {
    const row = this.stmts.readState.get();
    return row ? { json: row.json, revision: row.revision, updatedAt: row.updated_at } : null;
  }

  /**
   * Persist the engine snapshot, an optional event, optional meta updates and an optional poll
   * record in one transaction. Nothing is written if any statement fails.
   */
  commit({ json, revision, wallAt, event = null, meta = {}, poll = null }) {
    this.tx(() => {
      this.stmts.upsertState.run(json, revision, wallAt);
      for (const [key, value] of Object.entries(meta)) this.stmts.setMeta.run(key, JSON.stringify(value));
      if (event) {
        this.stmts.insertEvent.run(event.at, event.wallAt ?? wallAt, event.type, event.summary, event.detail ?? null);
        this.stmts.trimEvents.run(MAX_EVENTS);
      }
      if (poll) {
        this.stmts.insertPoll.run(poll.at, poll.ok ? 1 : 0, poll.status, poll.version ?? null, poll.date ?? null, poll.error ?? null, poll.durationMs ?? 0);
        this.stmts.trimPolls.run(MAX_POLLS);
      }
    });
  }

  /** Host-only mutation (no engine state change): meta + event in one transaction. */
  commitMeta({ meta = {}, event = null, poll = null, wallAt = Date.now() }) {
    this.tx(() => {
      for (const [key, value] of Object.entries(meta)) this.stmts.setMeta.run(key, JSON.stringify(value));
      if (event) {
        this.stmts.insertEvent.run(event.at, wallAt, event.type, event.summary, event.detail ?? null);
        this.stmts.trimEvents.run(MAX_EVENTS);
      }
      if (poll) {
        this.stmts.insertPoll.run(poll.at, poll.ok ? 1 : 0, poll.status, poll.version ?? null, poll.date ?? null, poll.error ?? null, poll.durationMs ?? 0);
        this.stmts.trimPolls.run(MAX_POLLS);
      }
    });
  }

  setMetas(meta) {
    this.tx(() => {
      for (const [key, value] of Object.entries(meta)) this.stmts.setMeta.run(key, JSON.stringify(value));
    });
  }

  getMeta(key, fallback = null) {
    const row = this.stmts.getMeta.get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return fallback;
    }
  }

  recentEvents(limit = 60) {
    return this.stmts.recentEvents.all(limit).map((row) => ({
      seq: row.seq,
      at: row.at,
      wallAt: row.wallAt,
      type: row.type,
      summary: row.summary,
      detail: row.detail ? safeParse(row.detail) : null,
    }));
  }

  recentPolls(limit = 12) {
    return this.stmts.recentPolls.all(limit).map((row) => ({
      id: row.id,
      at: row.at,
      ok: row.ok === 1,
      status: row.status,
      version: row.version,
      date: row.date,
      error: row.error,
      durationMs: row.durationMs,
    }));
  }

  clearHistory() {
    this.tx(() => {
      this.stmts.clearEvents.run();
      this.stmts.clearPolls.run();
    });
  }

  close() {
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
