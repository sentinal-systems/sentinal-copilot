// Journal — shared cognition layer (sentinal-ops/journal/).
// Append-only JSONL, monthly shards, one stream per author. This module
// mirrors tools/journal-append.mjs for copilot-authored entries, ingests
// all streams into copilot.db (idempotent via id PK), and serves reads.
// Contract: sentinal-ops/journal/SCHEMA.md

import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { db, ROOT } from './db.ts'

export const JOURNAL_DIR = resolve(ROOT, '..', 'sentinal-ops', 'journal')

export type JournalKind = 'handoff' | 'decision' | 'note' | 'event'
export type JournalAuthor = 'harry' | 'devin' | 'copilot'

export interface JournalEntry {
  id: string
  ts: string
  author: JournalAuthor
  kind: JournalKind
  summary: string
  refs?: string[]
  supersedes?: string | null
}

function entryId(author: string): string {
  const compact = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `${compact}-${author}-${randomBytes(2).toString('hex')}`
}

// Append one line to journal/YYYY-MM.<author>.jsonl. Per-author files +
// single-line writes + EBUSY retry = no lock contention on Windows.
export function journalAppend(
  author: JournalAuthor,
  kind: JournalKind,
  summary: string,
  opts: { refs?: string[]; supersedes?: string | null } = {},
): JournalEntry {
  const entry: JournalEntry = {
    id: entryId(author),
    ts: new Date().toISOString(),
    author, kind, summary,
    refs: opts.refs || [],
    supersedes: opts.supersedes ?? null,
  }
  mkdirSync(JOURNAL_DIR, { recursive: true })
  const month = entry.ts.slice(0, 7)
  const file = resolve(JOURNAL_DIR, `${month}.${author}.jsonl`)
  const line = JSON.stringify(entry) + '\n'
  for (let attempt = 0; ; attempt++) {
    try { appendFileSync(file, line, 'utf8'); return entry }
    catch (e: any) {
      if ((e.code === 'EBUSY' || e.code === 'EPERM') && attempt < 5) {
        const until = Date.now() + 100 * (attempt + 1)
        while (Date.now() < until) { /* spin briefly — sync API */ }
        continue
      }
      throw e
    }
  }
}

const insEntry = db.prepare(`INSERT OR IGNORE INTO journal_entries(id,ts,author,kind,summary,refs_json,supersedes,file)
  VALUES(?,?,?,?,?,?,?,?)`)

// Ingest every journal/*.jsonl into copilot.db. Files are tiny (KBs/yr-scale)
// so full re-read each run is cheap and self-heals a rebuilt DB; id PK
// makes re-runs idempotent.
export function ingestJournal(dir: string = JOURNAL_DIR): { files: number; ingested: number } {
  let files = 0, ingested = 0
  let names: string[] = []
  try { names = readdirSync(dir).filter((n) => /^\d{4}-\d{2}\..*\.jsonl$/.test(n)) } catch { return { files: 0, ingested: 0 } }
  for (const name of names) {
    files++
    let text: string
    try { text = readFileSync(resolve(dir, name), 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const e = JSON.parse(t) as JournalEntry
        if (!e.id || !e.ts || !e.author || !e.kind || !e.summary) continue
        const r = insEntry.run(e.id, e.ts, e.author, e.kind, e.summary,
          JSON.stringify(e.refs || []), e.supersedes ?? null, name)
        ingested += r.changes
      } catch { /* skip malformed line */ }
    }
  }
  return { files, ingested }
}

export function journalRecent(limit = 20): any[] {
  return db.prepare(`SELECT id,ts,author,kind,summary,refs_json,supersedes FROM journal_entries
    ORDER BY ts DESC, id DESC LIMIT ?`).all(limit)
    .map((r: any) => ({ ...r, refs: r.refs_json ? JSON.parse(r.refs_json) : [], refs_json: undefined }))
}

// Tail for dispatch context — recent shared-cognition lines so answers can
// reason over what Harry/Devin decided, not just registry state.
export function journalContext(limit = 12): string {
  const rows = journalRecent(limit)
  if (!rows.length) return ''
  return '[shared work journal — recent entries, newest first]\n' + rows.map((r: any) =>
    `- ${r.ts.slice(0, 16)} ${r.author}/${r.kind}: ${String(r.summary).slice(0, 160)}`).join('\n')
}
