// Deterministic tool handlers — the only code allowed to touch the system.
// LLM output never reaches this layer unvalidated.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { open, rename, mkdir, stat, opendir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, resolve, sep, basename, join, isAbsolute } from 'node:path'
import { config, db } from './db.ts'
import { findFiles, entityForPath, loadEntityPaths, loadDeclaredRepoMap, filesUnderPath, newestMtimeUnderPath, lastReindex } from './indexer.ts'
import { ollamaStatus } from './ollama.ts'

const execFileP = promisify(execFile)
const ALLOWED_ROOTS: string[] = config.allowed_roots
const LIM = config.limits

export function assertAllowedPath(p: string): string {
  // absolute paths only — relative paths resolve against the server's
  // cwd and can sneak estate-adjacent writes past intent
  if (!isAbsolute(String(p))) throw new Error(`path must be absolute: ${p}`)
  const abs = resolve(String(p))
  const ok = ALLOWED_ROOTS.some((r) => {
    const root = resolve(r).toLowerCase()
    const a = abs.toLowerCase()
    return a === root || a.startsWith(root + sep)
  })
  if (!ok) throw new Error(`path outside allowed roots: ${abs}`)
  return abs
}

// --- builtin:archiveSearch (T0, network) ---
export async function archiveSearch(args: { url: string }) {
  const url = String(args.url || '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
  const api = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`
  const res = await fetch(api, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`wayback availability HTTP ${res.status}`)
  const j: any = await res.json()
  const snap = j?.archived_snapshots?.closest
  if (!snap || !snap.available) return { url, archived: false }
  return {
    url,
    archived: true,
    timestamp: snap.timestamp,
    snapshot_url: snap.url,
    status: snap.status,
    digest: snap.digest,
  }
}

// --- builtin:opsStatus (T0) ---
export async function opsStatus(args: { root?: string; max_repos?: number }) {
  const scanRoot = args.root ? assertAllowedPath(args.root) : null
  const roots = scanRoot ? [scanRoot] : ALLOWED_ROOTS.map((r) => resolve(r))
  const maxRepos = Math.min(args.max_repos || 200, 500)
  const repos: { path: string; branch: string; dirty: number; changes: string[] }[] = []
  let scanned = 0

  async function checkRepo(dir: string) {
    if (repos.length >= maxRepos) return
    try {
      const { stdout: branch } = await execFileP('git', ['-C', dir, 'branch', '--show-current'], { timeout: 8000 })
      const { stdout: porc } = await execFileP('git', ['-C', dir, 'status', '--porcelain'], { timeout: 15000 })
      const changes = porc.trim().split('\n').filter(Boolean)
      repos.push({ path: dir, branch: branch.trim() || '(detached)', dirty: changes.length, changes: changes.slice(0, 20) })
    } catch { /* not a repo or git error — skip */ }
  }

  async function walk(dir: string, depth: number) {
    if (depth > 2 || repos.length >= maxRepos) return
    let entries
    try { entries = await (await import('node:fs/promises')).opendir(dir) } catch { return }
    for await (const e of entries) {
      if (repos.length >= maxRepos) return
      if (!e.isDirectory()) continue
      if (['node_modules', '.git', 'dist', 'out', 'vps-backups'].includes(e.name.toLowerCase())) continue
      const p = resolve(dir, e.name)
      try {
        await stat(resolve(p, '.git'))
        scanned++
        await checkRepo(p)
      } catch {
        if (depth < 2) await walk(p, depth + 1)
      }
    }
  }

  for (const r of roots) await walk(r, 0)
  const entities = await loadEntityPaths()
  for (const r of repos) {
    const e = await entityForPath(r.path)
    ;(r as any).entity_id = e?.id || null
    ;(r as any).entity_name = e?.name || null
  }
  const dirty = repos.filter((r) => r.dirty > 0)
  // triage only dirty repos: last commit + age of newest changed file.
  // stale = untouched changes older than a week; active = recent work.
  const { stat: st2 } = await import('node:fs/promises')
  for (const r of dirty) {
    const d = r as any
    try {
      const { stdout: lastc } = await execFileP('git', ['-C', r.path, 'log', '-1', '--format=%cI'], { timeout: 8000 })
      d.last_commit = lastc.trim() || null
    } catch { d.last_commit = null }
    let newest = 0
    for (const line of r.changes.slice(0, 20)) {
      const rel = line.slice(3).split(' -> ').pop()!.replace(/^"|"$/g, '')
      try {
        const s = await st2(resolve(r.path, rel))
        if (s.mtimeMs > newest) newest = s.mtimeMs
      } catch { /* deleted/renamed edge */ }
    }
    d.newest_change_age_days = newest ? Math.round((Date.now() - newest) / 86400000) : null
    d.triage = d.newest_change_age_days != null && d.newest_change_age_days > 7 ? 'stale' : 'active'
  }
  return {
    repos_scanned: scanned,
    repos_checked: repos.length,
    entities_known: entities.length,
    dirty_count: dirty.length,
    clean_count: repos.length - dirty.length,
    stale_dirty: dirty.filter((r) => (r as any).triage === 'stale').length,
    dirty_repos: dirty,
  }
}

// --- builtin:estateFind (T0) ---
export async function estateFind(args: { q: string; root_alias?: string; ext?: string; entity?: string; limit?: number }) {
  const q = String(args.q || '').trim()
  if (!q) throw new Error('q required')
  const rows = findFiles(q, { root_alias: args.root_alias, ext: args.ext, entity: args.entity, limit: args.limit || 20 })
  return { query: q, count: rows.length, results: rows }
}

// --- builtin:journalRecall (T0) — RRF recall over the shared work journal ---
export async function journalRecall(args: { q: string; limit?: number }) {
  const q = String(args.q || '').trim()
  if (!q) throw new Error('q required')
  const { recallJournal } = await import('./journal.ts')
  return recallJournal(q, args.limit || 8)
}

// --- builtin:estateSemantic (T0) — embedding similarity over file snippets ---
export async function estateSemantic(args: { q: string; limit?: number }) {
  const q = String(args.q || '').trim()
  if (!q) throw new Error('q required')
  const { semanticSearch, embedderStatus } = await import('./embedder.ts')
  const res = await semanticSearch(q, args.limit || 20)
  return { ...res, embedder: embedderStatus() }
}

// --- builtin:fsReadSnippet (T0) ---
export async function fsReadSnippet(args: { path: string; start_line?: number; end_line?: number }) {
  const abs = assertAllowedPath(args.path)
  const start = Math.max(1, args.start_line || 1)
  const end = Math.min(start + LIM.read_snippet_max_lines - 1, args.end_line || start + 199)
  const fh = await open(abs, 'r')
  try {
    const stat = await fh.stat()
    const size = Math.min(stat.size, LIM.read_snippet_max_bytes)
    const buf = Buffer.alloc(size)
    await fh.read(buf, 0, size, 0)
    const text = buf.toString('utf8')
    const lines = text.split('\n')
    const slice = lines.slice(start - 1, end)
    return {
      path: abs,
      total_lines_in_buffer: lines.length,
      start_line: start,
      end_line: start + slice.length - 1,
      truncated_by_bytes: stat.size > LIM.read_snippet_max_bytes,
      content: slice.join('\n'),
    }
  } finally {
    await fh.close()
  }
}

// --- builtin:opsEntities (T0) — sentinal-ops registry entities ---
export async function opsEntities(args: { state?: string; lane?: string; file?: string; q?: string; limit?: number }) {
  const ents = await loadEntityPaths()
  const q = String(args.q || '').toLowerCase()
  const fileFilter = args.file ? args.file.replace(/\.json$/, '') : null
  let rows = ents.filter((e) =>
    (!args.state || e.state === args.state) &&
    (!args.lane || e.lane === args.lane) &&
    (!fileFilter || (e.registry_file || '').replace(/\.json$/, '') === fileFilter) &&
    (!q || e.id.toLowerCase().includes(q) || (e.name || '').toLowerCase().includes(q) || (e.summary || '').toLowerCase().includes(q))
  )
  const limit = Math.min(args.limit || 100, 200)
  return { count: rows.length, entities: rows.slice(0, limit) }
}

// --- builtin:atlasStats (T0) — sentinal-ops-atlas latest.json ---
let _atlasCache: { at: number; data: any } | null = null
async function loadAtlas() {
  if (_atlasCache && Date.now() - _atlasCache.at < 60_000) return _atlasCache.data
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const { ROOT } = await import('./db.ts')
  const raw = await readFile(resolve(ROOT, '..', 'sentinal-ops-atlas', 'latest.json'), 'utf8')
  const data = JSON.parse(raw.replace(/^﻿/, ''))
  _atlasCache = { at: Date.now(), data }
  return data
}

export async function atlasStats(args: { entity?: string }) {
  const a = await loadAtlas()
  if (args.entity) {
    const row = (a.rows || []).find((r: any) => r.id === args.entity)
    if (!row) throw new Error(`entity not in atlas: ${args.entity}`)
    return { generated_utc: a.generated_utc, entity: row }
  }
  return {
    generated_utc: a.generated_utc,
    ops_repo: a.ops_repo,
    entities: a.entities,
    skipped_no_path: a.skipped_no_path,
    errors: a.errors,
    total_bytes: a.total_bytes,
    total_files: a.total_files,
    excluded: a.excluded,
  }
}

// --- builtin:opsDigest (T0) — sentinal-ops status.json doctrine digest ---
let _digestCache: { at: number; data: any } | null = null
export async function opsDigest(args: { entity?: string; findings_only?: boolean }) {
  if (!_digestCache || Date.now() - _digestCache.at > 60_000) {
    const { readFile } = await import('node:fs/promises')
    const { resolve } = await import('node:path')
    const { ROOT } = await import('./db.ts')
    const raw = await readFile(resolve(ROOT, '..', 'sentinal-ops', 'status', 'status.json'), 'utf8')
    _digestCache = { at: Date.now(), data: JSON.parse(raw.replace(/^﻿/, '')) }
  }
  // merge retroactive doctrine-debt audit (sentinal-ops status/doctrine-audit.json)
  // into the digest: debt = violation, partial = note. shallow copy so the
  // cached object is never mutated (no double-append within cache window).
  let d = { ..._digestCache.data, findings: [...(_digestCache.data.findings || [])] }
  try {
    const { readFileSync } = await import('node:fs')
    const { ROOT } = await import('./db.ts')
    const auditRaw = readFileSync(resolve(ROOT, '..', 'sentinal-ops', 'status', 'doctrine-audit.json'), 'utf8')
    const audit = JSON.parse(auditRaw.charCodeAt(0) === 0xFEFF ? auditRaw.slice(1) : auditRaw)
    const debtFindings = (audit.findings || []).filter((f) => f.verdict === 'debt' || f.verdict === 'partial')
      .map((f) => ({
        entity: f.impl,
        rule: 'doctrine-debt:' + f.rule,
        level: f.verdict === 'debt' ? 'violation' : 'note',
        msg: f.detail + ' [' + f.groups_met + '/' + f.groups_total + ' evidence groups]',
      }))
    d.findings = [...d.findings, ...debtFindings]
    d.violations = (d.violations || 0) + debtFindings.filter((x) => x.level === 'violation').length
    d.notes = (d.notes || 0) + debtFindings.filter((x) => x.level === 'note').length
  } catch { /* audit optional */ }
  if (args.entity) {
    const f = (d.findings || []).filter((x: any) => x.entity === args.entity)
    return { generated_utc: d.generated_utc, entity: args.entity, findings: f }
  }
  const out: any = {
    generated_utc: d.generated_utc,
    entities: d.entities,
    queue_open: d.queue_open,
    violations: d.violations,
    notes: d.notes,
    unverifiable: d.unverifiable,
  }
  if (args.findings_only) {
    out.findings = d.findings || []
  } else {
    out.findings_summary = (d.findings || []).reduce((m: any, f: any) => {
      m[f.level] = (m[f.level] || 0) + 1
      return m
    }, {})
    out.findings = (d.findings || []).slice(0, 50)
  }
  return out
}

// --- builtin:opsSync (T1) — publish pending ops/atlas/journal/mirror
// state: ops-sync.ps1 -NoScan (commit last scan's output + republish
// dist-ops-web + push). Approval-gated like estate.move_file.
export async function opsSync() {
  const { ROOT } = await import('./db.ts')
  const script = resolve(ROOT, '..', 'sentinal-ops', 'tools', 'ops-sync.ps1')
  const { stdout, stderr } = await execFileP(
    'powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-NoScan'],
    { timeout: 300000, maxBuffer: 8 * 1024 * 1024 })
  const out = `${stdout || ''}${stderr || ''}`.trim()
  return { ok: true, output: out.slice(-3000) }
}

// Probe for symlinked dirs atlas counts but the index skips (Flutter
// .plugin_symlinks etc). Depth-limited walk; only runs for index-behind
// entities so cost stays near zero.
const SYMLINK_DIR_NAMES = new Set(['.plugin_symlinks'])
const PROBE_SKIP = new Set(['.git', 'node_modules', 'bin', 'obj', '.vs', 'dist', 'out', '__pycache__', '.next', 'target'])
async function findSymlinkDirs(rootPath: string, maxDepth = 4): Promise<string[]> {
  const found: string[] = []
  let visited = 0
  const walk = async (dir: string, depth: number) => {
    if (depth > maxDepth || visited > 800 || found.length > 10) return
    let dh
    try { dh = await opendir(dir) } catch { return }
    visited++
    for await (const d of dh) {
      if (!d.isDirectory() && !d.isSymbolicLink()) continue
      const name = d.name.toLowerCase()
      if (SYMLINK_DIR_NAMES.has(name)) { found.push(join(dir, d.name)); continue }
      if (PROBE_SKIP.has(name)) continue
      await walk(join(dir, d.name), depth + 1)
    }
  }
  await walk(rootPath, 0)
  return found
}

// --- builtin:estateDrift (T0) — classify WHY coverage diverges ---
export async function estateDrift(args: { entity?: string; limit?: number }) {
  const ents = await loadEntityPaths()
  const a = await loadAtlas()
  const atlasById = new Map((a.rows || []).map((r: any) => [r.id, r]))
  const atlasAt = new Date(a.generated_utc).getTime()
  const atlasAgeH = Math.round((Date.now() - atlasAt) / 3600000)
  const q = String(args.entity || '').toLowerCase()
  const { statsUnderPath, newestFilesUnderPath, ignoredDirHasNewer, hasIgnoredDirDepth2 } = await import('./indexer.ts')
  const { remoteSyncRollup } = await import('./remotesync.ts')
  const remoteMap = remoteSyncRollup()
  let rows = await Promise.all(ents
    .filter((e) => !q || e.id.toLowerCase().includes(q) || (e.name || '').toLowerCase().includes(q))
    .map(async (e) => {
      // remote-declared: deployments[] but no local_path — coverage is
      // remote by design, not missing. No index/atlas comparison applies.
      if (!e.path) {
        return {
          id: e.id, name: e.name, state: e.state, delivery: e.delivery ?? null,
          indexed_files: 0, atlas_files: null, drift_pct: null, index_newest: null,
          verdict: 'remote-declared',
          why: 'deployments declared, no local home — coverage is remote',
        }
      }
      if (e.span === 'umbrella') {
        // umbrella entities span container roots, not project trees: the
        // estate never stops writing beneath them (telemetry, journals,
        // scan snapshots), so index-vs-atlas comparison is structurally
        // meaningless. informational only, never alert-worthy.
        return {
          id: e.id, name: e.name, state: e.state, delivery: e.delivery ?? null,
          indexed_files: filesUnderPath(e.path), atlas_files: null, drift_pct: null, index_newest: null,
          verdict: 'umbrella-churn',
          why: 'spans a container root - perpetual write churn makes drift comparison meaningless. informational only',
        }
      }
      const indexed = filesUnderPath(e.path)
      const at = atlasById.get(e.id)
      const atlasFiles = at?.files ?? null
      const drift = atlasFiles ? Math.round(((indexed - atlasFiles) / atlasFiles) * 100) : null
      const isMatch = atlasFiles != null && drift != null && Math.abs(drift) <= 3
      const newest = isMatch ? null : newestMtimeUnderPath(e.path)
      let verdict: string, why = ''
      const ev: any = {}
      if (atlasFiles == null) {
        verdict = 'no-atlas-data'
        why = 'registry entity has no row in atlas latest.json — atlas skipped it (missing path at scan time or filtered)'
      } else if (isMatch) {
        verdict = 'match'
      } else {
        // divergent — pull per-path evidence: what changed since the scan,
        // and what the newest files actually are
        const st = statsUnderPath(e.path, atlasAt)
        const samples = newestFilesUnderPath(e.path, 3).map((f) => ({
          path: f.path.split(/[\\/]/).slice(-3).join('/'), mtime: new Date(f.mtime_ms).toISOString(),
        }))
        ev.touched_since_atlas = st.touched_since
        ev.index_bytes = st.bytes
        ev.atlas_bytes = at?.bytes ?? null
        ev.atlas_newest = at?.newest_utc ?? null
        ev.newest_files = samples
        const indexAhead = drift! > 0
        if (indexAhead && st.touched_since > 0) {
          verdict = 'atlas-stale'
          why = `${st.touched_since} indexed file(s) modified after the atlas scan — rescan atlas to reconcile`
        } else if (indexAhead) {
          verdict = 'atlas-undercount'
          why = `index has ${indexed - atlasFiles} more files but none are newer than the atlas scan — atlas likely missed them (ignore-set or walk difference)`
        } else {
          // index behind: stale index vs deleted files vs atlas phantoms
          const atlasNewest = at?.newest_utc ? new Date(at.newest_utc).getTime() : null
          const indexAt = lastReindex()?.last_run ? new Date(lastReindex()!.last_run).getTime() : 0
          const symlinks = await findSymlinkDirs(e.path)
          // index-behind divergence: trees containing dirs the index
          // deliberately ignores (Unity Library, node_modules, .git, build
          // caches) produce EXPECTED scope differences — atlas counts raw
          // footprint, index counts knowledge. Honest wording: "consistent
          // with", not "proven" — we don't recount the ignored trees here.
          const ignoreCandidates = ['Library', 'node_modules', '.git', 'Temp', 'Obj', 'Build', 'build', 'Builds', 'Logs']
          const hasIgnored = hasIgnoredDirDepth2(e.path, ignoreCandidates)
          if (symlinks.length) {
            verdict = 'atlas-overcount'
            why = `atlas counted ${symlinks.length} symlinked dir(s) we correctly skip (e.g. ${symlinks[0]}) — its walker follows links, ours doesn't`
            ev.suspect_symlinks = symlinks.slice(0, 5)
          } else if (indexAt && indexAt < atlasAt && (Date.now() - indexAt) > Number(config.reindex_interval_h ?? 24) * 3600e3) {
            // index-stale requires BOTH: index predates atlas AND index is older
            // than its own freshness SLA. Two scans minutes apart on different
            // clocks must not mass-flag "stale" — a fresh index is fresh.
            verdict = 'index-stale'
            why = `index last ran ${new Date(indexAt).toISOString()} — before the atlas scan; files added since aren't indexed yet. Run POST /estate/reindex`
            ev.index_last_run = new Date(indexAt).toISOString()
          } else if (newest && atlasNewest && newest < atlasNewest && !(hasIgnored && ignoredDirHasNewer(e.path, atlasNewest))) {
            verdict = 'index-missing-files'
            why = `atlas saw newer content (${at.newest_utc}) than our newest indexed file — files may have been deleted/moved since the scan` +
              (hasIgnored ? ' — NOTE: tree contains ignore-set dirs; the atlas-newest file may live in one (e.g. build/ caches)' : '')
          } else if (hasIgnored) {
            verdict = 'scope-diff'
            why = `index intentionally skips regenerable dirs (Library/node_modules/.git/build caches) present in this tree — atlas counts raw footprint, index counts knowledge. divergence expected, not drift`
          } else {
            verdict = 'atlas-overcount'
            why = `our newest file is not older than atlas's newest — atlas likely counted files we intentionally skip (symlinks/junctions or ignore-set)`
          }
        }
      }
      // remote-ahead overrides benign file verdicts — same rule as the
      // light classifier in drift.ts: hard local problems keep their verdict.
      const rs = remoteMap.get(e.id)
      if (rs?.status === 'remote-ahead' && ['match', 'scope-diff', 'no-atlas-data'].includes(verdict)) {
        verdict = 'remote-behind'
        why = `${rs.repo || 'declared repo'} default branch has commits the local checkout lacks — pushed from another device/session; the index cannot see them. git pull to reconcile`
        ev.remote_sync = rs.status
      }
      return {
        id: e.id, name: e.name, state: e.state,
        indexed_files: indexed, atlas_files: atlasFiles, drift_pct: drift,
        index_newest: newest ? new Date(newest).toISOString() : null,
        remote_sync: rs ? { status: rs.status, repo: rs.repo, checked_at: rs.checked_at } : null,
        verdict, why: why || undefined, evidence: Object.keys(ev).length ? ev : undefined,
      }
    }))
  rows.sort((x, y) => Math.abs(y.drift_pct ?? 0) - Math.abs(x.drift_pct ?? 0))
  const limit = Math.min(args.limit || 40, 122)
  const summary = rows.reduce((m: any, r) => { m[r.verdict] = (m[r.verdict] || 0) + 1; return m }, {})
  return { atlas_generated_utc: a.generated_utc, atlas_age_hours: atlasAgeH, verdicts: summary, rows: rows.slice(0, limit) }
}

