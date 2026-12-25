// Estate indexer — walks configured roots, catalogs files into
// estate_files + estate_files_fts (FTS5). mtime+size incremental:
// unchanged files are skipped without re-reading content.

import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { opendir, stat, readdir, readFile } from 'node:fs/promises'
import { join, basename, extname, resolve, sep } from 'node:path'
import { db, config, estateRoots, ROOT } from './db.ts'

const IGNORE_DIRS = new Set((estateRoots.ignore_dirs || []).map((d: string) => d.toLowerCase()))
const IGNORE_EXT = new Set((estateRoots.ignore_ext || []).map((e: string) => e.toLowerCase()))
const TEXT_EXT = new Set((estateRoots.text_ext || []).map((e: string) => e.toLowerCase()))
const HASH_MAX = config.limits.index_max_file_bytes_for_hash
const SNIP_MAX = config.limits.index_max_file_bytes_for_snippet

db.exec(`CREATE TABLE IF NOT EXISTS index_meta(key TEXT PRIMARY KEY, value TEXT)`)

interface Root { alias: string; path: string }

async function* walk(dir: string): AsyncGenerator<string> {
  let entries
  try {
    entries = await opendir(dir)
  } catch {
    return
  }
  for await (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (!IGNORE_DIRS.has(e.name.toLowerCase())) yield* walk(p)
    } else if (e.isFile()) {
      yield p
    }
  }
}

function isTextFile(ext: string): boolean {
  return TEXT_EXT.has(ext.toLowerCase())
}

async function sha256File(path: string): Promise<string | null> {
  return new Promise((res) => {
    const h = createHash('sha256')
    const s = createReadStream(path)
    s.on('data', (c) => h.update(c))
    s.on('end', () => res(h.digest('hex')))
    s.on('error', () => res(null))
  })
}

const SNIPPET_DISPLAY = 500
const SNIPPET_FTS = 8192
const SNIPPET_VERSION = 2

async function snippetFor(path: string, ext: string): Promise<string | null> {
  if (!isTextFile(ext)) return null
  try {
    const { readFile } = await import('node:fs/promises')
    const buf = await readFile(path)
    if (buf.length > SNIP_MAX) return null
    // skip files with NUL bytes (binary masquerading as text)
    if (buf.subarray(0, 8192).includes(0)) return null
    return buf.toString('utf8').slice(0, SNIPPET_FTS)
  } catch {
    return null
  }
}

const upsertFile = db.prepare(`INSERT INTO estate_files(path,root_alias,filename,ext,size_bytes,mtime_ms,sha256,snippet_text)
  VALUES(?,?,?,?,?,?,?,?)
  ON CONFLICT(path) DO UPDATE SET root_alias=excluded.root_alias, filename=excluded.filename, ext=excluded.ext,
    size_bytes=excluded.size_bytes, mtime_ms=excluded.mtime_ms, sha256=excluded.sha256, snippet_text=excluded.snippet_text`)
const getFile = db.prepare('SELECT mtime_ms, size_bytes, sha256, snippet_text FROM estate_files WHERE path=?')
const delFile = db.prepare('DELETE FROM estate_files WHERE path=?')
const ftsInsert = db.prepare('INSERT INTO estate_files_fts(rowid, filename, path, snippet) VALUES((SELECT id FROM estate_files WHERE path=?), ?, ?, ?)')
const ftsDelete = db.prepare('DELETE FROM estate_files_fts WHERE rowid=(SELECT id FROM estate_files WHERE path=?)')

export interface IndexStats {
  roots: number
  scanned: number
  added: number
  updated: number
  unchanged: number
  skipped_ext: number
  removed: number
  duration_ms: number
  last_run: string
}

export interface IndexProgress {
  phase: 'counting' | 'scanning' | 'done' | 'error'
  root_alias?: string
  root_index?: number
  roots_total?: number
  scanned: number
  total_estimate: number
  added: number
  updated: number
  unchanged: number
  skipped_ext: number
  files_per_sec: number
  eta_s?: number
  started_at: string
  updated_at: string
}

