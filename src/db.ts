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

// canonical roots are owned by sentinal-ops (config/roots.json, machine-readable
// form of STORAGE-STANDARD.md §1). ingest-don't-couple: merge project_roots into
// the local config, deduped by normalized path. local config stays the fallback
// if ops is unavailable.
try {
  const opsRootsRaw = readFileSync(resolve(root, '..', 'sentinal-ops', 'config', 'roots.json'), 'utf8')
  const opsRoots = JSON.parse(opsRootsRaw.charCodeAt(0) === 0xFEFF ? opsRootsRaw.slice(1) : opsRootsRaw)
  const norm = (p: string) => resolve(p).toLowerCase()
  const have = new Set((estateRoots.roots || []).map((r: any) => norm(r.path)))
  for (const pr of opsRoots.project_roots || []) {
    if (!have.has(norm(pr.path))) {
      estateRoots.roots.push({ alias: 'estate://ops-' + pr.path.slice(0, 1).toLowerCase(), path: pr.path })
    }
  }
} catch { /* ops registry optional — local config only */ }

// COPILOT_DB lets tests/secondary nodes run against an isolated state file —
// the degrade harness spawns throwaway servers without touching real truth.
const db = new DatabaseSync(process.env.COPILOT_DB || resolve(root, 'data', 'copilot.db'))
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
  snippet_text TEXT,
  entity_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_estate_path ON estate_files(path);
CREATE INDEX IF NOT EXISTS idx_estate_alias ON estate_files(root_alias);

CREATE VIRTUAL TABLE IF NOT EXISTS estate_files_fts USING fts5(
  filename, path, snippet,
  tokenize = 'unicode61'
);
`)

// v2: entity_id links each file to its sentinal-ops registry entity
const cols = (db.prepare('PRAGMA table_info(estate_files)').all() as any[]).map((c) => c.name)
if (!cols.includes('entity_id')) {
  db.exec('ALTER TABLE estate_files ADD COLUMN entity_id TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_estate_entity ON estate_files(entity_id)')
}

db.exec(`
CREATE TABLE IF NOT EXISTS estate_embeddings(
  path TEXT PRIMARY KEY,
  vec BLOB NOT NULL,
  model TEXT NOT NULL,
  embedded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_embedded_at ON estate_embeddings(embedded_at);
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
CREATE TABLE IF NOT EXISTS journal_entries(
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  author TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  refs_json TEXT,
  supersedes TEXT,
  file TEXT,
  ingested_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_journal_ts ON journal_entries(ts);
CREATE TABLE IF NOT EXISTS journal_embeddings(
  entry_id TEXT PRIMARY KEY,
  vec BLOB NOT NULL,
  model TEXT NOT NULL,
  src TEXT,
  embedded_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS journal_fts USING fts5(
  summary, entry_id UNINDEXED, tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS message_embeddings(
  msg_id INTEGER PRIMARY KEY,
  vec BLOB NOT NULL,
  model TEXT NOT NULL,
  src TEXT,
  embedded_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content, msg_id UNINDEXED, tokenize = 'unicode61'
);
`)

// v3: q8 scalar quantization — vec holds dim int8 values, scale holds the
// per-vector max-abs float32. NULL scale = legacy float32 blob (dim*4 bytes).
const embCols = (db.prepare('PRAGMA table_info(estate_embeddings)').all() as any[]).map((c) => c.name)
if (!embCols.includes('scale')) {
  db.exec('ALTER TABLE estate_embeddings ADD COLUMN scale REAL')
}
// journal_embeddings.src tracks the exact text a vec was built from —
// format changes (e.g. refs included) trigger re-embed, not stale recall
const jembCols = (db.prepare('PRAGMA table_info(journal_embeddings)').all() as any[]).map((c) => c.name)
if (!jembCols.includes('src')) {
  db.exec('ALTER TABLE journal_embeddings ADD COLUMN src TEXT')
}
const membCols = (db.prepare('PRAGMA table_info(message_embeddings)').all() as any[]).map((c) => c.name)
if (!membCols.includes('src')) {
  db.exec('ALTER TABLE message_embeddings ADD COLUMN src TEXT')
}

export { db }
export const ROOT = root
