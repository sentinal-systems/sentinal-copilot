// Proactive ops loop — periodically runs the read-only estate checks and
// records findings so drift/gaps surface without being asked. Dedupes by
// signature: same finding set bumps seen_count instead of spamming rows.

import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { db, config } from './db.ts'
import { opsDigest, estateDrift, githubRepos } from './handlers.ts'
import { emitGapProposals, emitLocalGapProposals } from './proposals.ts'

const INTERVAL_MIN = Number((config as any).proactive_interval_min ?? 60)
let _timer: ReturnType<typeof setInterval> | null = null
let _lastRun: number | null = null
let _lastError: string | null = null

db.exec(`CREATE TABLE IF NOT EXISTS proactive_findings(
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  signature TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_json TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 1,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pf_kind ON proactive_findings(kind, resolved);
CREATE TABLE IF NOT EXISTS auto_staged(
  src TEXT PRIMARY KEY,
  approval_id INTEGER,
  staged_at INTEGER NOT NULL
);`)

interface Finding { kind: string; signature: string; summary: string; detail?: unknown }

async function collect(): Promise<Finding[]> {
  const out: Finding[] = []
  const now = Date.now()

  // 0. dependency honesty — ollama is the embedding/router backend; when it is
  // absent the system degrades silently (recall loses its vector channel, dispatch
  // falls back). s9.6: instruments must say when their own dependencies are missing.
  // TWO probes before crying wolf: a 2.5s probe starved by a Unity build is not
  // a dead service — single-sample instruments lie (maturity-gate lesson).
  // Process liveness splits the verdict: no ollama.exe = truly down (one
  // failed probe is enough); process alive but API stalled = load, needs
  // THREE probes across ~9s — boot warmup and embed batches legitimately
  // starve /api/tags for seconds at a time.
  const ollamaProbe = async () => {
    try {
      const r = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(5000) })
      return r.ok
    } catch { return false }
  }
  const ollamaProcAlive = () => {
    try {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq ollama.exe', '/NH'], { encoding: 'utf8' })
      return /ollama\.exe/i.test(out)
    } catch { return true } // can't determine — don't assume dead
  }
  if (!(await ollamaProbe())) {
    const alive = ollamaProcAlive()
    // process dead → one failed probe is proof. process alive but API
    // stalling → demand three failures across ~9s before crying wolf.
    let down = !alive
    for (let i = 1; alive && !down && i < 3; i++) {
      await new Promise((r) => setTimeout(r, 3000))
      if (await ollamaProbe()) break // recovered — any success clears it
      down = i === 2 // third consecutive failure
    }
    if (down) {
      out.push({
        kind: 'ollama-down',
        signature: 'ollama:unreachable',
        summary: 'ollama unreachable — recall degraded to FTS-only, dispatch/embeddings impaired. start the service or accept degraded cognition',
        detail: { host: 'http://127.0.0.1:11434', process_alive: alive },
      })
    }
  }

  // 0.5 hardware telemetry — the machine narrates its own pressure.
  // source: sentinal-ops/telemetry/latest.json (written by the hw monitor
  // agent on each node). SECURITY BOUNDARY: this data is admin-scope only —
  // process lists, utilisation and idle patterns are operational intelligence
  // (they reveal what runs, when the machine is busy, when the operator is
  // home). never rendered on public surfaces, never mirrored ungated.
  // s9.6 maturity: single samples lie — findings need sustained evidence.
  try {
    const { readFile } = await import('node:fs/promises')
    const { resolve, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const copilotRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const raw = await readFile(resolve(copilotRoot, '..', 'sentinal-ops', 'telemetry', 'latest.json'), 'utf8')
    const hw = JSON.parse(raw)
    const ageS = (Date.now() - (hw._ts_ms ?? 0)) / 1000
    if (hw._ts_ms && ageS < 300) {
      const cores: number[] = hw.lhm?.core_loads ?? hw.cores ?? []
      const hotCores = cores.filter((c: number) => c > 90).length
      if ((hw.ram_pct ?? 0) > 90) {
        out.push({
          kind: 'hw-ram-crit',
          signature: 'hw:ram-crit',
          summary: `ram at ${hw.ram_pct}% (${(hw.ram_used ?? 0).toFixed(1)}/${(hw.ram_total ?? 0).toFixed(1)}gb) — machine-critical territory, lockup risk. top offender: ${hw.top_procs?.[0]?.name ?? 'unknown'}`,
          detail: { ram_pct: hw.ram_pct, top: (hw.top_procs ?? []).slice(0, 3) },
        })
      }
      if ((hw.lhm?.cpu_max ?? 0) > 85) {
        out.push({
          kind: 'hw-thermal',
          signature: 'hw:thermal',
          summary: `cpu core max ${hw.lhm.cpu_max}C (avg ${hw.lhm.cpu_avg}C, ${hw.lhm.cpu_w}W) — thermal throttle territory on the stock block`,
          detail: { lhm: hw.lhm },
        })
      }
      if ((hw.disk_c_free ?? 999) < 20) {
        out.push({
          kind: 'hw-disk-low',
          signature: 'hw:disk-c-low',
          summary: `C: down to ${(hw.disk_c_free ?? 0).toFixed(0)}gb free — the working drive is not the archive, migration or cleanup owed`,
          detail: { disk_c_free: hw.disk_c_free },
        })
      }
    }
  } catch { /* telemetry absent or unparseable — no finding, no noise */ }

  // 1. estate drift — non-match verdicts are the interesting ones
  try {
    const d: any = await estateDrift({ limit: 122 })
    // scope-diff = divergence explained by the index ignore-set (Library/
    // node_modules/.git/build caches) — expected, not actionable. Excluded
    // from 'bad' so explained scope differences don't cry wolf; still visible
    // in the verdicts breakdown.
    const bad = (d.rows || []).filter((r: any) => !['match', 'no-atlas-data', 'scope-diff'].includes(r.verdict))
    if (bad.length) {
      // verdict histogram first — "9 diverge" means nothing without knowing
      // whether it's 9 missing-files or 9 explained scope-diffs
      const hist = bad.reduce((m: any, r: any) => { m[r.verdict] = (m[r.verdict] || 0) + 1; return m }, {})
      const histStr = Object.entries(hist).map(([v, n]) => `${n} ${v}`).join(', ')
      // worst offenders carry their reason, truncated — the feed should answer
      // "what and why" without opening detail_json
      const worst = bad.slice(0, 5).map((r: any) =>
        `${r.id}(${r.drift_pct}%,${r.verdict}${r.why ? ': ' + String(r.why).slice(0, 60) : ''})`).join(' ')
      out.push({
        kind: 'estate-drift',
        signature: 'drift:' + bad.map((r: any) => `${r.id}:${r.verdict}`).sort().join(','),
        summary: `${bad.length} entities diverge from atlas [${histStr}] — worst: ${worst}`,
        detail: { atlas_age_hours: d.atlas_age_hours, verdicts: d.verdicts, rows: bad.slice(0, 10) },
      })
    }
  } catch (e) { out.push({ kind: 'check-error', signature: 'err:drift:' + String(e).slice(0, 80), summary: 'estate.drift check failed: ' + String(e).slice(0, 120) }) }

  // 2. github estate gaps — remote repos the registry doesn't know
  try {
    const g: any = await githubRepos({})
    // gaps[] is the honest trigger — unregistered OR remote-without-
    // declared-home. remote-declared entities (deployments[], no local
    // checkout) are excluded upstream in githubRepos.
    const realGaps = (g.gaps || []).length
    if (realGaps > 0) {
      out.push({
        kind: 'github-gaps',
        signature: `gh:${g.unregistered}:${realGaps}`,
        summary: `github: ${g.unregistered} unregistered repos, ${realGaps} undeclared-remote of ${g.total}`,
        detail: { gaps: (g.gaps || []).slice(0, 40) },
      })
      // unregistered repos → proposal files in sentinal-ops inbox;
      // operator-gated merge, nothing self-applies
      const unreg = (g.repos || []).filter((r: any) => r.entity_id == null)
      const emitted = await emitGapProposals(unreg)
      if (emitted.files) {
        out.push({
          kind: 'proposal-emit',
          signature: 'emit:proposals',
          summary: `emitted ${emitted.entities} add-entity proposals across ${emitted.files} inbox file(s)`,
          detail: emitted,
        })
      }
    }
  } catch (e) { /* github credential may be absent — not an error worth recording every run */ }

  // 3. ops digest findings — doctrine violations / queue state
  try {
    const d: any = await opsDigest({})
    const findings = d.findings || []
    const open = d.queue_open ?? 0
    const violations = findings.filter((f: any) => f.level === 'violation' || f.level === 'error').length
    if (violations > 0 || open > 0) {
      out.push({
        kind: 'ops-digest',
        signature: `ops:${violations}:${open}:${findings.length}`,
        summary: `ops: ${violations} violations, ${open} queue items open, ${findings.length} findings`,
        detail: { findings_summary: d.findings_summary, findings: findings.slice(0, 20) },
      })
    }
  } catch (e) { out.push({ kind: 'check-error', signature: 'err:digest:' + String(e).slice(0, 80), summary: 'ops.digest check failed: ' + String(e).slice(0, 120) }) }

  return out
}