function writeProgress(p: Partial<IndexProgress>) {
  const row = db.prepare('SELECT value FROM index_meta WHERE key=?').get('index_progress') as any
  const prev = row ? JSON.parse(row.value) : {}
  const merged = { ...prev, ...p, updated_at: new Date().toISOString() }
  db.prepare('INSERT INTO index_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('index_progress', JSON.stringify(merged))
}

export function getProgress(): IndexProgress | null {
  const r = db.prepare('SELECT value FROM index_meta WHERE key=?').get('index_progress') as any
  return r ? JSON.parse(r.value) : null
}

// Fast count-only pass for progress estimation — same walk as the scan
// (counts every file incl. ext-skipped, matching stats.scanned),
// no stat/hash/snippet reads.
async function countRoot(rootPath: string): Promise<number> {
  let n = 0
  for await (const _ of walk(rootPath)) n++
  return n
}

export async function reindex(onProgress?: (msg: string) => void): Promise<IndexStats> {
  const t0 = Date.now()
  const stats: IndexStats = { roots: 0, scanned: 0, added: 0, updated: 0, unchanged: 0, skipped_ext: 0, removed: 0, duration_ms: 0, last_run: '' }
  const seen = new Set<string>()
  const roots = estateRoots.roots as Root[]
  const sv = db.prepare('SELECT value FROM index_meta WHERE key=?').get('snippet_version') as any
  const snippetVersion = sv ? Number(sv.value) : 1

  // Augment with entity local_paths the configured roots don't cover —
  // ops/atlas define the estate; the index should match their locations.
  // Entity dirs nested inside an accepted dir are skipped (parent walk
  // covers them; entity_id backfill still tags them correctly).
  const entityDirs: Root[] = []
  try {
    const ents = await loadEntityPaths()
    const accepted = roots.map((r) => resolve(r.path).toLowerCase())
    const cands: { id: string; dir: string }[] = []
    const seenDir = new Set<string>()
    for (const e of ents) {
      const dir = resolve(e.path)
      const key = dir.toLowerCase()
      if (seenDir.has(key)) continue
      seenDir.add(key)
      try { if (!(await stat(dir)).isDirectory()) continue } catch { continue }
      cands.push({ id: e.id, dir })
    }
    cands.sort((a, b) => a.dir.length - b.dir.length)
    for (const c of cands) {
      const lc = c.dir.toLowerCase()
      if (accepted.some((a) => lc === a || lc.startsWith(a + sep))) continue
      entityDirs.push({ alias: `entity://${c.id}`, path: c.dir })
      accepted.push(lc)
    }
  } catch { /* entity paths unavailable — configured roots only */ }
  const allRoots = [...roots, ...entityDirs]
  if (entityDirs.length) onProgress?.(`${entityDirs.length} entity roots outside configured roots`)

  // Phase 1: total estimate. Reuse the last count if fresh (<24h) —
  // estate size drifts slowly and the count pass costs ~1min on 400k files.
  writeProgress({ phase: 'counting', scanned: 0, total_estimate: 0, added: 0, updated: 0, unchanged: 0, skipped_ext: 0, started_at: new Date().toISOString() })
  const cached = db.prepare('SELECT value FROM index_meta WHERE key=?').get('last_total_estimate') as any
  let estTotal = 0
  const rootsSig = allRoots.map((r) => r.path).sort().join('|') +
    '|' + JSON.stringify({ d: estateRoots.ignore_dirs, e: estateRoots.ignore_ext })
  const cachedEst = cached ? JSON.parse(cached.value) : null
  const estFresh = cachedEst && cachedEst.sig === rootsSig && Date.now() - new Date(cachedEst.at).getTime() < 24 * 3600 * 1000
  if (estFresh) {
    estTotal = cachedEst.value
    onProgress?.(`using cached total estimate ${estTotal} (from ${cachedEst.at})`)
  } else {
    onProgress?.('estimating totals (count-only pass)')
    for (const root of allRoots) {
      estTotal += await countRoot(resolve(root.path))
    }
    db.prepare('INSERT INTO index_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run('last_total_estimate', JSON.stringify({ value: estTotal, at: new Date().toISOString(), sig: rootsSig }))
  }

  // Phase 2: real scan
  let lastWrite = 0
  for (let ri = 0; ri < allRoots.length; ri++) {
    const root = allRoots[ri]
    stats.roots++
    const rootPath = resolve(root.path)
    onProgress?.(`scanning ${root.alias} (${rootPath})`)
    for await (const p of walk(rootPath)) {
      stats.scanned++
      const ext = extname(p).toLowerCase()
      if (IGNORE_EXT.has(ext)) { stats.skipped_ext++; continue }
      seen.add(p)

      let st
      try { st = await stat(p) } catch { continue }
      const prev = getFile.get(p) as any
      const needsResnippet = snippetVersion < SNIPPET_VERSION && prev && isTextFile(ext)
      if (prev && prev.mtime_ms === st.mtimeMs && prev.size_bytes === st.size && !needsResnippet) {
        stats.unchanged++
      } else if (needsResnippet) {
        // unchanged file, stale snippet depth — refresh FTS content only,
        // no re-hash, no stat churn
        const snippet = await snippetFor(p, ext)
        db.prepare('UPDATE estate_files SET snippet_text=? WHERE path=?').run(snippet ? snippet.slice(0, SNIPPET_DISPLAY) : null, p)
        ftsDelete.run(p)
        ftsInsert.run(p, basename(p), `${root.alias}/${p}`, snippet || '')
        stats.unchanged++
      } else {
        const filename = basename(p)
        const size = st.size
        const doHash = size <= HASH_MAX
        const sha256 = doHash ? await sha256File(p) : null
        const snippet = await snippetFor(p, ext)

        ftsDelete.run(p)
        upsertFile.run(p, root.alias, filename, ext || null, size, st.mtimeMs, sha256, snippet ? snippet.slice(0, SNIPPET_DISPLAY) : null)
        ftsInsert.run(p, filename, `${root.alias}/${p}`, snippet || '')
        if (prev) stats.updated++; else stats.added++
      }

      const now = Date.now()
      if (now - lastWrite > 2000) {
        lastWrite = now
        const elapsed = (now - t0) / 1000
        const rate = stats.scanned / Math.max(elapsed, 1)
        writeProgress({
          phase: 'scanning',
          root_alias: root.alias,
          root_index: ri + 1,
          roots_total: allRoots.length,
          scanned: stats.scanned,
          total_estimate: estTotal,
          added: stats.added,
          updated: stats.updated,
          unchanged: stats.unchanged,
          skipped_ext: stats.skipped_ext,
          files_per_sec: Math.round(rate),
          eta_s: rate > 0 ? Math.round(Math.max(0, estTotal - stats.scanned) / rate) : undefined,
        })
      }
    }
  }

  // remove stale rows (files deleted/moved since last index)
  const all = db.prepare('SELECT path FROM estate_files').all() as { path: string }[]
  for (const row of all) {
    if (!seen.has(row.path)) {
      ftsDelete.run(row.path)
      delFile.run(row.path)
      stats.removed++
    }
  }

  stats.duration_ms = Date.now() - t0
  stats.last_run = new Date().toISOString()
  writeProgress({ phase: 'done', scanned: stats.scanned, total_estimate: estTotal, files_per_sec: stats.scanned / Math.max(stats.duration_ms / 1000, 1) })
  const tags = await backfillEntityTags()
  onProgress?.(`entity tags: ${tags.tagged} files across ${tags.entities} entities`)
  db.prepare('INSERT INTO index_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('last_reindex', JSON.stringify(stats))
  db.prepare('INSERT INTO index_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('snippet_version', String(SNIPPET_VERSION))
  return stats
}

export function lastReindex(): IndexStats | null {
  const r = db.prepare('SELECT value FROM index_meta WHERE key=?').get('last_reindex') as any
  return r ? JSON.parse(r.value) : null
}

// Scheduled freshness: nothing else triggers reindex, so without this the
// index silently ages and estate.drift reports false index-missing-files.
// Called from proactiveRun — daemon hourly, Task Scheduler, and manual all
// funnel through it. Guarded so overlapping runs can't stack.
let _reindexInFlight = false
export async function maybeReindex(minIntervalH = Number(config.reindex_interval_h ?? 24)): Promise<'ran' | 'fresh' | 'busy' | 'disabled'> {
  if (minIntervalH <= 0 && !(config as any).reindex_at_hour) return 'disabled'
  if (_reindexInFlight) return 'busy'
  const last = lastReindex()
  const ageH = last?.last_run ? (Date.now() - new Date(last.last_run).getTime()) / 3600000 : Infinity
  // wall-clock schedule: reindex_at_hour (local) fires at the first
  // proactive tick after the slot — a fixed daily time instead of a
  // drifting 24h interval. The interval remains the backstop if the
  // clock config is removed.
  const atHour = Number((config as any).reindex_at_hour ?? 0)
  const atMin = Number((config as any).reindex_at_minute ?? 0)
  let due = ageH >= minIntervalH
  if (atHour > 0 || atMin > 0) {
    const now = new Date()
    const slot = new Date(now); slot.setHours(atHour, atMin, 0, 0)
    if (now < slot) slot.setDate(slot.getDate() - 1) // today's slot hasn't happened yet
    const lastT = last?.last_run ? new Date(last.last_run).getTime() : 0
    due = due || lastT < slot.getTime()
  }
  if (!due) return 'fresh'
  _reindexInFlight = true
  try {
    const stats = await reindex((m) => console.log('[index:auto]', m))
    console.log(`[index:auto] reindex done — ${stats.added} added, ${stats.updated} updated, ${stats.removed} removed in ${Math.round(stats.duration_ms / 1000)}s`)
    return 'ran'
  } finally {
    _reindexInFlight = false
  }
}

// --- entity linking: sentinal-ops registry local_path -> entity id ---
export interface EntityPath {
  id: string; name: string; path: string | null
  state?: string; lane?: string; maturity?: number; summary?: string; registry_file?: string
  class?: string | null
  cluster?: string | null; next_gate?: string; repos?: Record<string, string | null>
  atlas_files?: number; atlas_bytes?: number; atlas_newest?: string; atlas_scan?: string
  // delivery-model fields (DRAFT-delivery-and-deps, ratified 2026-12-13):
  // remote_declared = deployments[] but no local_path — coverage is remote,
  // not missing. delivery/deps_external are descriptors, never gates.
  delivery?: string | null; remote_declared?: boolean; span?: string
  deployments?: { kind?: string; ref?: string; evidence?: string }[]
  deps_external?: { name?: string; required?: boolean; rail?: string; degrades?: string }[]
}

const OPS_REGISTRY = resolve(ROOT, '..', 'sentinal-ops', 'registry')
const ATLAS_LATEST = resolve(ROOT, '..', 'sentinal-ops-atlas', 'latest.json')

let _entityCache: { at: number; list: EntityPath[] } | null = null

// sentinal-ops registry files are written by PowerShell with a UTF-8 BOM;
// JSON.parse rejects it, so strip before parsing (a BOM silently skipped
// whole registry files once already).
const parseJsonBom = (s: string) => JSON.parse(s.replace(/^﻿/, ''))

export async function loadEntityPaths(): Promise<EntityPath[]> {
  if (_entityCache && Date.now() - _entityCache.at < 60_000) return _entityCache.list
  const list: EntityPath[] = []
  const atlas = new Map<string, any>()
  let atlasScan: string | undefined
  try {
    const a = parseJsonBom(await readFile(ATLAS_LATEST, 'utf8'))
    atlasScan = a.generated_utc
    for (const r of a.rows || []) if (r?.id) atlas.set(r.id, r)
  } catch { /* atlas absent — registry-only mode */ }
  try {
    for (const f of await readdir(OPS_REGISTRY)) {
      if (!f.endsWith('.json')) continue
      try {
        const d = parseJsonBom(await readFile(join(OPS_REGISTRY, f), 'utf8'))
        const arr = Array.isArray(d) ? d : (d.entities || Object.values(d))
        for (const e of arr as any[]) {
          const remoteDeclared = !e?.local_path && Array.isArray(e?.deployments) && e.deployments.length > 0
          if (!e?.local_path && !remoteDeclared) continue
          const at = atlas.get(e.id)
          list.push({
            id: e.id, name: e.name || e.id,
            path: e.local_path ? String(e.local_path).replace(/\//g, '\\').replace(/[\\/]+$/, '') : null,
            remote_declared: remoteDeclared || undefined,
            span: e.span ?? undefined,
            delivery: e.delivery ?? null,
            deployments: e.deployments ?? undefined,
            deps_external: e.deps_external ?? undefined,
            state: e.state, lane: e.lane, maturity: e.maturity, summary: e.summary,
            class: e.class ?? null,
            cluster: e.cluster ?? null, next_gate: e.next_gate, repos: e.repos || null,
            registry_file: f,
            atlas_files: at?.files, atlas_bytes: at?.bytes, atlas_newest: at?.newest_utc, atlas_scan: atlasScan,
          })
        }
      } catch { /* skip malformed registry file */ }
    }
  } catch { /* registry absent — entity tagging disabled */ }
  // shortest path first so the most specific (longest) entity wins the tag
  // (remote-declared entities have path:null — sort key '', never match a prefix)
  list.sort((a, b) => (a.path || '').length - (b.path || '').length)
  _entityCache = { at: Date.now(), list }
  return list
}

// Registry-declared GitHub repos → entity. Entities declare their remotes in
// `repos.{dev,public,sdk}`; this resolves remote-only repos (no local checkout)
// back to their entity. First declaration wins on collision.
let _repoMapCache: { at: number; map: Map<string, string> } | null = null

export async function loadDeclaredRepoMap(): Promise<Map<string, string>> {
  if (_repoMapCache && Date.now() - _repoMapCache.at < 60_000) return _repoMapCache.map
  // repo name -> claimant entities; collisions resolved by rank:
  // product/pipeline lanes own their release repos, archived entities never win
  const claimants = new Map<string, { id: string; rank: number; order: number }[]>()
  let order = 0
  const rankOf = (e: any) =>
    ({ released: 0, product: 1, pipeline: 2, 'r-d': 3, spike: 3, archived: 4 } as any)[e?.state] ?? 3
  try {
    for (const f of await readdir(OPS_REGISTRY)) {
      if (!f.endsWith('.json')) continue
      try {
        const d = parseJsonBom(await readFile(join(OPS_REGISTRY, f), 'utf8'))
        const arr = Array.isArray(d) ? d : (d.entities || Object.values(d))
        for (const e of arr as any[]) {
          if (!e?.id || !e?.repos) continue
          for (const v of Object.values(e.repos)) {
            if (typeof v === 'string' && v.trim()) {
              const key = v.trim().toLowerCase()
              const list = claimants.get(key) || []
              list.push({ id: e.id, rank: rankOf(e), order: order++ })
              claimants.set(key, list)
            }
          }
        }
      } catch { /* skip malformed registry file */ }
    }
  } catch { /* registry absent */ }
  const map = new Map<string, string>()
  for (const [key, list] of claimants) {
    list.sort((a, b) => a.rank - b.rank || a.order - b.order)
    map.set(key, list[0].id)
  }
  _repoMapCache = { at: Date.now(), map }
  return map
}

// Tag every row by entity local_path prefix. Pure path math — no file I/O.
export async function backfillEntityTags(): Promise<{ tagged: number; entities: number }> {
  const ents = await loadEntityPaths()
  db.prepare('UPDATE estate_files SET entity_id=NULL').run()
  const upd = db.prepare(`UPDATE estate_files SET entity_id=? WHERE path LIKE ? ESCAPE '!'`)
  let tagged = 0
  for (const e of ents) {
    if (!e.path) continue // remote-declared entities own no local prefix
    const prefix = (e.path + '\\').replace(/[!%_]/g, (c) => '!' + c)
    const r = upd.run(e.id, prefix + '%')
    tagged += Number(r.changes || 0)
  }
  return { tagged, entities: ents.length }
}

export async function entityForPath(p: string): Promise<EntityPath | null> {
  const norm = p.replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase()
  let best: EntityPath | null = null
  for (const e of await loadEntityPaths()) {
    if (!e.path) continue
    const ep = e.path.toLowerCase()
    if ((norm === ep || norm.startsWith(ep + '\\')) && (!best || e.path.length > best.path.length)) best = e
  }
  return best
}

export function findFiles(q: string, opts: { root_alias?: string; ext?: string; entity?: string; limit?: number } = {}) {
  const limit = Math.min(opts.limit || 20, 50)
  const filters: string[] = []
  const params: (string | number)[] = []
  if (opts.root_alias) { filters.push('f.root_alias = ?'); params.push(opts.root_alias) }
  if (opts.ext) { filters.push('f.ext = ?'); params.push(opts.ext.toLowerCase()) }
  if (opts.entity) { filters.push('f.entity_id = ?'); params.push(opts.entity) }
  const where = filters.length ? ' AND ' + filters.join(' AND ') : ''
  let rows: any[]
  try {
    rows = db.prepare(
      `SELECT f.path, f.root_alias, f.filename, f.ext, f.size_bytes, f.mtime_ms, f.snippet_text, f.entity_id
       FROM estate_files_fts x JOIN estate_files f ON f.id = x.rowid
       WHERE estate_files_fts MATCH ?${where}
       ORDER BY rank LIMIT ?`
    ).all(q, ...params, limit) as any[]
  } catch {
    rows = db.prepare(
      `SELECT path, root_alias, filename, ext, size_bytes, mtime_ms, snippet_text, entity_id
       FROM estate_files f WHERE filename LIKE ?${where} LIMIT ?`
    ).all(`%${q}%`, ...params, limit) as any[]
  }
  return rows
}

export function entityIndexCounts(): Map<string, number> {
  const rows = db.prepare(
    'SELECT entity_id, COUNT(*) n FROM estate_files WHERE entity_id IS NOT NULL GROUP BY entity_id'
  ).all() as any[]
  return new Map(rows.map((r) => [r.entity_id, r.n]))
}

// Atlas semantics: it counts every file under an entity's local_path,
// including files claimed by nested child entities and duplicate-path
// siblings. To reconcile 1:1 we count by path prefix, not entity_id.
const _prefixCount = db.prepare(`SELECT COUNT(*) n FROM estate_files WHERE path LIKE ? ESCAPE '!'`)
const _prefixCountCache = new Map<string, { n: number; at: number }>()
export function filesUnderPath(dirPath: string): number {
  const prefix = (dirPath.replace(/\//g, '\\').replace(/[\\/]+$/, '') + '\\')
    .replace(/[!%_]/g, (c) => '!' + c) + '%'
  const hit = _prefixCountCache.get(prefix)
  if (hit && Date.now() - hit.at < 60_000) return hit.n
  const n = (_prefixCount.get(prefix) as any).n
  _prefixCountCache.set(prefix, { n, at: Date.now() })
  return n
}

const _prefixMaxMtime = db.prepare(`SELECT MAX(mtime_ms) n FROM estate_files WHERE path LIKE ? ESCAPE '!'`)
export function newestMtimeUnderPath(dirPath: string): number | null {
  const prefix = (dirPath.replace(/\//g, '\\').replace(/[\\/]+$/, '') + '\\')
    .replace(/[!%_]/g, (c) => '!' + c) + '%'
  const r = _prefixMaxMtime.get(prefix) as any
  return r?.n ?? null
}

const _prefixStats = db.prepare(`
  SELECT COUNT(*) files, COALESCE(SUM(size_bytes),0) bytes, MAX(mtime_ms) newest,
         COALESCE(SUM(CASE WHEN mtime_ms > ? THEN 1 ELSE 0 END),0) touched
  FROM estate_files WHERE path LIKE ? ESCAPE '!'`)
export function statsUnderPath(dirPath: string, sinceMs = 0) {
  const prefix = (dirPath.replace(/\//g, '\\').replace(/[\\/]+$/, '') + '\\')
    .replace(/[!%_]/g, (c) => '!' + c) + '%'
  const r = _prefixStats.get(sinceMs, prefix) as any
  return { files: r?.files ?? 0, bytes: r?.bytes ?? 0, newest: r?.newest ?? null, touched_since: r?.touched ?? 0 }
}

// Sync probe for drift verdicts: does any ignore-set dir contain a file at
// least as new as thresholdMs? Proves "atlas's newest file lives in
// Library/build/node_modules" instead of guessing — the difference between
// index-missing-files (possible deletions) and scope-diff (expected
// divergence). Early-exits on first hit; budget caps stat calls so a huge
// Unity Library can't stall the request path.
export function hasIgnoredDirDepth2(
  dirPath: string,
  dirNames: string[] = ['Library', 'node_modules', '.git', 'Temp', 'Obj', 'Build', 'build', 'Builds', 'Logs'],
): boolean {
  for (const d of dirNames) {
    try { if (statSync(join(dirPath, d)).isDirectory()) return true } catch { /* absent */ }
  }
  try {
    for (const sub of readdirSync(dirPath, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue
      for (const d of dirNames) {
        try { if (statSync(join(dirPath, sub.name, d)).isDirectory()) return true } catch { /* absent */ }
      }
    }
  } catch { /* root unreadable */ }
  return false
}

export function ignoredDirHasNewer(
  dirPath: string,
  thresholdMs: number,
  dirNames: string[] = ['Library', 'node_modules', '.git', 'Temp', 'Obj', 'Build', 'build', 'Builds', 'Logs'],
  budget = 40000,
): boolean {
  let spent = 0
  // seed top-level matches AND one level deep - native/build, extern/node_modules
  // style nested caches are the same regenerable class, and a shallow seed
  // misclassified their churn as index-missing-files (xr-screen-viewer catch)
  const seeds = dirNames.map((d) => join(dirPath, d))
  try {
    for (const sub of readdirSync(dirPath, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue
      for (const d of dirNames) seeds.push(join(dirPath, sub.name, d))
    }
  } catch { /* root unreadable - shallow seeds only */ }
  const stack = seeds
    .filter((p) => { try { return statSync(p).isDirectory() } catch { return false } })
  while (stack.length) {
    const dir = stack.pop()!
    let ents
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      if (++spent > budget) return false
      if (e.isSymbolicLink()) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) { stack.push(p); continue }
      if (!e.isFile()) continue
      try { if (statSync(p).mtimeMs >= thresholdMs) return true } catch { /* vanished mid-walk */ }
    }
  }
  return false
}

const _prefixNewest = db.prepare(`
  SELECT path, mtime_ms, size_bytes FROM estate_files
  WHERE path LIKE ? ESCAPE '!' ORDER BY mtime_ms DESC LIMIT ?`)
export function newestFilesUnderPath(dirPath: string, n = 3) {
  const prefix = (dirPath.replace(/\//g, '\\').replace(/[\\/]+$/, '') + '\\')
    .replace(/[!%_]/g, (c) => '!' + c) + '%'
  return _prefixNewest.all(prefix, n) as { path: string; mtime_ms: number; size_bytes: number }[]
}

// Immediate-child breakdown of a directory: groups indexed files by their
// first path segment under dirPath. '(root)' = files directly in dirPath.
const _childQ = db.prepare(`
  SELECT CASE WHEN instr(rel, '\\') = 0 THEN '(root)'
              ELSE substr(rel, 1, instr(rel, '\\') - 1) END AS name,
         COUNT(*) n, COALESCE(SUM(size_bytes),0) bytes
  FROM (SELECT substr(path, ?) AS rel, size_bytes FROM estate_files WHERE path LIKE ? ESCAPE '!')
  GROUP BY name ORDER BY n DESC LIMIT ?`)
export function childrenUnderPath(dirPath: string, limit = 60) {
  const raw = dirPath.replace(/\//g, '\\').replace(/[\\/]+$/, '') + '\\'
  const like = raw.replace(/[!%_]/g, (c) => '!' + c) + '%'
  return _childQ.all(raw.length + 1, like, limit) as { name: string; n: number; bytes: number }[]
}

export function indexStats() {
  const c = (t: string) => (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as any).n
  return { files: c('estate_files'), last: lastReindex() }
}

// CLI entry: node src/indexer.ts [--full]
if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href) {
  reindex((m) => console.log('…', m)).then((s) => {
    console.log('reindex complete:', JSON.stringify(s, null, 2))
  }).catch((e) => { console.error(e); process.exit(1) })
}
