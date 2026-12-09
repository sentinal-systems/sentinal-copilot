// Proposal auto-emission — turns detected estate gaps into VALID
// sentinal-ops proposal files dropped in proposals/inbox/. Nothing
// self-merges: the operator gate (Invoke-ProposalCheck.ps1 -Apply)
// stays the only path into the registry. This is the Patch Bay
// pattern applied automatically — copilot proposes, human disposes.

import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config, db, estateRoots } from './db.ts'

const here = resolve(fileURLToPath(import.meta.url), '..', '..')
const OPS = resolve(here, '..', 'sentinal-ops')
const INBOX = resolve(OPS, 'proposals', 'inbox')
const REGISTRY = resolve(OPS, 'registry')

const ENABLED = (config as any).auto_propose !== false
const MAX_PER_FILE = 15
const MAX_FILES_PER_RUN = 3
// operator-curated: dir/repo names that should never be proposed
// (rejected non-projects, noise folders, deliberate exclusions)
const IGNORES = new Set((((config as any).proposal_ignores) || []).map((s: any) => String(s).toLowerCase()))
export const isIgnored = (name: string) => IGNORES.has(String(name).toLowerCase()) || IGNORES.has(slug(name))

export const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'repo'

const parseJsonBom = (s: string) => JSON.parse(s.replace(/^﻿/, ''))

// Everything the registry or an existing proposal already claims —
// entity ids, declared repo names, and add-entity ids in flight.
async function claimedEntities(): Promise<Set<string>> {
  const claimed = new Set<string>()
  try {
    for (const f of await readdir(REGISTRY)) {
      if (!f.endsWith('.json')) continue
      try {
        const arr = parseJsonBom(await readFile(resolve(REGISTRY, f), 'utf8'))
        for (const e of arr) {
          if (e?.id) claimed.add(String(e.id).toLowerCase())
          for (const v of Object.values(e?.repos || {})) {
            if (typeof v === 'string' && v.trim()) claimed.add(v.trim().toLowerCase())
          }
        }
      } catch { /* skip malformed */ }
    }
  } catch { /* registry absent */ }
  try {
    for (const f of await readdir(INBOX)) {
      if (!f.endsWith('.json')) continue
      try {
        const p = parseJsonBom(await readFile(resolve(INBOX, f), 'utf8'))
        for (const a of p.actions || []) {
          if (a?.type === 'add-entity' && a.entity?.id) claimed.add(String(a.entity.id).toLowerCase())
          if (a?.type === 'add-entity') {
            for (const v of Object.values(a.entity?.repos || {})) {
              if (typeof v === 'string' && v.trim()) claimed.add(v.trim().toLowerCase())
            }
          }
        }
      } catch { /* skip malformed proposal */ }
    }
  } catch { /* inbox absent */ }
  return claimed
}

function entityFor(repo: any, taken: Set<string>): any | null {
  const repoName = String(repo.name || repo.full_name?.split('/').pop() || '')
  if (!repoName) return null
  let id = slug(repoName)
  if (taken.has(id)) {
    const owner = slug(String(repo.owner || 'remote'))
    id = `${id}-${owner}`
    if (taken.has(id)) return null
  }
  const priv = !!repo.private
  const pushed = repo.pushed_at ? new Date(repo.pushed_at).toISOString().slice(0, 10) : 'unknown'
  const desc = repo.description ? ` — ${String(repo.description).slice(0, 80)}` : ''
  const e: any = {
    id,
    name: repoName,
    lane: priv ? 'private-rd' : 'r-d',
    cluster: null,
    state: 'spike',
    maturity: 1,
    summary: `Remote-only GitHub repo (${repo.full_name}, ${priv ? 'private' : 'public'}, last push ${pushed})${desc}. No local checkout; contents unverified. Discovered by sentinal-copilot estate scan.`,
    local_path: repo.local_path || null,
    repos: { dev: repoName, public: null, sdk: null },
    contracts_out: [],
    contracts_in: [],
    claims: {},
    version: null,
    releases: [],
    priority: 3,
    artifacts: [],
    next_gate: 'Operator triage: adopt, archive, or link to an existing entity.',
    doctrine_notes: [],
    parent: null,
  }
  if (priv) e.public = false
  taken.add(id)
  taken.add(repoName.toLowerCase())
  return e
}

