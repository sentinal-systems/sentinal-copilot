// Mirror publisher — the VPS/client sync channel. copilot.db state that
// can't ride git any other way (proactive findings) is exported to
// sentinal-ops/mirror/findings.json; journal shards and mirror output
// are then committed + pushed so any device hydrates by `git pull`.
// The VPS serves the repo read-only; clients ingest locally. Snapshot,
// not sync — write-back stays per-author journal shards.
//
// Gates (per ops review):
//  - hash-diff: findings.json only rewrites when the OPEN findings set
//    changes — seen_count/last_seen churn doesn't fill git history
//  - rebase-safe push: pull --rebase --autostash first, tight timeouts,
//    non-fatal — a phone-side journal append can't wedge the tick
//  - staged paths only: mirror/ + journal/, never unrelated dirty state

import { execFile, execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { db, ROOT, config } from './db.ts'

const OPS_DIR = resolve(ROOT, '..', 'sentinal-ops')
const MIRROR_DIR = resolve(OPS_DIR, 'mirror')
const STATE_FILE = resolve(MIRROR_DIR, 'findings.json')
const STATE_HASH_FILE = resolve(MIRROR_DIR, '.findings.hash')
const GIT_TIMEOUT = 60_000

const BUILD = (() => {
  try {
    return execSync('git rev-parse HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch { return 'unknown' }
})()

interface GitResult { code: number; out: string }
function git(args: string[]): Promise<GitResult> {
  return new Promise((res) => {
    execFile('git', ['-C', OPS_DIR, ...args], { timeout: GIT_TIMEOUT }, (e, stdout, stderr) => {
      const code = e ? (typeof e.code === 'number' ? e.code : 1) : 0
      res({ code, out: String(stdout || '') + String(stderr || '') })
    })
  })
}

// Canonical open-findings list — stable ordering, volatile fields kept
// (they're part of state) but hashed so identical sets don't rewrite.
function openFindings(): any[] {
  return db.prepare(
    `SELECT kind, signature, summary, first_seen, last_seen, seen_count
     FROM proactive_findings WHERE resolved=0 ORDER BY kind, signature`
  ).all() as any[]
}

export function exportFindings(): { changed: boolean; count: number } {
  const findings = openFindings()
  const hash = createHash('sha256').update(JSON.stringify(findings)).digest('hex')
  mkdirSync(MIRROR_DIR, { recursive: true })
  const prev = existsSync(STATE_HASH_FILE) ? readFileSync(STATE_HASH_FILE, 'utf8').trim() : null
  if (prev === hash && existsSync(STATE_FILE)) return { changed: false, count: findings.length }
  const payload = {
    generated_at: new Date().toISOString(),
    build: BUILD,
    host: hostname(),
    findings,
  }
  writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2) + '\n')
  writeFileSync(STATE_HASH_FILE, hash)
  return { changed: true, count: findings.length }
}

// --- hydrate (secondary nodes) ---
// Pull-side counterpart: read mirror/findings.json from the local
// sentinal-ops checkout (fresh after `git pull`) into copilot.db so
// /ops/proactive and memory.recall see the PRIMARY's findings. Rows are
// stamped detail.source='mirror'; mirror rows absent from the latest
// snapshot resolve, so the feed tracks upstream truth.
export function hydrateFindings(): { imported: number; resolved: number } {
  if (!existsSync(STATE_FILE)) return { imported: 0, resolved: 0 }
  let payload: any
  try { payload = JSON.parse(readFileSync(STATE_FILE, 'utf8')) } catch { return { imported: 0, resolved: 0 } }
  const findings = Array.isArray(payload.findings) ? payload.findings : []
  const now = Date.now()
  const sel = db.prepare('SELECT id FROM proactive_findings WHERE kind=? AND signature=?')
  const upd = db.prepare('UPDATE proactive_findings SET summary=?, last_seen=?, seen_count=?, resolved=0 WHERE id=?')
  const ins = db.prepare('INSERT INTO proactive_findings(kind,signature,summary,detail_json,first_seen,last_seen,seen_count,resolved) VALUES(?,?,?,?,?,?,?,0)')
  const live = new Set<string>()
  let imported = 0
  for (const f of findings) {
    if (!f || !f.kind || !f.signature) continue
    live.add(`${f.kind}|${f.signature}`)
    const row = sel.get(f.kind, f.signature) as any
    if (row) {
      upd.run(String(f.summary || ''), Number(f.last_seen) || now, Number(f.seen_count) || 1, row.id)
    } else {
      ins.run(f.kind, f.signature, String(f.summary || ''), JSON.stringify({ source: 'mirror' }),
        Number(f.first_seen) || now, Number(f.last_seen) || now, Number(f.seen_count) || 1)
    }
    imported++
  }
  const stale = db.prepare(
    `SELECT id, kind, signature FROM proactive_findings
     WHERE resolved=0 AND detail_json LIKE '%"source":"mirror"%'`).all() as any[]
  let resolved = 0
  for (const s of stale) {
    if (!live.has(`${s.kind}|${s.signature}`)) {
      db.prepare('UPDATE proactive_findings SET resolved=1 WHERE id=?').run(s.id)
      resolved++
    }
  }
  return { imported, resolved }
}

export interface MirrorResult {
  exported: boolean
  committed: boolean
  pushed: boolean
  error?: string
}

export async function publishMirror(): Promise<MirrorResult> {
  const out: MirrorResult = { exported: false, committed: false, pushed: false }
  if ((config as any).mirror_publish === false || (config as any).node_role === 'secondary') {
    return { ...out, error: 'mirror publish disabled on this node' }
  }
  if (!existsSync(resolve(OPS_DIR, '.git'))) return { ...out, error: 'no sentinal-ops checkout' }

  const ex = exportFindings()

  // usage snapshot → mirror/usage.json. Volatile today/7d counters are
  // dropped so the file only changes on real activity — git's own diff
  // then decides whether this tick produces a commit at all.
  const usage = await import('./handlers.ts').then((h) => h.usageStats()).catch(() => null)
  if (usage) {
    const { audit_rows_today, audit_rows_7d, ...stable } = usage as any
    writeFileSync(resolve(MIRROR_DIR, 'usage.json'),
      JSON.stringify({ generated_at: new Date().toISOString(), ...stable }, null, 2) + '\n')
  }
  out.exported = ex.changed

  // stage only mirror + journal — proposals inbox and other dirty state
  // belong to their own commit flows
  await git(['add', '--', 'mirror/', 'journal/'])
  const staged = await git(['diff', '--cached', '--name-only'])
  if (staged.code !== 0) return { ...out, error: `git diff: ${staged.out.slice(0, 200)}` }
  const changedFiles = staged.out.split('\n').map((s) => s.trim()).filter(Boolean)
  const hasChanges = changedFiles.length > 0

  // unpushed commits ahead of upstream? retry the push even without new changes
  let ahead = 0
  if (!hasChanges) {
    const ab = await git(['rev-list', '--count', '@{u}..HEAD'])
    if (ab.code === 0) ahead = parseInt(ab.out.trim(), 10) || 0
  }

  if (hasChanges) {
    const c = await git(['commit', '-m', `copilot mirror: findings snapshot + journal (${ex.count} open)`])
    if (c.code !== 0) return { ...out, error: `git commit: ${c.out.slice(0, 200)}` }
    out.committed = true
  }
  if (!hasChanges && ahead === 0) return out

  // Two-remote sync: origin's pushurls hit github AND the VPS, whose cron
  // writes independently — they diverge regularly. For each remote tip we
  // don't contain, MERGE it (fast-forwards when strictly ahead, merge
  // commit only on real divergence). Never rebase remote tips in: rebase
  // rewrites SHAs, which permanently wedges the OTHER remote's push —
  // that was the non-fast-forward loop observed live.
  // Conflicts are expected only in generated mirror/ files — ours (the
  // newest export) wins. Any other conflict aborts honestly.
  const syncRemotes = async (): Promise<string | null> => {
    await git(['fetch', 'origin'])
    await git(['fetch', 'vps'])
    for (const ref of ['origin/main', 'vps/main']) {
      const behind = await git(['rev-list', '--count', `HEAD..${ref}`])
      if (behind.code !== 0 || (parseInt(behind.out.trim(), 10) || 0) === 0) continue
      const mg = await git(['merge', '--no-edit', '--autostash', ref])
      if (mg.code === 0) continue
      const st = await git(['status', '--porcelain'])
      const conflicts = st.out.split('\n').filter((l) => /^(UU|AA|DD|AU|UA|DU|UD) /.test(l))
      const generatedOnly = conflicts.length > 0 && conflicts.every((l) => l.slice(3).startsWith('mirror/'))
      if (generatedOnly) {
        await git(['checkout', '--ours', '--', 'mirror/'])
        await git(['add', '--', 'mirror/'])
        const c = await git(['commit', '--no-edit'])
        if (c.code !== 0) {
          await git(['merge', '--abort'])
          return `merge ${ref} commit: ${c.out.slice(0, 150)}`
        }
        continue
      }
      await git(['merge', '--abort'])
      return `merge ${ref} conflicts: ${conflicts.map((l) => l.slice(3).trim()).join(', ').slice(0, 150) || mg.out.slice(0, 150)}`
    }
    return null
  }

  const syncErr = await syncRemotes()
  if (syncErr) return { ...out, error: syncErr }
  const push = await git(['push'])
  if (push.code !== 0) return { ...out, error: `git push: ${push.out.slice(0, 200)}` }
  out.pushed = true

  // mirror/usage/journal content changed → rebuild dist-ops-web so the
  // VPS actually serves it (ops-sync also republishes, but only ~daily —
  // mirror freshness shouldn't wait for it). Rebase-safe like the main push.
  if (ex.changed || changedFiles.length > 0) {
    const pub = await new Promise<GitResult>((res) => {
      execFile('node', ['web/publish.mjs'], { cwd: OPS_DIR, timeout: GIT_TIMEOUT },
        (e, so, se) => res({ code: e ? 1 : 0, out: String(so || '') + String(se || '') }))
    })
    if (pub.code === 0) {
      await git(['add', '--', 'web/dist-ops-web'])
      const d2 = await git(['diff', '--cached', '--name-only'])
      if (d2.out.trim()) {
        await git(['commit', '-m', 'ops-web: republish mirror bundle (findings + journal + usage)'])
        const err2 = await syncRemotes()
        if (err2) return { ...out, pushed: out.pushed, error: err2 }
        await git(['push'])
      }
    }
  }
  return out
}
