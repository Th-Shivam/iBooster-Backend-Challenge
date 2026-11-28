import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const DB_PATH = resolve(process.env.DB_PATH || 'data/events.db');

// Ensure the directory exists
const dir = dirname(DB_PATH);
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

const db = new Database(DB_PATH);

// Safety and performance settings
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

// Create events table
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    event_id       TEXT PRIMARY KEY,
    application_id TEXT NOT NULL,
    outcome        TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'pending',
    receipt_id     TEXT,
    attempts       INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

export default db;