// --- builtin:estateCoverage (T0) — index vs atlas/registry reconciliation ---
export async function estateCoverage() {
  const ents = await loadEntityPaths()
  // path-prefix counts match atlas semantics (nested + duplicate-path
  // entities each see their full subtree), unlike entity_id tags which
  // only credit the most specific claimant
  const rows = ents.map((e) => {
    const indexed = e.path ? filesUnderPath(e.path) : 0
    return {
      id: e.id, name: e.name, state: e.state, lane: e.lane,
      delivery: e.delivery ?? null, remote_declared: !!e.remote_declared,
      indexed_files: indexed,
      atlas_files: e.atlas_files ?? null,
      drift_pct: e.atlas_files ? Math.round(((indexed - e.atlas_files) / e.atlas_files) * 100) : null,
    }
  })
  const tagged = rows.reduce((s, r) => s + r.indexed_files, 0)
  const withAtlas = rows.filter((r) => r.atlas_files != null)
  // surface biggest divergences first — that's what "does the index understand
  // the estate" actually looks like
  const topDrift = [...rows]
    .filter((r) => r.drift_pct != null)
    .sort((a, b) => Math.abs(b.drift_pct!) - Math.abs(a.drift_pct!))
    .slice(0, 30)
  return {
    entities: rows.length,
    entities_with_atlas: withAtlas.length,
    tagged_files: tagged,
    atlas_total_files: withAtlas.reduce((s, r) => s + (r.atlas_files || 0), 0),
    top_drift: topDrift,
  }
}