// gaps: rows from githubRepos() — {full_name, private, local_checkout,
// entity_id, pushed_at, html_url, name?, owner?, local_path?}
export async function emitGapProposals(gaps: any[]): Promise<{ files: number; entities: number }> {
  if (!ENABLED || !gaps?.length) return { files: 0, entities: 0 }
  const claimed = await claimedEntities()
  const taken = new Set(claimed)
  const fresh = gaps.filter((g: any) => {
    const name = String(g.name || g.full_name?.split('/').pop() || '')
    return name && !isIgnored(name) && !claimed.has(name.toLowerCase()) && g.entity_id == null
  })
  if (!fresh.length) return { files: 0, entities: 0 }

  const today = new Date().toISOString().slice(0, 10)
  let files = 0, entities = 0
  for (let chunk = 0; chunk < fresh.length && files < MAX_FILES_PER_RUN; chunk += MAX_PER_FILE) {
    const slice = fresh.slice(chunk, chunk + MAX_PER_FILE)
    const actions: any[] = []
    for (const g of slice) {
      const e = entityFor(g, taken)
      if (e) actions.push({ type: 'add-entity', entity: e })
    }
    if (!actions.length) continue
    const proposal = {
      proposer: 'agent:sentinal-copilot',
      date: today,
      rationale: `${actions.length} GitHub repos found by estate scan with no registry entity${slice.some((g: any) => g.local_checkout) ? ' (some have local checkouts)' : ' (remote-only)'}. Registered as spike entities for operator triage; nothing self-merges.`,
      actions,
    }
    await mkdir(INBOX, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const fname = `${today}-copilot-gaps-${stamp}-${files}.json`
    await writeFile(resolve(INBOX, fname), JSON.stringify(proposal, null, 2) + '\n', 'utf8')
    files++
    entities += actions.length
  }
  return { files, entities }
}

// Local project dirs in the estate roots that no entity claims —
// this is the auto-propagation path for NEW projects: a folder appears,
// next proactive run proposes it as a spike entity, operator merges,
// and atlas/index/embedder pick it up with no further wiring.
export async function emitLocalGapProposals(): Promise<{ files: number; entities: number }> {
  if (!ENABLED) return { files: 0, entities: 0 }
  const { loadEntityPaths } = await import('./indexer.ts')
  const ents = await loadEntityPaths().catch(() => [])
  const entPaths = ents.map((e: any) => String(e.path || '').replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase()).filter(Boolean)
  const claimed = await claimedEntities()

  const isClaimed = (dirLc: string) =>
    entPaths.some((p) => dirLc === p || dirLc.startsWith(p + '\\') || p.startsWith(dirLc + '\\'))

  const candidates: { id: string; path: string; files: number }[] = []
  const skip = new Set(['node_modules', '.git', '$recycle.bin', 'system volume information', '_archive'])
  for (const root of estateRoots.roots || []) {
    let dirs: any[] = []
    try { dirs = await readdir(root.path, { withFileTypes: true }) } catch { continue }
    for (const d of dirs) {
      if (!d.isDirectory() || d.name.startsWith('.') || skip.has(d.name.toLowerCase()) || isIgnored(d.name)) continue
      const full = resolve(root.path, d.name)
      const lc = full.replace(/\//g, '\\').toLowerCase()
      if (isClaimed(lc) || claimed.has(slug(d.name))) continue
      const n = (db.prepare(`SELECT COUNT(*) n FROM estate_files WHERE path LIKE ?`).get(full + '\\%') as any)?.n ?? 0
      if (n === 0) continue // empty husks aren't projects
      candidates.push({ id: slug(d.name), path: full, files: n })
      if (candidates.length >= MAX_PER_FILE * MAX_FILES_PER_RUN) break
    }
    if (candidates.length >= MAX_PER_FILE * MAX_FILES_PER_RUN) break
  }
  if (!candidates.length) return { files: 0, entities: 0 }

  const today = new Date().toISOString().slice(0, 10)
  let files = 0, entities = 0
  for (let chunk = 0; chunk < candidates.length && files < MAX_FILES_PER_RUN; chunk += MAX_PER_FILE) {
    const slice = candidates.slice(chunk, chunk + MAX_PER_FILE)
    const actions = slice.map((c) => ({
      type: 'add-entity',
      entity: {
        id: c.id, name: c.id, lane: 'r-d', cluster: null, state: 'spike', maturity: 1,
        summary: `Unregistered local project directory (${c.path}) — ${c.files.toLocaleString()} indexed files, no registry entity. Discovered by sentinal-copilot estate scan; contents unverified.`,
        local_path: c.path,
        repos: { dev: null, public: null, sdk: null },
        contracts_out: [], contracts_in: [], claims: {}, version: null, releases: [],
        priority: 3, artifacts: [],
        next_gate: 'Operator triage: adopt as entity, merge into existing, or ignore (proposal can be left unmerged).',
        doctrine_notes: [], parent: null,
      },
    }))
    const proposal = {
      proposer: 'agent:sentinal-copilot',
      date: today,
      rationale: `${actions.length} local directories in estate roots have indexed files but no registry entity. Registered as spike entities for operator triage; nothing self-merges.`,
      actions,
    }
    await mkdir(INBOX, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    await writeFile(resolve(INBOX, `${today}-copilot-local-gaps-${stamp}-${files}.json`), JSON.stringify(proposal, null, 2) + '\n', 'utf8')
    files++
    entities += actions.length
    // mark claimed so subsequent runs don't re-propose the same dirs
    for (const c of slice) claimed.add(c.id)
  }
  return { files, entities }
}
