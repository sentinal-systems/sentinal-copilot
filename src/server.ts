// Sentinal Copilot — HTTP surface.
// GET  /                     operator HUD (public/index.html)
// GET  /health /status /tools /audit /approvals /estate/search /estate/stats
// POST /tool/:name           direct deterministic exec (no LLM)
// POST /dispatch             router loop
// POST /approvals/:id/resolve
// POST /config/airgap
// POST /estate/reindex

import { createServer } from 'node:http'
import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { db, config } from './db.ts'
import { loadManifests, tools, getTool, executeTool, setAirgap, restoreAirgap } from './tools.ts'
import { dispatch } from './dispatch.ts'
import { ollamaStatus, warmModels } from './ollama.ts'
import { findFiles, indexStats, reindex, loadEntityPaths, filesUnderPath, childrenUnderPath } from './indexer.ts'
import { driftVerdict } from './drift.ts'
import { startEmbedder, embedderStatus, semanticSearch } from './embedder.ts'
import { startProactive, proactiveFindings, proactiveStatus } from './proactive.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
// COPILOT_PORT/COPILOT_TEST: the degrade harness spawns isolated instances —
// test ports, throwaway DBs, and NO background jobs (proactive would git-push
// the mirror; warmup would hammer a dead ollama for 3×3min timeouts).
const PORT: number = Number(process.env.COPILOT_PORT || config.port)
const IS_TEST = process.env.COPILOT_TEST === '1'

restoreAirgap()
loadManifests()

if (!IS_TEST) {
  // semantic embedder — background, low priority; no-op if model missing
  import('./embedder.ts').then(async ({ startEmbedder }) => {
    const { modelAvailable } = await import('./ollama.ts')
    if (await modelAvailable(config.models.embed || 'nomic-embed-text')) startEmbedder()
  }).catch(() => { /* embedder optional */ })
  startProactive()
  // warm role models into VRAM at boot — fire-and-forget, keep_alive lets
  // them decay after the idle window rather than starting fully cold
  void warmModels().catch(() => {})

  // hydrate mirror findings on boot (secondary nodes get the primary's
  // proactive state; harmless no-op on the primary — same data)
  import('./mirror.ts').then((m) => {
    const r = m.hydrateFindings()
    if (r.imported || r.resolved) console.log(`[mirror] hydrated ${r.imported} findings, resolved ${r.resolved}`)
  }).catch(() => { /* mirror optional */ })

  // publish current state on boot too — launching the copilot IS a sync
  // event, don't make remote viewers wait for the next hourly tick
  setTimeout(() => {
    import('./mirror.ts').then((m) => m.publishMirror())
      .then((r) => { if (r.pushed || r.committed) console.log('[mirror] boot publish:', JSON.stringify(r)) })
      .catch(() => {})
  }, 10_000)
}

