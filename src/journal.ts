// Journal — shared cognition layer (sentinal-ops/journal/).
// Append-only JSONL, monthly shards, one stream per author. This module
// mirrors tools/journal-append.mjs for copilot-authored entries, ingests
// all streams into copilot.db (idempotent via id PK), and serves reads.
// Contract: sentinal-ops/journal/SCHEMA.md

import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { db, ROOT, config } from './db.ts'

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
const insFts = db.prepare('INSERT INTO journal_fts(summary, entry_id) VALUES(?,?)')
const insEmb = db.prepare('INSERT OR REPLACE INTO journal_embeddings(entry_id, vec, model, src, embedded_at) VALUES(?,?,?,?,?)')
const MODEL = String(config.models?.embed || 'nomic-embed-text')

// The text both indexes see: kind/author tags + refs, so queries like
// "d5eaf58" or "approved T1" hit keyword AND semantic channels.
function entryText(e: { author: string; kind: string; summary: string; refs?: string[] }): string {
  const refs = (e.refs || []).join(' ')
  return `[${e.author}/${e.kind}] ${e.summary}${refs ? ` refs: ${refs}` : ''}`
}

// Embed journal entries whose stored vector doesn't match the current
// entryText (missing OR format drift via src). Batched, best-effort —
// recall degrades to keyword-only when the embedding model is down.
async function embedPendingJournal(limit = 64): Promise<number> {
  const rows = db.prepare(`SELECT j.id, j.ts, j.author, j.kind, j.summary, j.refs_json, e.src
    FROM journal_entries j LEFT JOIN journal_embeddings e ON e.entry_id = j.id
    ORDER BY j.ts LIMIT 500`).all() as any[]
  const pending = rows.filter((r) => {
    const text = entryText({ ...r, refs: r.refs_json ? JSON.parse(r.refs_json) : [] })
    return r.src !== text
  }).slice(0, limit)
  if (!pending.length) return 0
  try {
    const { embedBatch } = await import('./embedder.ts')
    const texts = pending.map((r) => entryText({ ...r, refs: r.refs_json ? JSON.parse(r.refs_json) : [] }).slice(0, 600))
    const embs = await embedBatch(texts)
    if (embs.length !== pending.length) return 0
    const now = Date.now()
    for (let i = 0; i < pending.length; i++) {
      const r = pending[i]
      insEmb.run(r.id, Buffer.from(new Float32Array(embs[i]).buffer), MODEL,
        entryText({ ...r, refs: r.refs_json ? JSON.parse(r.refs_json) : [] }), now)
    }
    return pending.length
  } catch { return 0 }
}

// Ingest every journal/*.jsonl into copilot.db + FTS + embeddings.
// Files are tiny (KBs/yr-scale) so full re-read each run is cheap and
// self-heals a rebuilt DB; id PK makes re-runs idempotent.
export async function ingestJournal(dir: string = JOURNAL_DIR): Promise<{ files: number; ingested: number; embedded: number }> {
  let files = 0, ingested = 0
  let names: string[] = []
  try { names = readdirSync(dir).filter((n) => /^\d{4}-\d{2}\..*\.jsonl$/.test(n)) } catch { return { files: 0, ingested: 0, embedded: 0 } }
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
        if (r.changes) ingested++
      } catch { /* skip malformed line */ }
    }
  }
  // FTS is derived data — rebuild wholesale so entryText format changes
  // propagate without migration bookkeeping. Entries are few; cheap.
  db.exec('DELETE FROM journal_fts')
  const all = db.prepare('SELECT id,author,kind,summary,refs_json FROM journal_entries').all() as any[]
  for (const r of all) {
    insFts.run(entryText({ ...r, refs: r.refs_json ? JSON.parse(r.refs_json) : [] }), r.id)
  }
  const embedded = await embedPendingJournal()
  return { files, ingested, embedded }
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

// --- recall: RRF fusion of vector similarity + FTS5 keyword rank ---
// journal_context only covers the recent tail; this reaches the whole
// record. Two ranked lists (cosine over journal_embeddings, bm25 over
// journal_fts) fused by Reciprocal Rank Fusion — a match strong in either
// channel surfaces, neither channel can veto the other.

function ftsQuery(q: string): string {
  const words = q.toLowerCase().match(/[a-z0-9]+/g) || []
  return words.slice(0, 8).join(' OR ')
}

