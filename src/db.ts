// SQLite layer — node:sqlite, WAL mode. Zero external daemons.
// Tables per brief: audit_log, pending_approvals, estate_files(+FTS5), plus
// conversations/messages for /chat sessions.

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
mkdirSync(resolve(root, 'data'), { recursive: true })

export const config = JSON.parse(readFileSync(resolve(root, 'config.json'), 'utf8'))
export const estateRoots = JSON.parse(readFileSync(resolve(root, 'config', 'estate.roots.json'), 'utf8'))

const db = new DatabaseSync(resolve(root, 'data', 'copilot.db'))
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA busy_timeout = 10000')
db.exec('PRAGMA foreign_keys = ON')

db.exec(`
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT DEFAULT (datetime('now')),
  request_id TEXT,
  session TEXT,
  prompt TEXT,
  model TEXT,
  raw_llm_json TEXT,
  tool_name TEXT,
  safety_tier TEXT,
  status TEXT,
  result_json TEXT,
  latency_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);

CREATE TABLE IF NOT EXISTS pending_approvals(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  resolved_at TEXT,
  decision TEXT,
  result_json TEXT
);

CREATE TABLE IF NOT EXISTS estate_files(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  root_alias TEXT NOT NULL,
  filename TEXT NOT NULL,
  ext TEXT,
  size_bytes INTEGER,
  mtime_ms INTEGER,
  sha256 TEXT,
  snippet_text TEXT
);
CREATE INDEX IF NOT EXISTS idx_estate_path ON estate_files(path);
CREATE INDEX IF NOT EXISTS idx_estate_alias ON estate_files(root_alias);

CREATE VIRTUAL TABLE IF NOT EXISTS estate_files_fts USING fts5(
  filename, path, snippet,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS index_meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS conversations(
  id TEXT PRIMARY KEY,
  created TEXT DEFAULT (datetime('now')),
  title TEXT
);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  ts TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session);
`)

export { db }