const startedAt = Date.now()
// build stamp: HEAD sha at daemon start — Start-Copilot.ps1 compares it to
// `git rev-parse HEAD` and restarts the daemon when the checkout moved on
const BUILD = (() => {
  try { return execSync('git rev-parse HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() }
  catch { return 'unknown' }
})()
let reindexRunning = false
let _lensCache: { at: number; data: any } | null = null

// Per-entity ops signals for the HUD ops lens: queue rank, doctrine
// findings (dirty trees, violations), and remote-only GitHub repos.
async function opsLens() {
  if (_lensCache && Date.now() - _lensCache.at < 5 * 60_000) return _lensCache.data
  const opsDir = resolve(root, '..', 'sentinal-ops')
  const queue = readJsonBom(resolve(opsDir, 'queue.json'), { queue: [] })
  const status = readJsonBom(resolve(opsDir, 'status', 'status.json'), { findings: [] })
  const qmap = new Map<string, any>()
  for (const q of queue.queue || []) if (q.entity && q.state !== 'done') qmap.set(q.entity, q)
  const fmap = new Map<string, any[]>()
  for (const f of status.findings || []) {
    if (!f.entity) continue
    const list = fmap.get(f.entity) || []
    list.push({ level: f.level, msg: f.msg, rule: f.rule })
    fmap.set(f.entity, list)
  }
  const LEVEL_RANK: Record<string, number> = { note: 1, warning: 2, violation: 3, error: 3 }
  const worst = (list: any[]) => list.reduce((m, f) => Math.max(m, LEVEL_RANK[f.level] || 0), 0)
  const gh = await executeTool('github.repos', {}).then((r: any) => r.result).catch(() => null)
  const remoteByEntity = new Map<string, number>()
  for (const r of gh?.repos || []) {
    if (r.entity_id && !r.local_checkout) remoteByEntity.set(r.entity_id, (remoteByEntity.get(r.entity_id) || 0) + 1)
  }
  const entities: Record<string, any> = {}
  const allIds = new Set([...qmap.keys(), ...fmap.keys(), ...remoteByEntity.keys()])
  for (const id of allIds) {
    const fs2 = fmap.get(id) || []
    entities[id] = {
      queue: qmap.get(id) ? { rank: qmap.get(id).rank, state: qmap.get(id).state, item: qmap.get(id).item } : null,
      findings: fs2.slice(0, 5),
      worst_finding: worst(fs2),
      remote_repos: remoteByEntity.get(id) || 0,
    }
  }
  const data = { generated_at: new Date().toISOString(), queue_open: queue.queue?.filter((q: any) => q.state !== 'done').length ?? null, entities }
  _lensCache = { at: Date.now(), data }
  return data
}

function readJsonBom(p: string, fb: any) {
  try { return JSON.parse(readFileSync(p, 'utf8').replace(/^﻿/, '')) } catch { return fb }
}

function json(res: any, code: number, obj: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(obj))
}

async function body(req: any): Promise<any> {
  let b = ''
  for await (const c of req) b += c
  try { return JSON.parse(b || '{}') } catch { return {} }
}

const server = createServer(async (req: any, res: any) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  const p = url.pathname
  try {
    // --- static HUD ---
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const f = resolve(root, 'public', 'index.html')
      if (existsSync(f)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end(readFileSync(f))
      }
    }

    if (req.method === 'GET' && p === '/health') {
      return json(res, 200, { ok: true, uptime_s: Math.round((Date.now() - startedAt) / 1000), airgap: config.airgap })
    }

    if (req.method === 'GET' && p === '/status') {
      const [ollama, approvals] = await Promise.all([
        ollamaStatus().catch((e) => ({ error: String(e) })),
        Promise.resolve((db.prepare('SELECT COUNT(*) n FROM pending_approvals WHERE resolved_at IS NULL').get() as any).n),
      ])
      return json(res, 200, { uptime_s: Math.round((Date.now() - startedAt) / 1000), airgap: config.airgap, build: BUILD, ollama, pending_approvals: approvals, index: indexStats() })
    }

    if (req.method === 'GET' && p === '/tools') {
      return json(res, 200, { tools: [...tools.values()].map((t) => ({ name: t.name, description: t.description, safety_tier: t.safety_tier, network: t.network === true, version: t.version, input_schema: t.input_schema })) })
    }

    if (req.method === 'GET' && p === '/audit') {
      const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200)
      return json(res, 200, { audit: db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) })
    }

    if (req.method === 'GET' && p === '/approvals') {
      const rows = db.prepare('SELECT * FROM pending_approvals ORDER BY id DESC LIMIT 100').all()
      return json(res, 200, { approvals: rows })
    }

    if (req.method === 'GET' && p === '/conversations') {
      const rows = db.prepare(`SELECT c.id, c.title, c.created,
        (SELECT COUNT(*) FROM messages m WHERE m.session=c.id) AS messages,
        (SELECT MAX(ts) FROM messages m WHERE m.session=c.id) AS last_active
        FROM conversations c ORDER BY last_active DESC LIMIT 50`).all()
      return json(res, 200, { conversations: rows })
    }

    if (req.method === 'GET' && p.startsWith('/conversations/')) {
      const sid = decodeURIComponent(p.slice('/conversations/'.length))
      const rows = db.prepare('SELECT id,role,content,ts FROM messages WHERE session=? ORDER BY id LIMIT 500').all(sid)
      return json(res, 200, { session: sid, messages: rows })
    }

    if (req.method === 'GET' && p === '/estate/search') {
      const q = url.searchParams.get('q') || ''
      const root_alias = url.searchParams.get('root_alias') || undefined
      const ext = url.searchParams.get('ext') || undefined
      const limit = Math.min(Number(url.searchParams.get('limit') || 20), 50)
      if (!q) return json(res, 400, { error: 'q required' })
      const entity = url.searchParams.get('entity') || undefined
      return json(res, 200, { results: findFiles(q, { root_alias, ext, entity, limit }) })
    }

    if (req.method === 'GET' && p === '/estate/entities') {
      const { loadEntityPaths, filesUnderPath } = await import('./indexer.ts')
      const { remoteSyncRollup } = await import('./remotesync.ts')
      const ents = await loadEntityPaths()
      const atlas = readJsonBom(resolve(root, '..', 'sentinal-ops-atlas', 'latest.json'), {})
      const atlasAt = atlas.generated_utc ? new Date(atlas.generated_utc).getTime() : 0
      const remoteMap = remoteSyncRollup()
      return json(res, 200, {
        entities: ents.map((e) => {
          const indexed = e.path ? filesUnderPath(e.path) : 0
          const rs = remoteMap.get(e.id)
          const v = e.path
            ? driftVerdict({ id: e.id, path: e.path, span: e.span, indexed_files: indexed, atlas_files: e.atlas_files ?? null, atlas_newest: e.atlas_newest ?? null, remote_status: rs?.status, remote_repo: rs?.repo }, atlasAt)
            : { verdict: 'remote-declared', why: 'deployments declared, no local home — coverage is remote' }
          return {
            id: e.id, name: e.name, path: e.path,
            indexed_files: indexed,
            atlas_files: e.atlas_files ?? null,
            atlas_bytes: e.atlas_bytes ?? null,
            atlas_newest: e.atlas_newest ?? null,
            drift_pct: e.atlas_files ? Math.round(((indexed - e.atlas_files) / e.atlas_files) * 100) : null,
            verdict: v.verdict, verdict_why: v.why ?? null,
            delivery: e.delivery ?? null, remote_declared: !!e.remote_declared,
            remote_sync: rs ? { status: rs.status, repo: rs.repo, checked_at: rs.checked_at, repos: rs.repos } : null,
          }
        }),
      })
    }

    if (req.method === 'GET' && p === '/ops/summary') {
      const ents = await loadEntityPaths()
      const status = readJsonBom(resolve(root, '..', 'sentinal-ops', 'status', 'status.json'), {})
      const atlas = readJsonBom(resolve(root, '..', 'sentinal-ops-atlas', 'latest.json'), {})
      const byState: Record<string, number> = {}, byLane: Record<string, number> = {}, byFile: Record<string, number> = {}
      for (const e of ents) {
        byState[e.state || '?'] = (byState[e.state || '?'] || 0) + 1
        byLane[e.lane || '?'] = (byLane[e.lane || '?'] || 0) + 1
        const f = (e.registry_file || '?').replace(/\.json$/, '')
        byFile[f] = (byFile[f] || 0) + 1
      }
      return json(res, 200, {
        entities: ents.length, by_state: byState, by_lane: byLane, by_registry_file: byFile,
        queue_open: status.queue_open ?? null, violations: status.violations ?? null,
        unverifiable: status.unverifiable ?? null, findings: (status.findings || []).length,
        status_generated: status.generated_utc ?? null,
        atlas_generated: atlas.generated_utc ?? null, atlas_entities: atlas.entities ?? null,
        atlas_files: atlas.total_files ?? null, atlas_bytes: atlas.total_bytes ?? null,
      })
    }

    if (req.method === 'GET' && p === '/ops/entities') {
      const { remoteSyncRollup } = await import('./remotesync.ts')
      const ents = await loadEntityPaths()
      const atlas = readJsonBom(resolve(root, '..', 'sentinal-ops-atlas', 'latest.json'), {})
      const atlasById = new Map((atlas.rows || []).map((r: any) => [r.id, r]))
      const atlasAt = atlas.generated_utc ? new Date(atlas.generated_utc).getTime() : 0
      const remoteMap = remoteSyncRollup()
      const state = url.searchParams.get('state') || ''
      const file = (url.searchParams.get('file') || '').replace(/\.json$/, '')
      const q = (url.searchParams.get('q') || '').toLowerCase()
      const rows = ents
        .filter((e) => (!state || e.state === state) && (!file || (e.registry_file || '').replace(/\.json$/, '') === file)
          && (!q || e.id.toLowerCase().includes(q) || (e.name || '').toLowerCase().includes(q)))
        .map((e) => {
          const at = atlasById.get(e.id)
          const af = at?.files ?? null
          const idx = e.path ? filesUnderPath(e.path) : 0
          const rs = remoteMap.get(e.id)
          const v = e.path
            ? driftVerdict({ id: e.id, path: e.path, span: e.span, indexed_files: idx, atlas_files: af, atlas_newest: at?.newest_utc ?? null, remote_status: rs?.status, remote_repo: rs?.repo }, atlasAt)
            : { verdict: 'remote-declared', why: 'deployments declared, no local home — coverage is remote' }
          return {
            id: e.id, name: e.name, state: e.state, lane: e.lane, maturity: e.maturity, class: e.class ?? null,
            cluster: e.cluster ?? null, next_gate: e.next_gate ?? null, repos: e.repos || null,
            delivery: e.delivery ?? null, remote_declared: !!e.remote_declared,
            remote_sync: rs ? { status: rs.status, repo: rs.repo, checked_at: rs.checked_at, repos: rs.repos } : null,
            registry_file: e.registry_file, path: e.path,
            indexed_files: idx, atlas_files: af, atlas_bytes: at?.bytes ?? null,
            drift_pct: af ? Math.round(((idx - af) / af) * 100) : null,
            verdict: v.verdict, verdict_why: v.why ?? null,
          }
        })
        .sort((a, b) => a.id.localeCompare(b.id))
      return json(res, 200, { count: rows.length, entities: rows })
    }

    if (req.method === 'GET' && p === '/estate/stats') {
      return json(res, 200, indexStats())
    }

    if (req.method === 'GET' && p === '/estate/progress') {
      const { getProgress } = await import('./indexer.ts')
      return json(res, 200, { progress: getProgress() })
    }

    if (req.method === 'GET' && p === '/estate/semantic') {
      const q = url.searchParams.get('q') || ''
      const limit = Math.min(Number(url.searchParams.get('limit') || 20), 50)
      if (!q) return json(res, 400, { error: 'q required' })
      try {
        return json(res, 200, await semanticSearch(q, limit))
      } catch (e) {
        return json(res, 200, { q, error: String(e), results: [] })
      }
    }

    if (req.method === 'GET' && p === '/estate/tree') {
      const dir = url.searchParams.get('path') || ''
      const limit = Math.min(Number(url.searchParams.get('limit') || 60), 200)
      if (!dir) return json(res, 400, { error: 'path required' })
      try {
        return json(res, 200, { path: dir, children: childrenUnderPath(dir, limit) })
      } catch (e) {
        return json(res, 400, { error: String(e) })
      }
    }

    if (req.method === 'GET' && p === '/estate/embed-status') {
      return json(res, 200, embedderStatus())
    }

    if (req.method === 'GET' && p === '/ops/lens') {
      return json(res, 200, await opsLens())
    }

    if (req.method === 'GET' && p === '/ops/usage') {
      const { usageStats } = await import('./handlers.ts')
      return json(res, 200, await usageStats())
    }

    if (req.method === 'GET' && p === '/ops/journal') {
      const { journalRecent, ingestJournal } = await import('./journal.ts')
      await ingestJournal()
      return json(res, 200, { entries: journalRecent(Math.min(Number(url.searchParams.get('limit') || 30), 200)) })
    }

    if (req.method === 'GET' && p === '/ops/proactive') {
      return json(res, 200, {
        status: proactiveStatus(),
        findings: proactiveFindings(Math.min(Number(url.searchParams.get('limit') || 20), 100), url.searchParams.get('all') === '1'),
      })
    }

    if (req.method === 'GET' && p === '/stt/status') {
      const { sttStatus } = await import('./stt.ts')
      return json(res, 200, sttStatus())
    }

    if (req.method === 'POST' && p === '/stt') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c)
      const buf = Buffer.concat(chunks)
      if (buf.length < 6400 || buf.length % 4 !== 0) return json(res, 400, { error: 'expected raw Float32 PCM, 16kHz mono' })
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      const pcm = new Float32Array(ab)
      try {
        const { transcribe } = await import('./stt.ts')
        return json(res, 200, await transcribe(pcm))
      } catch (e) {
        return json(res, 500, { error: String(e).slice(0, 300) })
      }
    }

    if (req.method === 'POST' && p === '/ops/proactive/run') {
      const { proactiveRun } = await import('./proactive.ts')
      return json(res, 200, await proactiveRun())
    }

    // secondary nodes: pull mirror/findings.json from the local
    // sentinal-ops checkout into copilot.db (run after `git pull`)
    if (req.method === 'POST' && p === '/mirror/hydrate') {
      const { hydrateFindings } = await import('./mirror.ts')
      return json(res, 200, hydrateFindings())
    }

    // --- POST endpoints ---
    if (req.method === 'POST' && p.startsWith('/tool/')) {
      const name = decodeURIComponent(p.slice(6))
      const bodyArgs = await body(req)
      const t0 = Date.now()
      try {
        // T1/T2 tools must never execute silently via the direct endpoint —
        // same approval gate as dispatch. `confirm:true` in the body is the
        // operator override (stripped before schema validation).
        const { confirm, ...toolArgs } = bodyArgs || {}
        const t = getTool(name)
        if (t && (t.safety_tier === 'T1' || t.safety_tier === 'T2') && confirm !== true) {
          const requestId = randomUUID()
          const ins = db.prepare('INSERT INTO pending_approvals(request_id,tool_name,args_json) VALUES(?,?,?)')
            .run(requestId, name, JSON.stringify(toolArgs))
          db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)')
            .run(requestId, 'direct', `/tool/${name}`, 'direct', '{}', name, t.safety_tier, 'pending_approval', Date.now() - t0)
          return json(res, 200, { ok: true, tool: name, needs_approval: { id: Number(ins.lastInsertRowid), tool: name, args: toolArgs }, latency_ms: Date.now() - t0 })
        }
        const result = await executeTool(name, toolArgs)
        return json(res, 200, { ok: true, tool: name, latency_ms: Date.now() - t0, result })
      } catch (e) {
        return json(res, 400, { ok: false, tool: name, error: String(e) })
      }
    }

    if (req.method === 'POST' && p === '/dispatch') {
      const b = await body(req)
      if (!b.prompt || typeof b.prompt !== 'string') return json(res, 400, { error: 'prompt required' })
      const out = await dispatch(b.prompt, { session: b.session, confirm: b.confirm === true, task: b.task === true })
      return json(res, out.ok || out.needs_approval ? 200 : 500, out)
    }

    if (req.method === 'POST' && p.startsWith('/approvals/') && p.endsWith('/resolve')) {
      const id = Number(p.split('/')[2])
      const b = await body(req)
      const row = db.prepare('SELECT * FROM pending_approvals WHERE id=?').get(id) as any
      if (!row) return json(res, 404, { error: 'approval not found' })
      // claim atomically BEFORE executing: slow tools (ops.sync ~20s) leave
      // resolved_at NULL during execution, so a naive check lets concurrent
      // resolves all pass and each writes a duplicate journal event
      const claim = db.prepare(`UPDATE pending_approvals SET resolved_at=datetime('now'), decision='resolving' WHERE id=? AND resolved_at IS NULL`).run(id)
      if (!claim.changes) return json(res, 409, { error: 'already resolved' })
      const decision = b.decision === 'approve' ? 'approve' : 'reject'
      let result: any = null
      let status = decision
      if (decision === 'approve') {
        try {
          result = await executeTool(row.tool_name, JSON.parse(row.args_json))
          status = 'approved_executed'
        } catch (e) {
          status = 'approved_error'
          result = { error: String(e) }
        }
      }
      db.prepare('UPDATE pending_approvals SET resolved_at=datetime(\'now\'), decision=?, result_json=? WHERE id=?')
        .run(status, JSON.stringify(result), id)
      // write the outcome back into the originating conversation so the
      // copilot knows whether its queued action actually ran
      const sess = (db.prepare('SELECT session FROM audit_log WHERE request_id=? ORDER BY id DESC LIMIT 1').get(row.request_id) as any)?.session
      if (sess) {
        const { sessionNote } = await import('./dispatch.ts')
        const bytes = Number(result?.bytes) || 0
        const size = bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1e3))}KB`
        const outcome = status === 'approved_executed'
          ? `executed — ${size} → ${result?.dst || 'done'}`
          : status === 'approved_error'
            ? `approved but errored — ${String(result?.error || '').slice(0, 120)}`
            : 'rejected by operator'
        sessionNote(sess, `Approval #${id} (${row.tool_name}) ${outcome}.`)
      }
      // curated journal event: approval resolution is a state transition
      // worth the shared record (approve/reject/execute/error)
      try {
        const { journalAppend } = await import('./journal.ts')
        const args = JSON.parse(row.args_json || '{}')
        const src = args.src || args.path || args.file || ''
        journalAppend('copilot', 'event',
          `approval #${id} (${row.tool_name}) ${status}` +
          (src ? ` — ${String(src).slice(-80)}` : '') +
          (status === 'approved_executed' && result?.dst ? ` → ${String(result.dst).slice(-80)}` : ''),
          { refs: [`approval:${id}`, row.tool_name] })
      } catch { /* journal write must never break resolution */ }
      return json(res, 200, { ok: true, id, decision: status, result })
    }

    if (req.method === 'POST' && p === '/config/airgap') {
      const b = await body(req)
      setAirgap(b.enabled === true)
      return json(res, 200, { ok: true, airgap: config.airgap })
    }

    if (req.method === 'POST' && p === '/estate/reindex') {
      if (reindexRunning) return json(res, 409, { error: 'reindex already running' })
      reindexRunning = true
      reindex((m) => console.log('[index]', m))
        .then(async (s) => {
          json(res, 200, { ok: true, stats: s })
          // shared clock: a reindex that actually changed files publishes the
          // mirror + ops bundle immediately — no waiting for the proactive tick.
          // zero-change scans stay silent (the common case).
          const delta = (s.added || 0) + (s.updated || 0) + (s.removed || 0)
          if (delta > 0) {
            const { publishMirror } = await import('./mirror.ts')
            await publishMirror().catch(() => {})
            const { opsSync } = await import('./handlers.ts')
            await opsSync().catch(() => {})
            console.log(`[index] delta ${delta} — mirror published + ops-sync fired`)
          }
        })
        .catch((e) => json(res, 500, { ok: false, error: String(e) }))
        .finally(() => { reindexRunning = false })
      return // response sent async
    }

    json(res, 404, { error: 'not found' })
  } catch (e) {
    json(res, 500, { error: String(e) })
  }
})

server.listen(PORT, config.host || '127.0.0.1', () => {
  console.log(`sentinal-copilot on http://${config.host || '127.0.0.1'}:${PORT} — ${tools.size} tools, airgap=${config.airgap}`)
})