// --- builtin:githubRepos (T0, network) ---
// GitHub is part of the estate too: repos that only exist remotely still
// count. Token comes from `git credential fill` — never stored or logged.
let _ghCache: { at: number; data: any } | null = null

async function githubToken(): Promise<string | null> {
  const { spawn } = await import('node:child_process')
  return new Promise((res) => {
    const p = spawn('git', ['credential', 'fill'], { stdio: ['pipe', 'pipe', 'ignore'] })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    const done = (v: string | null) => res(v)
    p.on('close', () => {
      const m = out.match(/^password=(.*)$/m)
      done(m ? m[1].trim() : null)
    })
    p.on('error', () => done(null))
    setTimeout(() => { try { p.kill() } catch { /* noop */ } done(null) }, 5000)
    p.stdin.write('protocol=https\nhost=github.com\n\n')
    p.stdin.end()
  })
}

const normRepoName = (s: string) => s.toLowerCase().replace(/[\s_]+/g, '-')

// Authoritative local<->remote link: read each repo's .git/config origin
// URL directly — no git subprocess, works for the ~100 checkouts we have.
let _localRepoCache: { at: number; repos: Map<string, { path: string; entity_id: string | null }> } | null = null

export async function localGitRepos(): Promise<Map<string, { path: string; entity_id: string | null }>> {
  if (_localRepoCache && Date.now() - _localRepoCache.at < 10 * 60_000) return _localRepoCache.repos
  const { readdir, readFile, stat } = await import('node:fs/promises')
  const out = new Map<string, { path: string; entity_id: string | null }>()
  const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'bin', 'obj', '.vs', 'target', 'build', '.venv', '__pycache__', 'vps-backups'])

  async function scan(dir: string, depth: number) {
    if (depth > 3) return
    let ents
    try { ents = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (!e.isDirectory() || SKIP.has(e.name.toLowerCase())) continue
      const p = resolve(dir, e.name)
      // .git dir or worktree .git file
      let gitDir: string | null = null
      try {
        const st = await stat(resolve(p, '.git'))
        if (st.isDirectory()) gitDir = resolve(p, '.git')
        else {
          const ptr = (await readFile(resolve(p, '.git'), 'utf8')).trim()
          const m = ptr.match(/^gitdir:\s*(.+)$/i)
          if (m) gitDir = resolve(p, m[1])
        }
      } catch { /* no .git here */ }
      if (gitDir) {
        try {
          const cfg = await readFile(resolve(gitDir, 'config'), 'utf8')
          const m = cfg.match(/url\s*=\s*\S*github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\s*$/im)
          if (m) {
            const key = `${m[1]}/${m[2]}`.toLowerCase()
            const ent = await entityForPath(p)
            out.set(key, { path: p, entity_id: ent?.id || null })
          }
        } catch { /* unreadable config */ }
        continue // don't descend into a repo
      }
      await scan(p, depth + 1)
    }
  }
  for (const r of ALLOWED_ROOTS) await scan(resolve(r), 0)
  _localRepoCache = { at: Date.now(), repos: out }
  return out
}