function vecToRanked(qvec: Float32Array, limit: number): Map<string, number> {
  const rows = db.prepare('SELECT entry_id, vec FROM journal_embeddings').all() as { entry_id: string; vec: Buffer }[]
  let qn = 0
  for (let j = 0; j < qvec.length; j++) qn += qvec[j] * qvec[j]
  qn = Math.sqrt(qn) || 1
  const scored = rows.map((r) => {
    const dim = r.vec.length / 4
    const ab = r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)
    const v = new Float32Array(ab)
    let dot = 0, n = 0
    for (let j = 0; j < dim; j++) { dot += v[j] * qvec[j]; n += v[j] * v[j] }
    return { id: r.entry_id, score: dot / ((Math.sqrt(n) || 1) * qn) }
  }).sort((a, b) => b.score - a.score).slice(0, limit)
  return new Map(scored.map((s, i) => [s.id, i + 1])) // id -> rank (1-based)
}

function ftsToRanked(q: string, limit: number): Map<string, number> {
  const fq = ftsQuery(q)
  if (!fq) return new Map()
  try {
    const rows = db.prepare(`SELECT entry_id, bm25(journal_fts) AS s FROM journal_fts
      WHERE journal_fts MATCH ? ORDER BY s LIMIT ?`).all(fq, limit) as any[]
    return new Map(rows.map((r, i) => [r.entry_id, i + 1]))
  } catch { return new Map() } // FTS syntax edge — degrade to vector-only
}

const RRF_K = 60

export async function recallJournal(q: string, limit = 8): Promise<any> {
  const query = String(q || '').trim()
  if (!query) throw new Error('q required')
  const k = Math.min(Math.max(limit, 1), 50)

  let vecRank = new Map<string, number>()
  let vectorOk = false
  try {
    const { embedQuery } = await import('./embedder.ts')
    vecRank = vecToRanked(await embedQuery(query), k * 2)
    vectorOk = true
  } catch { /* embedder down — keyword-only recall */ }
  const kwRank = ftsToRanked(query, k * 2)

  const scores = new Map<string, number>()
  for (const [id, rank] of vecRank) scores.set(id, (scores.get(id) || 0) + 1 / (RRF_K + rank))
  for (const [id, rank] of kwRank) scores.set(id, (scores.get(id) || 0) + 1 / (RRF_K + rank))

  // supersede filter: an entry pointed at by a newer entry's `supersedes`
  // is corrected history — it must not tie with or outrank its replacement
  const superseded = new Set(
    (db.prepare('SELECT supersedes FROM journal_entries WHERE supersedes IS NOT NULL').all() as any[])
      .map((r) => r.supersedes))

  // light recency decay: floor 0.4 so old entries still surface, but a
  // months-old ruling doesn't outrank this week's on a near-tie
  const now = Date.now()
  const getTs = db.prepare('SELECT ts FROM journal_entries WHERE id=?')
  const decay = (id: string) => {
    const ts = (getTs.get(id) as any)?.ts
    const ageDays = ts ? (now - new Date(ts).getTime()) / 86400000 : 0
    return 0.4 + 0.6 * Math.exp(-ageDays / 180)
  }

  const finalScores = new Map<string, number>()
  const ids = [...scores.entries()]
    .filter(([id]) => !superseded.has(id))
    .map(([id, s]) => {
      const f = s * decay(id)
      finalScores.set(id, f)
      return [id, f] as const
    })
    .sort((a, b) => b[1] - a[1]).slice(0, k).map(([id]) => id)
  const get = db.prepare('SELECT id,ts,author,kind,summary,supersedes FROM journal_entries WHERE id=?')
  const results = ids.map((id) => {
    const r: any = get.get(id)
    if (!r) return null
    return { ...r, score: Number(finalScores.get(id)!.toFixed(5)),
      vec_rank: vecRank.get(id) ?? null, kw_rank: kwRank.get(id) ?? null }
  }).filter(Boolean)

  const total = (db.prepare('SELECT COUNT(*) c FROM journal_entries').get() as any).c
  return {
    q, model: MODEL, vector: vectorOk,
    coverage: { entries: total, embedded: (db.prepare('SELECT COUNT(*) c FROM journal_embeddings').get() as any).c },
    coverage_note: vectorOk ? null : 'embedding model unavailable — keyword-only recall; a missing match is not proof of absence',
    results,
  }
}
