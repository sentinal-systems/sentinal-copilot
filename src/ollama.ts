// L0 — Ollama inference provider. Small interface so a second provider
// can slot in later without touching the dispatch layer.

import { config } from './db.ts'

const BASE: string = process.env.OLLAMA_HOST || config.ollama_host || 'http://localhost:11434'
const ROUTER: string = config.models.router
const WORKER: string = config.models.worker

export interface ChatResult {
  text: string
  latencyMs: number
  evalCount?: number
}

async function chat(model: string, messages: { role: string; content: string }[], opts: Record<string, unknown> = {}): Promise<ChatResult> {
  const t0 = Date.now()
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      stream: false,
      // keep models resident after use — default ollama keep_alive is 5m,
      // so idle copilot looked "unloaded" and every chat paid a cold
      // model-load. VRAM pressure still evicts LRU; this only extends
      // the idle window.
      keep_alive: config.keep_alive || '30m',
      options: { temperature: 0, num_predict: 1500, num_ctx: 8192, ...(opts.options as object || {}) },
      ...(opts.format ? { format: opts.format } : {}),
    }),
  })
  if (!res.ok) throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const j = await res.json()
  return { text: j.message?.content || '', latencyMs: Date.now() - t0, evalCount: j.eval_count }
}

export async function routerChat(messages: { role: string; content: string }[], format?: unknown): Promise<ChatResult> {
  return chat(ROUTER, messages, { format })
}

export async function workerChat(messages: { role: string; content: string }[], opts: Record<string, unknown> = {}): Promise<ChatResult> {
  return chat(WORKER, messages, opts)
}

export async function ollamaStatus() {
  // reachable is a REAL probe, not inferred from empty lists — §9.6: an
  // unreachable backend must say so, not impersonate "zero models installed"
  const reachable = await fetch(`${BASE}/api/tags`, { signal: AbortSignal.timeout(5000) })
    .then((r) => r.ok).catch(() => false)
  if (!reachable) {
    return {
      host: BASE, reachable: false, error: `ollama unreachable at ${BASE}`,
      installed: [], loaded: [],
      roles: { router: ROUTER, worker: WORKER, embed: config.models.embed },
    }
  }
  const [tags, ps] = await Promise.all([
    fetch(`${BASE}/api/tags`).then((r) => r.json()).catch(() => ({ models: [] })),
    fetch(`${BASE}/api/ps`).then((r) => r.json()).catch(() => ({ models: [] })),
  ])
  return {
    host: BASE, reachable: true,
    installed: ((tags as any).models || []).map((m: any) => m.name),
    loaded: ((ps as any).models || []).map((m: any) => ({ name: m.name, size_vram: m.size_vram, size: m.size, expires_at: m.expires_at })),
    roles: { router: ROUTER, worker: WORKER, embed: config.models.embed },
  }
}

// Boot warmup: load router/worker/embed into VRAM so the first dispatch
// isn't a cold multi-GB load. keep_alive-only generate requests load the
// model without generating tokens. Sequential — VRAM is tight (~7GB of
// roles on an 8GB card). Fire-and-forget; failure just means cold start.
export async function warmModels() {
  const names = [ROUTER, WORKER, config.models.embed].filter((n): n is string => !!n)
  for (const name of names) {
    try {
      const t0 = Date.now()
      // embed-only models reject /api/generate — warm them via /api/embed
      const isEmbed = name === config.models.embed
      const res = await fetch(`${BASE}${isEmbed ? '/api/embed' : '/api/generate'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isEmbed
          ? { model: name, input: ['warmup'], keep_alive: config.keep_alive || '30m' }
          : { model: name, keep_alive: config.keep_alive || '30m', stream: false }),
        signal: AbortSignal.timeout(180000),
      })
      await res.arrayBuffer().catch(() => {})
      console.log(`[ollama:warm] ${name} ${res.ok ? 'resident' : 'http ' + res.status} in ${Date.now() - t0}ms`)
    } catch (e) {
      console.log(`[ollama:warm] ${name} failed: ${String(e).slice(0, 120)}`)
    }
  }
}

export async function modelAvailable(name: string): Promise<boolean> {
  try {
    const tags = await fetch(`${BASE}/api/tags`).then((r) => r.json())
    return ((tags as any).models || []).some((m: any) => m.name === name || m.name === `${name}:latest`)
  } catch {
    return false
  }
}
