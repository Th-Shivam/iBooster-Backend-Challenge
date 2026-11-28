import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const configuredPath = process.env.DB_PATH || 'data/events.db';
const DB_PATH = resolve(configuredPath);

export function createDatabase(filename = DB_PATH) {
  if (filename !== ':memory:') {
    const dir = dirname(filename);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  const database = new Database(filename);

  // FULL makes a successful POST durable even if the machine loses power immediately after it.
  database.pragma('journal_mode = WAL');
  database.pragma('synchronous = FULL');
  database.pragma('foreign_keys = ON');

  database.exec(`
  CREATE TABLE IF NOT EXISTS events (
    event_id       TEXT PRIMARY KEY,
    application_id TEXT NOT NULL,
    outcome        TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'delivered', 'needs_attention')),
    receipt_id     TEXT,
    attempts       INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

  return database;
}

const db = createDatabase();

export { DB_PATH };
export function closeDatabase() {
  db.close();
}
export default db;
