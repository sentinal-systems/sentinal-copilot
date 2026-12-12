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
  const [tags, ps] = await Promise.all([
    fetch(`${BASE}/api/tags`).then((r) => r.json()).catch(() => ({ models: [] })),
    fetch(`${BASE}/api/ps`).then((r) => r.json()).catch(() => ({ models: [] })),
  ])
  return {
    host: BASE,
    installed: ((tags as any).models || []).map((m: any) => m.name),
    loaded: ((ps as any).models || []).map((m: any) => ({ name: m.name, size_vram: m.size_vram, size: m.size, expires_at: m.expires_at })),
    roles: { router: ROUTER, worker: WORKER, embed: config.models.embed },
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