export async function githubRepos(args: { q?: string; owner?: string; include_remote_only?: boolean }) {
  if (_ghCache && Date.now() - _ghCache.at < 10 * 60_000) {
    // fall through to filtering below
  } else {
    const token = await githubToken()
    if (!token) throw new Error('no github credential in git credential manager')
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
    const get = async (path: string) => {
      const r = await fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(20000) })
      if (!r.ok) throw new Error(`github api ${path}: HTTP ${r.status}`)
      return r.json()
    }
    const [me, userRepos, orgReposList] = await Promise.all([
      get('/user'),
      get('/user/repos?per_page=100&visibility=all&affiliation=owner'),
      Promise.all(((config.github?.orgs as string[]) || ['sentinal-systems']).map((o) => get(`/orgs/${o}/repos?per_page=100&type=all`))),
    ])
    const orgs = orgReposList.flat()
    const seen = new Set<string>()
    const repos = [...userRepos, ...orgs].filter((r: any) => {
      const k = r.full_name
      if (seen.has(k)) return false
      seen.add(k)
      return true
    }).map((r: any) => ({
      name: r.name,
      full_name: r.full_name,
      owner: r.owner?.login,
      private: !!r.private,
      html_url: r.html_url,
      default_branch: r.default_branch,
      pushed_at: r.pushed_at,
      size_kb: r.size,
      description: r.description || null,
    }))
    _ghCache = { at: Date.now(), data: { user: me.login, fetched_at: new Date().toISOString(), repos } }
  }
  const data = _ghCache!.data
  // local correlation, authoritative first: match github full_name to a
  // local repo's origin remote URL; fall back to dir-name/entity matching
  const localRepos = await localGitRepos()
  const ents = await loadEntityPaths()
  const declaredRepos = await loadDeclaredRepoMap()
  const entityByDir = new Map(ents.map((e) => [normRepoName(e.path.split(/[\\/]/).pop() || ''), e.id]))
  const resolveEntity = (r: any, local: any) =>
    local?.entity_id || declaredRepos.get(String(r.name).toLowerCase()) || entityByDir.get(normRepoName(r.name)) || null
  const { readdir } = await import('node:fs/promises')
  const { estateRoots } = await import('./db.ts')
  const localDirs = new Set<string>()
  for (const root of estateRoots.roots || []) {
    try {
      for (const d of await readdir(root.path, { withFileTypes: true })) {
        if (d.isDirectory()) localDirs.add(normRepoName(d.name))
      }
    } catch { /* root missing */ }
  }
  let repos = data.repos.map((r: any) => {
    const local = localRepos.get(r.full_name.toLowerCase())
    return {
      ...r,
      entity_id: resolveEntity(r, local),
      local_checkout: !!local || localDirs.has(normRepoName(r.name)),
      local_path: local?.path || null,
    }
  })
  const q = String(args.q || '').toLowerCase()
  if (q) repos = repos.filter((r: any) => r.name.toLowerCase().includes(q) || (r.description || '').toLowerCase().includes(q))
  if (args.owner) repos = repos.filter((r: any) => r.owner === args.owner || r.full_name.startsWith(args.owner + '/'))
  // small routers over-apply q with natural-language phrases; an empty
  // filtered result is more often a bad arg than a true "no matches"
  let filterMiss = false
  if (repos.length === 0 && q) {
    filterMiss = true
    repos = data.repos.map((r: any) => {
      const local = localRepos.get(r.full_name.toLowerCase())
      return {
        ...r,
        entity_id: resolveEntity(r, local),
        local_checkout: !!local || localDirs.has(normRepoName(r.name)),
        local_path: local?.path || null,
      }
    })
    if (args.owner) repos = repos.filter((r: any) => r.owner === args.owner || r.full_name.startsWith(args.owner + '/'))
  }
  // remote-declared entities (deployments[], no local_path) own their repos
  // remotely by design — not gaps. Coverage is remote, not missing.
  const remoteDeclaredIds = new Set(ents.filter((e) => e.remote_declared).map((e) => e.id))
  // ops/atlas are the source of truth: a repo the registry doesn't know
  // and this PC doesn't have checked out is a genuine estate gap — unless
  // its entity declares remote deployments.
  const gaps = repos.filter((r: any) => !r.entity_id || (!r.local_checkout && !remoteDeclaredIds.has(r.entity_id)))
  return {
    github_user: data.user,
    fetched_at: data.fetched_at,
    total: repos.length,
    filter_miss: filterMiss || undefined,
    remote_only: repos.filter((r: any) => !r.local_checkout).length,
    unregistered: repos.filter((r: any) => !r.entity_id).length,
    gaps: gaps.slice(0, 60).map((r: any) => ({
      full_name: r.full_name, private: r.private, local_checkout: r.local_checkout,
      entity_id: r.entity_id, pushed_at: r.pushed_at, html_url: r.html_url,
    })),
    repos,
  }
}

