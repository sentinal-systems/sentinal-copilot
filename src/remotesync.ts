// Remote-sync drift — the estate's sensors read local filesystems, so work
// pushed to GitHub from OTHER devices (laptop, Devin cloud, VPS) is invisible
// until a local checkout pulls it. This module closes that hole: for every
// registry entity with declared repos.{dev,public,sdk} AND a local checkout,
// compare local HEAD against the remote's default-branch head via
// `git ls-remote` (no API calls, git credential manager handles auth).
//
// Statuses:
//   synced            — local HEAD == remote default-branch head
//   remote-ahead      — local tip exists on the remote but the default branch
//                       moved on: commits exist the index cannot see
//   local-ahead       — remote tip is an ancestor of local HEAD: pure
//                       unpushed work (nothing lost, just not on GitHub)
//   diverged          — both sides moved: remote has commits we lack AND
//                       local has commits remote lacks
//   no-local-checkout — repo declared but not cloned on this PC (github-gaps'
//                       territory, not drift)
//   repo-not-found    — declared name matches nothing in the GitHub listing
//   unknown           — ls-remote/rev-parse actually failed
//
// Results persist in entity_remote_sync; drift verdicts read the rollup.
// Refresh runs in the proactive cycle — never on request paths.

import { execFile } from 'node:child_process'
import { db } from './db.ts'
import { loadEntityPaths } from './indexer.ts'
import { githubRepos, localGitRepos } from './handlers.ts'

db.exec(`CREATE TABLE IF NOT EXISTS entity_remote_sync(
  entity_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  remote_sha TEXT,
  local_sha TEXT,
  status TEXT NOT NULL,
  remote_ref TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY(entity_id, repo)
);`)

const normRepoName = (s: string) => s.toLowerCase().replace(/[\s_]+/g, '-')

// Declared repos.{dev,public,sdk} values come in three shapes: bare name
// ("AudioVisuliserDX12U"), owner/name, or a full https/git URL. Reduce all
// of them to a comparable "owner/name" (or bare name) key.
function declaredKey(d: string): string {
  const s = d.trim().replace(/\.git$/i, '')
  const m = s.match(/github\.com[:/]([^/\s]+)\/([^/\s]+)$/i)
  if (m) return `${m[1]}/${m[2]}`.toLowerCase()
  return s.toLowerCase()
}

function git(args: string[], cwd?: string, timeoutMs = 15000): Promise<string> {
  return new Promise((res, rej) => {
    execFile('git', args, {
      cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout) => (err ? rej(err) : res(stdout)))
  })
}

interface RepoCheck {
  entity_id: string
  repo: string        // declared repo key as written in the registry
  full_name: string | null
  local_path: string | null
  remote_sha: string | null
  local_sha: string | null
  status: string
}

async function checkOne(entityId: string, declared: string, ghRepo: any, localPath: string | null): Promise<RepoCheck> {
  const base: RepoCheck = {
    entity_id: entityId, repo: declared, full_name: ghRepo?.full_name || null,
    local_path: localPath, remote_sha: null, local_sha: null, status: 'unknown',
  }
  if (!ghRepo?.full_name || !localPath) return { ...base, status: 'unknown' }
  try {
    const localSha = (await git(['-C', localPath, 'rev-parse', 'HEAD'], undefined, 8000)).trim()
    base.local_sha = localSha || null
  } catch { /* leave null */ }
  let refs = new Map<string, string>()
  try {
    const out = await git(['ls-remote', `https://github.com/${ghRepo.full_name}.git`], undefined, 20000)
    for (const line of out.split('\n')) {
      const m = line.match(/^([0-9a-f]{40})\t(.+)$/)
      if (m) refs.set(m[2], m[1])
    }
  } catch { return { ...base, status: 'unknown' } }
  const branch = ghRepo.default_branch || 'HEAD'
  const remoteRef = `refs/heads/${branch}`
  const remoteSha = refs.get(remoteRef) || refs.get('HEAD') || null
  base.remote_sha = remoteSha
  if (!base.local_sha || !remoteSha) return { ...base, status: 'unknown' }
  if (base.local_sha === remoteSha) return { ...base, status: 'synced' }
  // local tip exists anywhere on the remote → remote moved ahead of us.
  // (Conservative: local HEAD could sit on a non-default branch while the
  // default advanced — still "remote has canonical state we lack".)
  const remoteShas = new Set(refs.values())
  if (remoteShas.has(base.local_sha)) {
    return { ...base, status: 'remote-ahead' }
  }
  // local tip is not on the remote. One local merge-base call splits the
  // honest cases: remote tip ancestor of HEAD = pure unpushed work;
  // not-ancestor = genuine divergence; error (unfetched object) = unknown-ish.
  try {
    await git(['-C', localPath, 'merge-base', '--is-ancestor', remoteSha, 'HEAD'], undefined, 8000)
    return { ...base, status: 'local-ahead' }
  } catch (e: any) {
    // exit 1 = valid object, not an ancestor → diverged. exit 128 = remote
    // tip object not in local history at all → remote moved too → also
    // diverged (both sides have commits the other lacks). Anything else
    // (corrupt repo, weird failure) stays honestly unknown.
    return { ...base, status: (e?.code === 1 || e?.code === 128) ? 'diverged' : 'unknown' }
  }
}

