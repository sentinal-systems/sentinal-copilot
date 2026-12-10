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
    author, kind,
    // collapse whitespace + literal \n escapes — summaries render in HTML
    // feeds and a stray escape shows up as garbage text
    summary: summary.replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim(),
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
  await syncMessageIndex().catch(() => 0)
  return { files, ingested, embedded }
}

// --- chat message index: same derived-data pattern as the journal ---
// messages_fts rebuilt wholesale; message_embeddings filled for rows
// whose src drifted. Recall reaches chat history, not just the journal.
const insMsgFts = db.prepare('INSERT INTO messages_fts(content, msg_id) VALUES(?,?)')
const insMsgEmb = db.prepare('INSERT OR REPLACE INTO message_embeddings(msg_id, vec, model, src, embedded_at) VALUES(?,?,?,?,?)')

function msgText(m: { role: string; content: string }): string {
  return `[${m.role}] ${m.content}`.slice(0, 600)
}

export async function syncMessageIndex(limit = 64): Promise<number> {
  db.exec('DELETE FROM messages_fts')
  const msgs = db.prepare('SELECT id,role,content FROM messages ORDER BY id').all() as any[]
  for (const m of msgs) insMsgFts.run(msgText(m), m.id)
  const rows = db.prepare(`SELECT m.id, m.role, m.content, e.src FROM messages m
    LEFT JOIN message_embeddings e ON e.msg_id = m.id ORDER BY m.id LIMIT 500`).all() as any[]
  const pending = rows.filter((r) => r.src !== msgText(r)).slice(0, limit)
  if (!pending.length) return 0
  try {
    const { embedBatch } = await import('./embedder.ts')
    const texts = pending.map((r) => msgText(r))
    const embs = await embedBatch(texts)
    if (embs.length !== pending.length) return 0
    const now = Date.now()
    for (let i = 0; i < pending.length; i++) {
      insMsgEmb.run(pending[i].id, Buffer.from(new Float32Array(embs[i]).buffer), MODEL, texts[i], now)
    }
    return pending.length
  } catch { return 0 }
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


// --- doctrine lessons: active rules inject into every dispatch context ---
// Lessons captured in sentinal-ops/doctrine/lessons.jsonl (append-only).
// Active/candidate states are estate law-in-force; agents see them BEFORE
// writing code, not after violating them. Pre-flight, not post-mortem.

export function doctrineContext(): string {
  const file = resolve(JOURNAL_DIR, '..', 'doctrine', 'lessons.jsonl')
  let lines: string[] = []
  try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { return '' }
  const active = lines.map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter((e: any) => e && (e.state === 'active' || e.state === 'candidate'))
  if (!active.length) return ''
  return '[estate doctrine lessons — laws in force, comply or violate knowingly]\n' +
    active.map((e: any) => '- [' + e.state + '] ' + e.rule + ' (shape: ' + e.shape +
      (e.promotes ? ', doctrine §' + e.promotes : '') + ')').join('\n')
}

// --- recall: RRF fusion across BOTH memory stores ---
// The shared journal (decisions/handoffs/events) AND chat messages
// (what was actually said). Chat hits are keyed 'msg:<id>' so the two
// id spaces never collide. Channels: one merged cosine ranking over both
// embedding tables + one bm25 ranking per FTS table, fused by RRF.

interface VecSource { table: string; idcol: string; prefix: string }
const VEC_SOURCES: VecSource[] = [
  { table: 'journal_embeddings', idcol: 'entry_id', prefix: '' },
  { table: 'message_embeddings', idcol: 'msg_id', prefix: 'msg:' },
]
const FTS_SOURCES: { fts: string; idcol: string; prefix: string }[] = [
  { fts: 'journal_fts', idcol: 'entry_id', prefix: '' },
  { fts: 'messages_fts', idcol: 'msg_id', prefix: 'msg:' },
]

function ftsQuery(q: string): string {
  const words = q.toLowerCase().match(/[a-z0-9]+/g) || []
  return words.slice(0, 8).join(' OR ')
}

function vecToRanked(qvec: Float32Array, limit: number): Map<string, number> {
  const scored: { id: string; score: number }[] = []
  let qn = 0
  for (let j = 0; j < qvec.length; j++) qn += qvec[j] * qvec[j]
  qn = Math.sqrt(qn) || 1
  for (const s of VEC_SOURCES) {
    const rows = db.prepare(`SELECT ${s.idcol} AS id, vec FROM ${s.table}`).all() as { id: string | number; vec: Buffer }[]
    for (const r of rows) {
      const ab = r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)
      const v = new Float32Array(ab)
      const dim = Math.min(v.length, qvec.length)
      let dot = 0, n = 0
      for (let j = 0; j < dim; j++) { dot += v[j] * qvec[j]; n += v[j] * v[j] }
      scored.push({ id: s.prefix + r.id, score: dot / ((Math.sqrt(n) || 1) * qn) })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  return new Map(scored.slice(0, limit).map((s, i) => [s.id, i + 1]))
}

function ftsRanked(fq: string, fts: string, idcol: string, prefix: string, limit: number): Map<string, number> {
  try {
    const rows = db.prepare(`SELECT ${idcol} AS id, bm25(${fts}) AS s FROM ${fts}
      WHERE ${fts} MATCH ? ORDER BY s LIMIT ?`).all(fq, limit) as any[]
    return new Map(rows.map((r, i) => [prefix + r.id, i + 1]))
  } catch { return new Map() } // FTS syntax edge — degrade gracefully
}

function ftsToRanked(q: string, limit: number): Map<string, number>[] {
  const fq = ftsQuery(q)
  if (!fq) return []
  return FTS_SOURCES.map((s) => ftsRanked(fq, s.fts, s.idcol, s.prefix, limit))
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
  const kwRanks = ftsToRanked(query, k * 2)

  const scores = new Map<string, number>()
  const addRank = (rank: Map<string, number>) => {
    for (const [id, r] of rank) scores.set(id, (scores.get(id) || 0) + 1 / (RRF_K + r))
  }
  addRank(vecRank)
  for (const r of kwRanks) addRank(r)

  // supersede filter: journal entries pointed at by a newer entry's
  // `supersedes` are corrected history — chat hits are never superseded
  const superseded = new Set(
    (db.prepare('SELECT supersedes FROM journal_entries WHERE supersedes IS NOT NULL').all() as any[])
      .map((r) => r.supersedes))

  // light recency decay: floor 0.4 so old entries still surface, but a
  // months-old ruling doesn't outrank this week's on a near-tie
  const now = Date.now()
  const getJournalTs = db.prepare('SELECT ts FROM journal_entries WHERE id=?')
  const getMsgTs = db.prepare("SELECT ts FROM messages WHERE id=?")
  const decay = (id: string) => {
    let t = 0
    if (id.startsWith('msg:')) {
      const row = getMsgTs.get(Number(id.slice(4))) as any
      // messages.ts is 'YYYY-MM-DD HH:MM:SS' UTC
      t = row?.ts ? new Date(String(row.ts).replace(' ', 'T') + 'Z').getTime() : 0
    } else {
      const row = getJournalTs.get(id) as any
      t = row?.ts ? new Date(row.ts).getTime() : 0
    }
    const ageDays = t ? (now - t) / 86400000 : 0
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

  const results = ids.map((id) => {
    if (id.startsWith('msg:')) {
      const r: any = db.prepare('SELECT id,session,role,content,ts FROM messages WHERE id=?').get(Number(id.slice(4)))
      if (!r) return null
      return { source: 'chat', id, session: r.session, role: r.role,
        summary: String(r.content).slice(0, 300), ts: r.ts,
        score: Number(finalScores.get(id)!.toFixed(5)),
        vec_rank: vecRank.get(id) ?? null }
    }
    const r: any = db.prepare('SELECT id,ts,author,kind,summary,supersedes FROM journal_entries WHERE id=?').get(id)
    if (!r) return null
    return { source: 'journal', ...r, score: Number(finalScores.get(id)!.toFixed(5)),
      vec_rank: vecRank.get(id) ?? null }
  }).filter(Boolean)

  return {
    q, model: MODEL, vector: vectorOk,
    coverage: {
      journal_entries: (db.prepare('SELECT COUNT(*) c FROM journal_entries').get() as any).c,
      journal_embedded: (db.prepare('SELECT COUNT(*) c FROM journal_embeddings').get() as any).c,
      messages: (db.prepare('SELECT COUNT(*) c FROM messages').get() as any).c,
      messages_embedded: (db.prepare('SELECT COUNT(*) c FROM message_embeddings').get() as any).c,
    },
    coverage_note: vectorOk ? null : 'embedding model unavailable — keyword-only recall; a missing match is not proof of absence',
    results,
  }
}