// --- hygiene auto-staging ---
// config.hygiene.rules: [{ext, older_than_days}] — matching index files
// get estate.move_file approvals queued (never executed). Rejections are
// remembered in auto_staged: a "no" is permanent for that path.
async function stageHygieneMoves(): Promise<number> {
  const h = (config as any).hygiene
  if (!h?.enabled || !Array.isArray(h.rules) || !h.rules.length) return 0
  const dstRoot = String(h.dst_root || 'D:\\Home Projects\\_archive')
  const maxPerRun = Math.min(Number(h.max_per_run) || 10, 25)
  const now = Date.now()
  let staged = 0
  for (const rule of h.rules) {
    if (staged >= maxPerRun) break
    const ext = String(rule.ext || '').toLowerCase()
    const days = Number(rule.older_than_days) || 30
    if (!ext.startsWith('.')) continue
    const cutoff = now - days * 86400_000
    const rows = db.prepare(
      `SELECT path FROM estate_files
       WHERE lower(ext)=? AND size_bytes>0 AND mtime_ms<? AND path NOT LIKE '%\\_archive\\%'
       ORDER BY mtime_ms ASC LIMIT ?`
    ).all(ext, cutoff, maxPerRun - staged + 50) as any[]
    for (const r of rows) {
      if (staged >= maxPerRun) break
      const src = r.path
      if (db.prepare('SELECT 1 FROM auto_staged WHERE src=?').get(src)) continue
      // mirror the source path under dst_root to avoid collisions
      const dst = dstRoot + src.replace(/^[A-Za-z]:/, '')
      const requestId = randomUUID()
      const ins = db.prepare('INSERT INTO pending_approvals(request_id,tool_name,args_json) VALUES(?,?,?)')
        .run(requestId, 'estate.move_file', JSON.stringify({ src, dst }))
      db.prepare('INSERT INTO auto_staged(src,approval_id,staged_at) VALUES(?,?,?)')
        .run(src, Number(ins.lastInsertRowid), now)
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(requestId, 'proactive', 'hygiene auto-stage', 'proactive', '{}', 'estate.move_file', 'T1', 'auto_staged', null)
      staged++
    }
  }
  return staged
}

