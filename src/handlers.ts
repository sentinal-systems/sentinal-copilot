// Deterministic tool handlers — the only code allowed to touch the system.
// LLM output never reaches this layer unvalidated.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { open, rename, mkdir, stat } from 'node:fs/promises'
import { dirname, resolve, sep, basename } from 'node:path'
import { config, db } from './db.ts'
import { findFiles } from './indexer.ts'
import { ollamaStatus } from './ollama.ts'

const execFileP = promisify(execFile)
const ALLOWED_ROOTS: string[] = config.allowed_roots
const LIM = config.limits

export function assertAllowedPath(p: string): string {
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
  const maxRepos = Math.min(args.max_repos || 60, 200)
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
  const dirty = repos.filter((r) => r.dirty > 0)
  return {
    repos_scanned: scanned,
    repos_checked: repos.length,
    dirty_count: dirty.length,
    clean_count: repos.length - dirty.length,
    dirty_repos: dirty,
  }
}

// --- builtin:estateFind (T0) ---
export async function estateFind(args: { q: string; root_alias?: string; ext?: string; limit?: number }) {
  const q = String(args.q || '').trim()
  if (!q) throw new Error('q required')
  const rows = findFiles(q, { root_alias: args.root_alias, ext: args.ext, limit: args.limit || 20 })
  return { query: q, count: rows.length, results: rows }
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

// --- builtin:copilotStatus (T0) ---
export async function copilotStatus() {
  const { ollamaStatus } = await import('./ollama.ts')
  const { indexStats } = await import('./indexer.ts')
  const { config } = await import('./db.ts')
  return { airgap: config.airgap, ollama: await ollamaStatus(), index: indexStats() }
}

// --- builtin:estateMoveFile (T1 — executed only via approval resolution) ---
export async function estateMoveFile(args: { src: string; dst: string }) {
  const src = assertAllowedPath(args.src)
  const dst = assertAllowedPath(args.dst)
  if (src === dst) throw new Error('src and dst identical')
  await mkdir(dirname(dst), { recursive: true })
  await rename(src, dst)
  return { moved: true, src, dst, bytes: (await stat(dst)).size }
}