// Refresh every declared repo with a local checkout. ls-remote is one
// subprocess per repo — pool them so ~60 repos don't serialize.
export async function refreshRemoteSync(): Promise<{ checked: number; remote_ahead: number; local_diverged: number; unknown: number }> {
  const ents = await loadEntityPaths()
  const gh: any = await githubRepos({}).catch(() => null)
  const ghRepos = gh?.repos || []
  const localRepos = await localGitRepos().catch(() => new Map())

  const byFullName = new Map<string, any>()
  const byNormName = new Map<string, any>()
  for (const r of ghRepos) {
    byFullName.set(r.full_name.toLowerCase(), r)
    const k = normRepoName(r.name)
    if (!byNormName.has(k)) byNormName.set(k, r)
  }

  const items: { entity_id: string; declared: string; ghRepo: any; localPath: string | null }[] = []
  const seen = new Set<string>()
  for (const e of ents) {
    if (e.remote_declared || !e.repos) continue
    for (const declared of Object.values(e.repos)) {
      if (typeof declared !== 'string' || !declared.trim()) continue
      const d = declared.trim()
      const key = `${e.id}|${declaredKey(d)}`
      if (seen.has(key)) continue
      seen.add(key)
      const dk = declaredKey(d)
      let ghRepo: any = null
      if (dk.includes('/')) {
        ghRepo = byFullName.get(dk)
          || byNormName.get(normRepoName(dk.split('/').pop()!))
          || null
      } else {
        ghRepo = byNormName.get(normRepoName(dk)) || null
      }
      const localPath = ghRepo ? localRepos.get(ghRepo.full_name.toLowerCase())?.path || null : null
      items.push({ entity_id: e.id, declared: d, ghRepo, localPath })
    }
  }

  const results: RepoCheck[] = items.map((it) => ({
    entity_id: it.entity_id, repo: it.declared, full_name: it.ghRepo?.full_name || null,
    local_path: it.localPath, remote_sha: null, local_sha: null,
    status: !it.ghRepo ? 'repo-not-found' : !it.localPath ? 'no-local-checkout' : 'unknown',
  }))
  const checkable = items.filter((it) => it.ghRepo && it.localPath)
  const POOL = 8
  for (let i = 0; i < checkable.length; i += POOL) {
    const batch = await Promise.all(checkable.slice(i, i + POOL).map((it) =>
      checkOne(it.entity_id, it.declared, it.ghRepo, it.localPath)))
    // replace the placeholder rows for this batch
    for (const r of batch) {
      const idx = results.findIndex((x) => x.entity_id === r.entity_id && x.repo === r.repo)
      if (idx >= 0) results[idx] = r
    }
  }

  const now = Date.now()
  const upsert = db.prepare(`INSERT INTO entity_remote_sync(entity_id,repo,remote_sha,local_sha,status,remote_ref,checked_at)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(entity_id,repo) DO UPDATE SET remote_sha=excluded.remote_sha, local_sha=excluded.local_sha,
      status=excluded.status, remote_ref=excluded.remote_ref, checked_at=excluded.checked_at`)
  db.exec('BEGIN')
  try {
    const live = new Set<string>()
    for (const r of results) {
      live.add(`${r.entity_id}|${r.repo.toLowerCase()}`)
      upsert.run(r.entity_id, r.repo, r.remote_sha, r.local_sha, r.status, r.full_name, now)
    }
    // drop rows for entities/repos no longer declared or checked out
    const stale = db.prepare('SELECT entity_id, repo FROM entity_remote_sync').all() as any[]
    const del = db.prepare('DELETE FROM entity_remote_sync WHERE entity_id=? AND repo=?')
    for (const s of stale) {
      if (!live.has(`${s.entity_id}|${s.repo.toLowerCase()}`)) del.run(s.entity_id, s.repo)
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }

  return {
    checked: results.length,
    synced: results.filter((r) => r.status === 'synced').length,
    remote_ahead: results.filter((r) => r.status === 'remote-ahead').length,
    local_ahead: results.filter((r) => r.status === 'local-ahead').length,
    diverged: results.filter((r) => r.status === 'diverged').length,
    no_local_checkout: results.filter((r) => r.status === 'no-local-checkout').length,
    repo_not_found: results.filter((r) => r.status === 'repo-not-found').length,
    unknown: results.filter((r) => r.status === 'unknown').length,
  }
}

export interface RemoteRollup {
  status: string
  repo: string | null
  checked_at: number | null
  repos: { repo: string; status: string }[]
}

const STATUS_RANK: Record<string, number> = {
  'remote-ahead': 6, diverged: 5, 'local-ahead': 4, unknown: 3,
  'no-local-checkout': 2, 'repo-not-found': 1, synced: 0,
}

// Worst-status rollup per entity — what the drift verdict and HUD read.
// Cached briefly; the table only changes on refresh anyway.
let _rollupCache: { at: number; map: Map<string, RemoteRollup> } | null = null

export function remoteSyncRollup(): Map<string, RemoteRollup> {
  if (_rollupCache && Date.now() - _rollupCache.at < 30_000) return _rollupCache.map
  const rows = db.prepare('SELECT * FROM entity_remote_sync').all() as any[]
  const map = new Map<string, RemoteRollup & { _rank: number }>()
  for (const r of rows) {
    const cur = map.get(r.entity_id)
    const rank = STATUS_RANK[r.status] ?? 0
    if (!cur || rank > cur._rank) {
      map.set(r.entity_id, {
        status: r.status, repo: r.repo, checked_at: r.checked_at,
        repos: cur ? [...cur.repos, { repo: r.repo, status: r.status }] : [{ repo: r.repo, status: r.status }],
        _rank: rank,
      })
    } else {
      cur.repos.push({ repo: r.repo, status: r.status })
    }
  }
  const out = new Map<string, RemoteRollup>()
  for (const [k, v] of map) { const { _rank, ...rest } = v as any; out.set(k, rest) }
  _rollupCache = { at: Date.now(), map: out }
  return out
}