export async function proactiveRun(): Promise<{ recorded: number; findings: number; staged?: number }> {
  // keep the file index fresh — drift verdicts are only meaningful if the
  // index isn't older than the atlas scan that produced them
  const { maybeReindex } = await import('./indexer.ts')
  const reindexResult = await maybeReindex().catch((e) => { _lastError = `reindex: ${String(e).slice(0, 200)}`; return 'error' as const })
  // ingest shared work journal (sentinal-ops/journal/) — idempotent
  const { ingestJournal, journalAppend } = await import('./journal.ts')
  await ingestJournal().catch(() => {})
  // remote-sync refresh — ls-remote per declared repo; drift verdicts read
  // the persisted rollup, so this must run BEFORE collect() sees them.
  const { refreshRemoteSync } = await import('./remotesync.ts')
  await refreshRemoteSync().then((r) => {
    if (r.remote_ahead || r.diverged || r.local_ahead) console.log(`[remotesync] ${r.remote_ahead} remote-ahead, ${r.diverged} diverged, ${r.local_ahead} local-ahead of ${r.checked} repos`)
  }).catch((e) => { _lastError = `remotesync: ${String(e).slice(0, 200)}` })
  const findings = await collect()
  const staged = await stageHygieneMoves().catch(() => 0)
  // unregistered local project dirs -> add-entity proposals (auto-propagation)
  const localEmitted = await emitLocalGapProposals().catch(() => ({ files: 0, entities: 0 }))
  if (localEmitted.files) findings.push({
    kind: 'proposal-emit',
    signature: 'emit:local-gaps',
    summary: `emitted ${localEmitted.entities} local-dir add-entity proposals across ${localEmitted.files} inbox file(s)`,
    detail: localEmitted,
  })
  const now = Date.now()
  const seenSigs = new Set<string>()
  const ins = db.prepare(`INSERT INTO proactive_findings(kind,signature,summary,detail_json,first_seen,last_seen,seen_count,resolved)
    VALUES(?,?,?,?,?,?,?,0)`)
  const bump = db.prepare(`UPDATE proactive_findings SET last_seen=?, seen_count=seen_count+1, summary=?, detail_json=? WHERE kind=? AND signature=? AND resolved=0`)
  const resolve = db.prepare(`UPDATE proactive_findings SET resolved=1 WHERE kind=? AND signature=? AND resolved=0`)
  const newFindings: Finding[] = []
  db.exec('BEGIN')
  try {
    for (const f of findings) {
      seenSigs.add(`${f.kind}|${f.signature}`)
      const sigHash = createHash('sha1').update(f.signature).digest('hex').slice(0, 16)
      const r = bump.run(now, f.summary, JSON.stringify(f.detail || null), f.kind, sigHash)
      if (!r.changes) { ins.run(f.kind, sigHash, f.summary, JSON.stringify(f.detail || null), now, now, 1); newFindings.push(f) }
    }
    // resolve open findings of these kinds whose signature no longer appears
    for (const kind of ['estate-drift', 'github-gaps', 'ops-digest', 'ollama-down']) {
      const open = db.prepare(`SELECT signature FROM proactive_findings WHERE kind=? AND resolved=0`).all(kind) as any[]
      for (const o of open) {
        const stillThere = findings.some((f) => f.kind === kind && createHash('sha1').update(f.signature).digest('hex').slice(0, 16) === o.signature)
        if (!stillThere) resolve.run(kind, o.signature)
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  // new findings + staged moves get a voice: a note into the standing
  // 'proactive' conversation, so "what have you noticed?" is answerable
  if (newFindings.length || staged) {
    const { sessionNote } = await import('./dispatch.ts')
    const parts: string[] = []
    if (newFindings.length) parts.push(`${newFindings.length} new finding(s): ` + newFindings.map((f) => f.summary).join(' · '))
    if (staged) parts.push(`staged ${staged} hygiene move approval(s) — awaiting your decision in the HUD`)
    sessionNote('proactive', `Proactive check: ${parts.join('. ')}.`)
    // curated journal write: first-seen finding classes are transitions
    // worth the shared record; routine re-observations are not
    if (newFindings.length) {
      journalAppend('copilot', 'event',
        `${newFindings.length} new finding(s) first seen: ` +
        newFindings.slice(0, 5).map((f) => `${f.kind}: ${f.summary.slice(0, 100)}`).join(' · ') +
        (newFindings.length > 5 ? ` · +${newFindings.length - 5} more` : ''),
        { refs: newFindings.slice(0, 5).map((f) => `finding:${f.signature.slice(0, 40)}`) })
    }
  }
  // publish snapshot to sentinal-ops git — the read-only mirror channel
  // every other device (VPS, PC2, phone) hydrates from. Non-fatal.
  const { publishMirror } = await import('./mirror.ts')
  const mir = await publishMirror().catch((e) => ({ error: String(e).slice(0, 200) }))
  if ((mir as any).error) _lastError = `mirror: ${(mir as any).error}`

  // index refreshed → the estate changed → atlas rescan + ops-web
  // republish + push, so the VPS mirror tracks reality ~daily without a
  // separate schedule. Runs after publishMirror so journal/mirror commits
  // are already in the tree the bundle picks up.
  let opsSyncResult: unknown = null
  if (reindexResult === 'ran') {
    const { opsSync } = await import('./handlers.ts')
    opsSyncResult = await opsSync().then((r: any) => r.output?.slice(-300) || 'ok').catch((e) => {
      _lastError = `ops-sync: ${String(e).slice(0, 200)}`
      return null
    })
  }
  _lastRun = now
  return { recorded: findings.length, findings: findings.length, staged, mirror: mir, ops_sync: opsSyncResult }
}

export function proactiveStatus() {
  return { interval_min: INTERVAL_MIN, last_run: _lastRun, last_error: _lastError, running: !!_timer }
}

export function proactiveFindings(limit = 20, includeResolved = false) {
  const rows = db.prepare(`SELECT * FROM proactive_findings ${includeResolved ? '' : 'WHERE resolved=0'} ORDER BY last_seen DESC LIMIT ?`).all(limit) as any[]
  return rows.map((r) => ({ ...r, detail: r.detail_json ? JSON.parse(r.detail_json) : null, detail_json: undefined }))
}

export function startProactive() {
  if (INTERVAL_MIN <= 0 || _timer) return
  const tick = async () => {
    try { await proactiveRun() } catch (e) { _lastError = String(e).slice(0, 300) }
  }
  void tick() // first run shortly after boot
  _timer = setInterval(tick, INTERVAL_MIN * 60_000)
  _timer.unref?.()
}