// --- builtin:copilotStatus (T0) ---
export async function copilotStatus() {
  const { ollamaStatus } = await import('./ollama.ts')
  const { indexStats } = await import('./indexer.ts')
  const { config } = await import('./db.ts')
  return { airgap: config.airgap, ollama: await ollamaStatus(), index: indexStats() }
}

// --- usage stats — is the copilot actually being used? Derived from
// audit_log (every tool hop + dispatch) and conversations/messages.
export async function usageStats() {
  const day = (db.prepare(`SELECT COUNT(*) c FROM audit_log WHERE date(ts)=date('now')`).get() as any).c
  const week = (db.prepare(`SELECT COUNT(*) c FROM audit_log WHERE ts >= datetime('now','-7 days')`).get() as any).c
  const dispatches = (db.prepare(`SELECT COUNT(DISTINCT request_id) c FROM audit_log WHERE request_id IS NOT NULL AND request_id != ''`).get() as any).c
  const sessions = (db.prepare('SELECT COUNT(*) c FROM conversations').get() as any).c
  const msgs = (db.prepare('SELECT COUNT(*) c FROM messages').get() as any).c
  const tools = db.prepare(`SELECT COALESCE(tool_name,'(dispatch)') t, COUNT(*) c FROM audit_log GROUP BY t ORDER BY c DESC LIMIT 6`).all()
  const lat = db.prepare(`SELECT AVG(latency_ms) a, MAX(latency_ms) m FROM audit_log WHERE latency_ms IS NOT NULL`).get() as any
  const appr = db.prepare(`SELECT decision, COUNT(*) c FROM pending_approvals GROUP BY decision`).all()
  const first = (db.prepare('SELECT MIN(ts) t FROM audit_log').get() as any).t
  const last = (db.prepare('SELECT MAX(ts) t FROM audit_log').get() as any).t
  return {
    audit_rows_today: day, audit_rows_7d: week, dispatches_total: dispatches,
    sessions, messages: msgs,
    top_tools: tools, avg_latency_ms: lat?.a ? Math.round(lat.a) : null, max_latency_ms: lat?.m ?? null,
    approvals: appr, first_activity: first, last_activity: last,
  }
}

