// Semantic layer — embeds file snippets with the configured embedding model
// (nomic-embed-text) into estate_embeddings, then answers queries by cosine
// similarity over an in-memory vector cache. Runs as a low-priority background
// worker so FTS search and dispatch are never blocked.

import { db, config } from './db.ts'

const BASE: string = process.env.OLLAMA_HOST || config.ollama_host || 'http://localhost:11434'
const MODEL: string = config.models.embed || 'nomic-embed-text'
const BATCH = 32
const MAX_CHARS = 4000
const MIN_SNIPPET = 40

let _running = false
let _embedded = 0
let _errors = 0
let _lastError: string | null = null
let _startedAt = 0

export async function embedBatch(texts: string[]): Promise<number[][]> {
  const res = await fetch(`${BASE}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: texts.map((t) => t.slice(0, MAX_CHARS)), keep_alive: config.keep_alive || '30m' }),
    signal: AbortSignal.timeout(180000),
  })
  if (!res.ok) throw new Error(`embed http ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const j: any = await res.json()
  return j.embeddings || []
}

// q8 scalar quantization: vec = dim int8, scale = max-abs float32.
// ~4x smaller than float32 blobs; cosine top-k loss is negligible.
function quantize(v: Float32Array): { bytes: Buffer; scale: number } {
  let max = 0
  for (let j = 0; j < v.length; j++) { const a = Math.abs(v[j]); if (a > max) max = a }
  const scale = max || 1
  const q = Buffer.allocUnsafe(v.length)
  for (let j = 0; j < v.length; j++) q[j] = Math.max(-127, Math.min(127, Math.round((v[j] / scale) * 127)))
  return { bytes: q, scale }
}

const insEmb = db.prepare('INSERT OR REPLACE INTO estate_embeddings(path, vec, model, embedded_at, scale) VALUES(?,?,?,?,?)')
const candQ = db.prepare(`
  SELECT f.path, f.snippet_text FROM estate_files f
  WHERE f.snippet_text IS NOT NULL AND length(f.snippet_text) >= ?
    AND NOT EXISTS (SELECT 1 FROM estate_embeddings e WHERE e.path = f.path)
  ORDER BY (f.entity_id IS NOT NULL) DESC, f.mtime_ms DESC
  LIMIT ?`)

export async function embedTick(): Promise<number> {
  const rows = candQ.all(MIN_SNIPPET, BATCH) as { path: string; snippet_text: string }[]
  if (!rows.length) return 0
  const embs = await embedBatch(rows.map((r) => r.snippet_text))
  if (embs.length !== rows.length) throw new Error(`embed count mismatch ${embs.length}/${rows.length}`)
  const now = Date.now()
  db.exec('BEGIN')
  try {
    for (let i = 0; i < rows.length; i++) {
      const v = new Float32Array(embs[i])
      const q = quantize(v)
      insEmb.run(rows[i].path, q.bytes, MODEL, now, q.scale)
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  _embedded += rows.length
  // keep the in-memory cache in sync if it's already built.
  // Non-fatal: a cache miss just triggers a rebuild on next query.
  if (_cache) {
    try {
      const needRows = _cache.paths.length + rows.length
      if (needRows * _cache.dim > _cache.vecs.length) {
        const nv = new Float32Array(needRows * _cache.dim)
        nv.set(_cache.vecs.subarray(0, _cache.paths.length * _cache.dim))
        _cache.vecs = nv
      }
      for (let i = 0; i < rows.length; i++) {
        const v = new Float32Array(embs[i])
        _cache.vecs.set(v, (_cache.paths.length + i) * _cache.dim)
        _cache.norms.push(Math.hypot(...v) || 1)
        _cache.paths.push(rows[i].path)
      }
    } catch {
      _cache = null // rebuild from disk on next semanticSearch
    }
  }
  return rows.length
}

let _pendCache: { at: number; n: number } | null = null
function pendingEmbeds(): number {
  // ~300ms sync count — cache aggressively; bar granularity doesn't need more
  if (_pendCache && Date.now() - _pendCache.at < 300_000) return _pendCache.n
  const n = (db.prepare(`SELECT COUNT(*) c FROM estate_files f
    WHERE f.snippet_text IS NOT NULL AND length(f.snippet_text) >= ?
      AND NOT EXISTS (SELECT 1 FROM estate_embeddings e WHERE e.path = f.path)`)
    .get(MIN_SNIPPET) as any).c
  _pendCache = { at: Date.now(), n }
  return n
}

export function embedderStatus() {
  const total = (db.prepare('SELECT COUNT(*) c FROM estate_embeddings').get() as any).c
  return {
    running: _running, model: MODEL, embedded_this_run: _embedded,
    errors: _errors, last_error: _lastError, started_at: _startedAt || null,
    total_embedded: total, pending: pendingEmbeds(),
    rate_per_sec: _startedAt ? Math.round(_embedded / ((Date.now() - _startedAt) / 1000)) : 0,
  }
}

// --- one-time q8 migration: rewrite legacy float32 blobs as int8+scale ---
// Runs at module load so it proceeds even if the embedding model is absent.
// semanticSearch/embedTick await _ready so the vector cache never sees a
// half-migrated table.
const _ready: Promise<void> = (async () => {
  try {
    const pending = (db.prepare('SELECT COUNT(*) c FROM estate_embeddings WHERE scale IS NULL').get() as any).c
    if (!pending) return
    const sel = db.prepare('SELECT path, vec FROM estate_embeddings WHERE scale IS NULL LIMIT 4000')
    const upd = db.prepare('UPDATE estate_embeddings SET vec=?, scale=? WHERE path=?')
    let done = 0
    for (;;) {
      const rows = sel.all() as { path: string; vec: Buffer }[]
      if (!rows.length) break
      db.exec('BEGIN')
      try {
        for (const r of rows) {
          const dim = r.vec.length / 4
          const ab = r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)
          const q = quantize(new Float32Array(ab))
          upd.run(q.bytes, q.scale, r.path)
        }
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
      done += rows.length
      if (done % 20000 < 4000) console.log(`q8 migration: ${done}/${pending} vectors`)
      await new Promise((r) => setImmediate(r))
    }
    console.log(`q8 migration complete: ${done} vectors`)
  } catch (e) {
    console.error('q8 migration failed:', e)
  }
})()

// --- background loop ---
export async function startEmbedder() {
  if (_running) return
  _running = true
  _startedAt = Date.now()
  const loop = async () => {
    await _ready
    while (_running) {
      try {
        const n = await embedTick()
        if (n === 0) {
          // queue drained — prune embeddings for deleted files, then idle
          db.prepare('DELETE FROM estate_embeddings WHERE path NOT IN (SELECT path FROM estate_files)').run()
          await new Promise((r) => setTimeout(r, 60_000))
        } else {
          await new Promise((r) => setTimeout(r, 25)) // breathe between batches
        }
      } catch (e) {
        _errors++
        _lastError = String(e).slice(0, 300)
        await new Promise((r) => setTimeout(r, 15_000))
      }
    }
  }
  void loop()
}

// --- query side ---
interface VecCache { paths: string[]; vecs: Float32Array; norms: number[]; dim: number }
let _cache: VecCache | null = null

export async function embedQuery(q: string): Promise<Float32Array> {
  const embs = await embedBatch([q])
  if (!embs.length) throw new Error('embed returned no vector')
  return new Float32Array(embs[0])
}

function decodeVec(r: { vec: Buffer; scale: number | null }): Float32Array {
  // scale NULL = legacy float32 blob (dim*4 bytes); otherwise int8 + scale
  if (r.scale == null) {
    const dim = r.vec.length / 4
    return new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength))
  }
  const v = new Float32Array(r.vec.length)
  const k = r.scale / 127
  for (let j = 0; j < v.length; j++) {
    const b = r.vec[j]
    v[j] = (b > 127 ? b - 256 : b) * k // Buffer bytes are unsigned; stored values are signed int8
  }
  return v
}

function buildCache(): VecCache {
  const rows = db.prepare('SELECT path, vec, scale FROM estate_embeddings ORDER BY rowid').all() as { path: string; vec: Buffer; scale: number | null }[]
  // semantic dim is uniform per model; byte encoding may differ mid-migration
  let dim = 0, valid = 0
  for (const r of rows) {
    const d = r.scale == null ? r.vec.length / 4 : r.vec.length
    if (!dim) dim = d
    if (d === dim) valid++
  }
  const vecs = new Float32Array(valid * dim)
  const norms: number[] = []
  const paths: string[] = []
  let idx = 0
  for (const r of rows) {
    const d = r.scale == null ? r.vec.length / 4 : r.vec.length
    if (d !== dim) continue
    const v = decodeVec(r)
    vecs.set(v, idx * dim)
    let n = 0
    for (let j = 0; j < dim; j++) n += v[j] * v[j]
    norms.push(Math.sqrt(n) || 1)
    paths.push(r.path)
    idx++
  }
  return { paths, vecs, norms, dim }
}

export async function semanticSearch(q: string, limit = 20) {
  const query = await embedQuery(q)
  let qn = 0
  for (let j = 0; j < query.length; j++) qn += query[j] * query[j]
  qn = Math.sqrt(qn) || 1

  if (!_cache) { await _ready; _cache = buildCache() }
  const { paths, vecs, norms, dim } = _cache
  const k = Math.min(Math.max(limit, 1), 50)
  // top-k via bounded array
  const topScore = new Float64Array(k).fill(-Infinity)
  const topIdx = new Int32Array(k).fill(-1)
  for (let i = 0; i < paths.length; i++) {
    const off = i * dim
    let dot = 0
    for (let j = 0; j < dim; j++) dot += vecs[off + j] * query[j]
    const score = dot / (norms[i] * qn)
    if (score > topScore[k - 1]) {
      let p = k - 1
      while (p > 0 && topScore[p - 1] < score) { topScore[p] = topScore[p - 1]; topIdx[p] = topIdx[p - 1]; p-- }
      topScore[p] = score; topIdx[p] = i
    }
  }
  const meta = db.prepare(`SELECT path, size_bytes AS size, mtime_ms AS mtime, entity_id, root_alias FROM estate_files WHERE path = ?`)
  const results = []
  for (let i = 0; i < k; i++) {
    if (topIdx[i] < 0) break
    const m: any = meta.get(paths[topIdx[i]])
    if (m) results.push({ ...m, score: Number(topScore[i].toFixed(4)) })
  }
  const totalFiles = (db.prepare('SELECT COUNT(*) c FROM estate_files').get() as any).c
  const pct = totalFiles ? paths.length / totalFiles : 1
  return {
    q,
    model: MODEL,
    coverage: { embedded: paths.length, total_files: totalFiles },
    coverage_note: pct < 0.9
      ? `semantic index ${Math.round(pct * 100)}% complete — ${totalFiles - paths.length} files not yet embedded; a missing match is not proof of absence`
      : null,
    results,
  }
}
