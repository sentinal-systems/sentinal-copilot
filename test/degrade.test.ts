// Degrade-contract harness — DOCTRINE §4/§9.6 made executable.
// Spawns ISOLATED daemon instances (COPILOT_TEST=1: no proactive, no
// mirror push, no warmup) against throwaway DBs and dead dependencies,
// then asserts the two halves of honest degradation:
//   SURVIVAL  — no crash, no hang, response always arrives
//   HONESTY   — degraded state is EXPLICIT (reachable:false, error
//               fields), never an empty 200 pretending health
//
// Each test names the fault it injects. Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = join(root, 'src', 'server.ts')
const DEAD_OLLAMA = 'http://127.0.0.1:9' // discard port — connection refused, fast

interface TestServer { child: ChildProcess; port: number; dir: string; kill: () => Promise<void> }

// kill() must await process exit before rm — SQLite WAL handles stay locked
// briefly after SIGTERM on Windows and rmSync EPERMs on the open files.
async function reap(child: ChildProcess) {
  try { child.kill() } catch { /* already dead */ }
  if (child.exitCode === null) {
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      new Promise((r) => setTimeout(r, 5000)),
    ])
  }
}

async function spawnServer(opts: { port: number; env?: Record<string, string>; dbPath?: string | null }): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'copilot-degrade-'))
  const dbPath = opts.dbPath === null ? join(dir, 'no-such-dir', 'copilot.db') : (opts.dbPath || join(dir, 'copilot.db'))
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      COPILOT_TEST: '1',
      COPILOT_PORT: String(opts.port),
      OLLAMA_HOST: DEAD_OLLAMA,
      COPILOT_DB: dbPath,
      ...opts.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (d) => (stderr += d))
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {})
      throw new Error(`server exited early (${child.exitCode}):\n${stderr}`)
    }
    try {
      const r = await fetch(`http://127.0.0.1:${opts.port}/health`, { signal: AbortSignal.timeout(1000) })
      if (r.ok) {
        return {
          child, port: opts.port, dir,
          kill: async () => { await reap(child); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {}) },
        }
      }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250))
  }
  child.kill()
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {})
  throw new Error(`server did not come up on :${opts.port}\n${stderr}`)
}

const get = (port: number, p: string, timeoutMs = 30000) =>
  fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(timeoutMs) })

// --- fault: ollama backend dead -------------------------------------------

test('degrade: dead ollama — /status says reachable:false, not "0 models"', async (t) => {
  const srv = await spawnServer({ port: 18991 })
  t.after(() => srv.kill())
  const r = await get(srv.port, '/status')
  assert.equal(r.status, 200)
  const s = await r.json() as any
  // the contract: unreachable is EXPLICIT. installed:[] alone would be a lie —
  // it reads as "ollama running, nothing installed" (§9.6 warmup-is-visible)
  assert.equal(s.ollama?.reachable, false, 'ollama.reachable must be false when backend is dead')
  assert.ok(s.ollama?.error, 'ollama.error must name the failure')
  assert.deepEqual(s.ollama?.installed, [])
})

test('degrade: dead ollama — every read endpoint survives with honest JSON', async (t) => {
  const srv = await spawnServer({ port: 18992 })
  t.after(() => srv.kill())
  const endpoints = [
    '/health', '/status', '/tools', '/audit', '/approvals',
    '/conversations', '/conversations/proactive',
    '/estate/search?q=test', '/estate/stats', '/estate/entities',
    '/estate/progress', '/ops/summary', '/ops/entities', '/ops/proactive',
    '/ops/journal', '/ops/lens', '/ops/usage',
  ]
  for (const p of endpoints) {
    const r = await get(srv.port, p)
    assert.ok(r.status < 500, `${p} returned ${r.status} — a 500 means the fault escaped its boundary`)
    const body = await r.json().catch(() => null)
    assert.ok(body !== null, `${p} did not return JSON`)
  }
})

test('degrade: dead ollama — dispatch answers with an error, never hangs', async (t) => {
  const srv = await spawnServer({ port: 18993 })
  t.after(() => srv.kill())
  const r = await fetch(`http://127.0.0.1:${srv.port}/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'status?' }),
    signal: AbortSignal.timeout(45000), // router timeout + margin; a hang fails the test
  })
  const body = await r.json().catch(() => null) as any
  assert.ok(body !== null, 'dispatch returned non-JSON')
  // honest failure = explicit error field or ok:false — not a silent 200
  // pretending cognition happened
  assert.ok(r.status === 500 || body.ok === false || body.error,
    `dispatch must surface the dead backend, got ${r.status} ${JSON.stringify(body).slice(0, 200)}`)
})

// --- fault: state layer unwritable ----------------------------------------

test('degrade: unwritable DB path — boot dies loud, never a silent zombie', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'copilot-degrade-db-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {}) })
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      COPILOT_TEST: '1',
      COPILOT_PORT: '18994',
      OLLAMA_HOST: DEAD_OLLAMA,
      COPILOT_DB: join(dir, 'missing-parent', 'copilot.db'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (d) => (stderr += d))
  const code = await new Promise<number | null>((res) => {
    const to = setTimeout(() => { child.kill(); res(null) }, 20000)
    child.on('exit', (c) => { clearTimeout(to); res(c) })
  })
  // the contract: state-layer failure is LOUD at boot — nonzero exit and a
  // stderr message. A daemon that boots anyway would serve lies.
  assert.notEqual(code, 0, 'server with unwritable DB must not exit 0')
  assert.notEqual(code, null, 'server with unwritable DB must exit, not hang')
  assert.ok(stderr.length > 0, 'boot failure must print a reason to stderr')
})