// --- builtin:estateMoveFile (T1 — executed only via approval resolution) ---
export async function estateMoveFile(args: { src: string; dst: string }) {
  const src = assertAllowedPath(args.src)
  const dst = assertAllowedPath(args.dst)
  if (src === dst) throw new Error('src and dst identical')
  await mkdir(dirname(dst), { recursive: true })
  try {
    await rename(src, dst)
  } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e
    // cross-device (e.g. C: -> D:): rename(2) can't span volumes —
    // copy then unlink. AV/indexer briefly locks fresh multi-GB files
    // (EBUSY/EPERM), so retry the copy and the source unlink.
    const { cp, rm, stat: st } = await import('node:fs/promises')
    const retry = { maxRetries: 5, retryDelay: 2000 }
    for (let attempt = 0; ; attempt++) {
      try {
        await cp(src, dst, { preserveTimestamps: true, force: true })
        break
      } catch (ce: any) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(ce?.code) || attempt >= 4) throw ce
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
      }
    }
    const [ss, ds] = await Promise.all([st(src), st(dst)])
    if (ss.size !== ds.size) throw new Error(`copy size mismatch: ${ss.size} != ${ds.size}`)
    await rm(src, retry)
  }
  return { moved: true, src, dst, bytes: (await stat(dst)).size }
}
