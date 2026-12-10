// L3 — dispatch engine. Router model emits strict JSON envelopes;
// deterministic tools execute. Hard cap: config.limits.max_hops (3).

import { randomUUID } from 'node:crypto'
import { config, db } from './db.ts'
import { routerChat, workerChat } from './ollama.ts'
import { toolManifestForPrompt, getTool, gateCheck, executeTool, tools } from './tools.ts'
import { loadEntityPaths } from './indexer.ts'
import { journalContext, doctrineContext } from './journal.ts'

const MAX_HOPS: number = config.limits.max_hops
const TASK_HOPS: number = (config.limits as any).task_hops || 8
const MAX_PROMPT: number = config.limits.max_prompt_chars
const MAX_RESULT: number = config.limits.max_result_chars || 8000
const HISTORY_MSGS = 8 // ~4 turns of session memory fed back to the router

const ROUTING_SCHEMA = {
  type: 'object',
  oneOf: [
    {
      type: 'object',
      properties: {
        tool: { type: 'string' },
        args: { type: 'object' },
      },
      required: ['tool', 'args'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: { final: { type: 'string' } },
      required: ['final'],
      additionalProperties: false,
    },
  ],
}

// --- task mode ---
// "/task <goal>" or opts.task → worker-tier router, bigger hop budget,
// loop guard, older tool-result compaction, and a keyword-filtered tool
// manifest. Small models pick the next step far better than they write
// plans; the manifest filter shrinks the choice set to what the goal
// actually needs. Safety gates are identical — T1/T2 still queue.
const TASK_GROUPS: [RegExp, string[]][] = [
  [/\b(file|files|folder|directory|path|paths|snippet|read|move|moved|rename|find|search|content|disk|cleanup|hygiene|tmp|temp|archive|download|organize|sort)\b/i,
    ['estate.find', 'fs.read_snippet', 'estate.semantic', 'memory.recall', 'estate.move_file', 'archive.search']],
  [/\b(git|repo|repos|github|commit|commits|clone|cloned|remote|dirty|branch|push|pull)\b/i,
    ['github.repos', 'ops.status', 'ops.entities']],
  [/\b(entity|entities|registry|proposal|proposals|proposed|state|maturity|lane|atlas|index|drift|coverage|missing|ops|digest|status|health|vram|gpu|model|models|usage|dispatch|session|chat|conversation|message|messages)\b/i,
    ['copilot.status', 'copilot.usage', 'ops.status', 'ops.entities', 'ops.digest', 'estate.coverage', 'estate.drift', 'atlas.stats', 'memory.recall']],
  [/\b(decide|decision|decisions|journal|handoff|handoffs|remember|recall|past|history|approved|approval|approvals|what did|who decided|yesterday|last week|earlier)\b/i,
    ['memory.recall']],
]

// Union of tool groups whose keywords appear in the goal; null = no
// group matched → caller keeps the full manifest.
export function taskToolAllowlist(prompt: string): string[] | null {
  const out = new Set<string>()
  for (const [re, tools] of TASK_GROUPS) if (re.test(prompt)) for (const t of tools) out.add(t)
  return out.size ? [...out] : null
}

// Deterministic key for loop detection — object key order must not matter.
function stableKey(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x)
}

// Keep the two most recent tool results full; earlier ones collapse to a
// stub so an 8-hop task doesn't drown the router in stale JSON.
function compactToolContext(messages: { role: string; content: string }[]) {
  const idx = messages
    .map((m, i) => (m.role === 'user' && (m.content.startsWith('Tool result:') || m.content.startsWith('Tool error:')) ? i : -1))
    .filter((i) => i >= 0)
  for (const i of idx.slice(0, -2)) {
    const m = messages[i]
    if (m.content.length > 800) m.content = m.content.slice(0, 800) + '…[earlier result truncated]'
  }
}

function systemPrompt(toolNames?: string[] | null, taskMode = false): string {
  return [
    'You are Sentinal Copilot, operator assistant for the Sentinal estate — the software org behind sentinal-systems.uk.',
    'The operator\'s work IS the estate: entities, repos, ops state, files. Assume estate/org context for ambiguous questions;',
    'only treat a question as external research/engineering when it clearly is (general tech, third-party tools, concepts).',
    'Reply with ONLY a JSON object, no prose:',
    '- Call a tool: {"tool":"<name>","args":{...}}',
    '- Finish: {"final":"<answer>"}',
    'IMPORTANT: Emit the JSON object immediately. Do NOT narrate, describe, or announce',
    'what you are about to do — words like "I will use" or "Let me" are forbidden.',
    'If a tool can answer, your entire reply is {"tool":"...","args":{...}} and nothing else.',
    'Rules: use tools when they can answer; never invent file contents or statuses;',
    'cite which tools produced your answer; keep finals brief (1-3 sentences).',
    'After a tool result arrives, your next reply MUST be {"final": "<summary of what the tool returned>"}.',
    'Never reply with just a tool name or a bare word as the final.',
    'Tool selection guide:',
    '- GPU/VRAM/models/copilot health -> copilot.status',
    '- dirty/clean git repos -> ops.status (live scan) or ops.digest (cached doctrine findings)',
    '- registry entities, states, proposals -> ops.entities',
    '- file/byte totals, per-entity atlas scan -> atlas.stats',
    '- index-vs-atlas/ops coverage, drift, "what is missing" -> estate.coverage',
    '- WHY coverage diverged (stale atlas vs real churn) -> estate.drift',
    '- find files by name/content -> estate.find (use 1-3 keywords, not sentences)',
    '- github repos, remote-only, clones -> github.repos (omit q unless user names a specific repo)',
    '- read file contents -> fs.read_snippet with an exact absolute path',
    '- past decisions/handoffs/events ("what did we decide", "who approved") -> memory.recall',
    'Shared work journal (sentinal-ops/journal): recent entries from harry/devin/you appear in context.',
    'It is the record of decisions and handoffs — cite it when relevant; never claim journal entries you cannot see.',
    'Routing examples:',
    'Q: how much VRAM is free? -> {"tool":"copilot.status","args":{}}',
    'Q: which entities are proposed? -> {"tool":"ops.entities","args":{"file":"proposed"}}',
    'Q: does the index cover the estate? -> {"tool":"estate.coverage","args":{}}',
    ...(taskMode ? [
      `TASK MODE: you have up to ${TASK_HOPS} tool calls to complete the goal.`,
      'Work step by step: call the most useful tool, read its result, then decide the next step.',
      'Copy exact values (paths, ids) from tool results into later args.',
      'When the goal is met or you are blocked, reply {"final": "<report: what you did, what you found, what failed>"}.',
      'Do not repeat a tool call with identical args — use the result you already have.',
    ] : []),
    'Available tools:',
    JSON.stringify(toolManifestForPrompt(toolNames || undefined)),
  ].join('\n')
}

// --- session memory (L2 conversations/messages) ---
// Turns are persisted per session; the last few are replayed to the
// router so follow-ups ("it", "that repo", "and the other one") resolve.
// Routing stays stateless-per-call otherwise — history is just context.

function loadHistory(session: string): { role: string; content: string }[] {
  const rows = db.prepare('SELECT role,content FROM messages WHERE session=? ORDER BY id DESC LIMIT ?')
    .all(session, HISTORY_MSGS) as any[]
  return rows.reverse()
    .filter((r) => r.role === 'user' || r.role === 'assistant')
    .map((r) => ({ role: r.role, content: String(r.content).slice(0, 400) }))
}

function ensureConversation(session: string, title: string) {
  db.prepare('INSERT OR IGNORE INTO conversations(id,title) VALUES(?,?)')
    .run(session, title.slice(0, 80))
}

function saveMessage(session: string, role: 'user' | 'assistant', content: string) {
  db.prepare('INSERT INTO messages(session,role,content) VALUES(?,?,?)')
    .run(session, role, content.slice(0, 4000))
}

// System-originated note into a session (e.g. approval resolved) —
// replays as an assistant turn so follow-ups know the outcome.
export function sessionNote(session: string, content: string) {
  if (!session || session === 'direct') return
  ensureConversation(session, content.slice(0, 80))
  saveMessage(session, 'assistant', `[system] ${content}`.slice(0, 4000))
}

// Entity-aware context: prompts that mention a registered entity get its
// registry card injected, so answers reason over estate metadata rather
// than generic knowledge. Capped at 3 entities to bound prompt mass.
// Word-boundary entity matching, exported for regression tests —
// 'resonate' must NOT match 'resonatex', 'xt resonatex!' must.
export function entityMentions<T extends { id: string; name?: string }>(prompt: string, ents: T[]): T[] {
  const p = prompt.toLowerCase()
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return ents.filter((e) => {
    const id = String(e.id || '').toLowerCase()
    const name = String(e.name || '').toLowerCase()
    const idRe = id.length > 2 ? new RegExp(`(^|[^a-z0-9])${esc(id)}([^a-z0-9]|$)`) : null
    const nameRe = name.length > 3 ? new RegExp(`(^|[^a-z0-9])${esc(name)}([^a-z0-9]|$)`) : null
    return (idRe && idRe.test(p)) || (nameRe && nameRe.test(p))
  }).slice(0, 3)
}

async function estateContext(prompt: string): Promise<string> {
  try {
    const ents = await loadEntityPaths()
    const hits = entityMentions(prompt, ents)
    if (!hits.length) return ''
    return '[estate context — registry cards for entities mentioned]\n' + hits.map((e) =>
      `- ${e.id} (${e.state || '?'}/${e.lane || '?'}, maturity ${e.maturity || 0}): ${(e.summary || 'no summary').slice(0, 200)}` +
      (e.atlas_scan ? ` | atlas scan ${String(e.atlas_scan).slice(0, 10)}` : ' | never atlas-scanned') +
      (e.atlas_newest ? `, newest file ${String(e.atlas_newest).slice(0, 10)}` : '') +
      (e.next_gate ? ` | next gate: ${String(e.next_gate).slice(0, 100)}` : '') +
      (e.repos && Object.values(e.repos).filter(Boolean).length ? ` | repos: ${Object.values(e.repos).filter(Boolean).join(', ')}` : '')
    ).join('\n')
  } catch { return '' }
}

export interface DispatchResult {
  ok: boolean
  request_id: string
  session?: string
  answer?: string
  needs_approval?: { id: number; tool: string; args: unknown }
  blocked?: string
  hops: { hop: number; tool?: string; status: string; latency_ms?: number }[]
  error?: string
}

export async function dispatch(prompt: string, opts: { session?: string; confirm?: boolean; task?: boolean } = {}): Promise<DispatchResult> {
  // "/task <goal>" prefix or opts.task → task mode (worker router, more hops)
  let task = opts.task === true
  const tm = /^\/task\s+([\s\S]+)$/i.exec(prompt)
  if (tm) { task = true; prompt = tm[1].trim() }
  const requestId = randomUUID()
  const session = opts.session || requestId
  const maxHops = task ? TASK_HOPS : MAX_HOPS
  const auditModel = task ? String(config.models.worker) : String(config.models.router)
  // worker-tier router for task mode: 7B sequences steps far better than 3B
  const routeChat = task
    ? (msgs: { role: string; content: string }[], fmt?: unknown) => workerChat(msgs, { format: fmt })
    : (msgs: { role: string; content: string }[], fmt?: unknown) => routerChat(msgs, fmt)
  const allowlist = task ? taskToolAllowlist(prompt) : null
  const seenCalls = new Set<string>()
  const hops: DispatchResult['hops'] = []
  const history = loadHistory(session)
  // estate cards are prompt-scoped; the shared work journal tail is always
  // relevant — it's the cross-author cognition layer (harry/devin/copilot)
  const ctx = [await estateContext(prompt), doctrineContext(), journalContext()].filter(Boolean).join('\n\n')
  ensureConversation(session, prompt.slice(0, 80))
  saveMessage(session, 'user', prompt.slice(0, MAX_PROMPT))
  const messages: { role: string; content: string }[] = [
    { role: 'system', content: systemPrompt(allowlist, task) },
    ...(ctx ? [{ role: 'user', content: ctx }] : []),
    ...history,
    { role: 'user', content: prompt.slice(0, MAX_PROMPT) },
  ]
  // worker-tier answer candidate: set when a large tool result was
  // digested. Used as THE answer only for single-tool dispatches —
  // multi-tool finals stay with the router (worker saw one payload).
  let workerAnswer: string | null = null
  let toolsExecuted = 0

  for (let hop = 1; hop <= maxHops; hop++) {
    if (task) compactToolContext(messages)
    let llm
    try {
      llm = await routeChat(messages, ROUTING_SCHEMA)
    } catch (e) {
      // router model unreachable/error → one worker-tier retry before failing
      try {
        llm = await workerChat(messages, { format: ROUTING_SCHEMA })
      } catch (e2) {
        db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,status,latency_ms) VALUES(?,?,?,?,?,?)')
          .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, 'llm_error', null)
        return { ok: false, request_id: requestId, error: `router error: ${e}; worker retry: ${e2}`, hops }
      }
    }

    let call: any
    try {
      call = JSON.parse(llm.text)
    } catch {
      // malformed JSON → one worker retry, then fail closed
      try {
        const retry = await workerChat(messages, { format: ROUTING_SCHEMA })
        call = JSON.parse(retry.text)
        llm = retry
      } catch {
        db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,status,latency_ms) VALUES(?,?,?,?,?,?,?)')
          .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), 'bad_json', llm.latencyMs)
        return { ok: false, request_id: requestId, error: 'router returned non-JSON', hops }
      }
    }

    if (call.final !== undefined) {
      // single-tool dispatch with a digested result: the 7B worker already
      // wrote a faithful answer from the full payload — prefer it over the
      // 3B router's paraphrase of the digest
      let finalText = (toolsExecuted === 1 && workerAnswer) ? workerAnswer : String(call.final).trim()
      // 3B router is for routing, not prose — non-trivial answers go to
      // the 7B worker with conversation + tool context. Router final is
      // the fallback on worker failure. config.answer_model: 'worker'|'router'
      if (((config as any).answer_model || 'worker') === 'worker') {
        try {
          const toolCtx = messages
            .filter((m) => m.role === 'user' && (m.content.startsWith('Tool result:') || m.content.startsWith('Tool error:')))
            .map((m) => m.content.slice(0, 6000)).join('\n')
          const histTxt = history.map((h) => `${h.role === 'user' ? 'User' : 'Copilot'}: ${h.content}`).join('\n').slice(0, 3000)
          const wr = await workerChat([
            { role: 'system', content: 'You are Sentinal Copilot for the Sentinal estate (sentinal-systems.uk). Answer the question briefly and accurately using ONLY the conversation and tool outputs provided. Cite tool names when relevant. Never invent facts.' },
            { role: 'user', content: `Question: ${prompt}\n\nRecent conversation:\n${histTxt || '(none)'}\n\nTool outputs:\n${toolCtx || '(none — answered from context/knowledge)'}${ctx ? `\n\n${ctx}` : ''}` },
          ])
          const wt = String(wr.text || '').trim()
          if (wt.length > 3) finalText = wt
        } catch { /* keep router final */ }
      }
      // degenerate final: empty, bare tool name, narration instead of answer — nudge
      const isToolName = tools.has(finalText)
      const isNarration = /^(i will|i'll|let me|i am going|to (get|answer|check|use|find)|sure[,!]|okay[,!]|first,? i)/i.test(finalText)
      if (finalText.length < 4 || isToolName || isNarration) {
        db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,status,latency_ms) VALUES(?,?,?,?,?,?,?)')
          .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), 'degenerate_final', llm.latencyMs)
        messages.push({ role: 'assistant', content: llm.text }, { role: 'user', content: 'That final was unusable. Reply {"final": "<a real 1-3 sentence answer summarizing the tool results>"}.' })
        hops.push({ hop, status: 'degenerate_final' })
        continue
      }
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,status,latency_ms,result_json) VALUES(?,?,?,?,?,?,?,?)')
        .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), 'final', llm.latencyMs, finalText.slice(0, 4000))
      hops.push({ hop, status: 'final', latency_ms: llm.latencyMs })
      saveMessage(session, 'assistant', finalText)
      return { ok: true, request_id: requestId, session, answer: finalText, hops }
    }

    const toolName = String(call.tool || '')
    const tool = getTool(toolName)
    const tier = tool?.safety_tier || '?'

    if (!tool) {
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), toolName, null, 'unknown_tool', llm.latencyMs)
      messages.push({ role: 'assistant', content: llm.text }, { role: 'user', content: `Unknown tool "${toolName}". Choose from the manifest or reply {"final": ...}.` })
      hops.push({ hop, tool: toolName, status: 'unknown_tool' })
      continue
    }

    const gate = gateCheck(tool)
    if (gate) {
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), toolName, tier, 'blocked', llm.latencyMs)
      return { ok: false, request_id: requestId, blocked: gate, hops }
    }

    // task-mode loop guard: identical tool+args twice means the model is
    // spinning — tell it to use the result it already has
    if (task) {
      const callKey = `${toolName}|${stableKey(call.args || {})}`
      if (seenCalls.has(callKey)) {
        db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), toolName, tier, 'loop_guard', llm.latencyMs)
        messages.push({ role: 'assistant', content: llm.text }, { role: 'user', content: `Duplicate call blocked: you already ran ${toolName} with these exact args — reuse that result or finish with {"final": ...}.` })
        hops.push({ hop, tool: toolName, status: 'loop_guard' })
        continue
      }
      seenCalls.add(callKey)
    }

    // T1 → queue for approval (never auto-executes)
    if (tool.safety_tier === 'T1' && !opts.confirm) {
      const ins = db.prepare('INSERT INTO pending_approvals(request_id,tool_name,args_json) VALUES(?,?,?)')
        .run(requestId, toolName, JSON.stringify(call.args || {}))
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), toolName, tier, 'pending_approval', llm.latencyMs)
      hops.push({ hop, tool: toolName, status: 'pending_approval' })
      const note = `Queued approval #${ins.lastInsertRowid} for ${toolName} — awaiting operator decision.`
      saveMessage(session, 'assistant', note)
      return { ok: true, request_id: requestId, session, needs_approval: { id: Number(ins.lastInsertRowid), tool: toolName, args: call.args || {} }, hops }
    }

    // T2 → only with explicit confirm; still logged loudly
    if (tool.safety_tier === 'T2' && !opts.confirm) {
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), toolName, tier, 'blocked_t2', llm.latencyMs)
      return { ok: false, request_id: requestId, blocked: `T2 tool ${toolName} requires confirm:true`, hops }
    }

    const t0 = Date.now()
    try {
      const result = await executeTool(toolName, call.args || {})
      const rlat = Date.now() - t0
      const resultJson = JSON.stringify(result).slice(0, MAX_RESULT)
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms,result_json) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), toolName, tier, 'executed', rlat, resultJson)
      hops.push({ hop, tool: toolName, status: 'executed', latency_ms: rlat })
      // large results: worker-tier digests them so the 3B router never has
      // to read raw JSON dumps (it produced thin/truncated finals on
      // estate.coverage / github.repos scale payloads)
      let feed = resultJson
      workerAnswer = null
      if (resultJson.length > 2000) {
        try {
          const dig = await synthesize(prompt, resultJson)
          feed = `[digest of ${resultJson.length} chars]\n` + dig.slice(0, MAX_RESULT)
          workerAnswer = dig.slice(0, 4000)
        } catch { /* keep raw on worker failure */ }
      }
      toolsExecuted++
      messages.push({ role: 'assistant', content: llm.text }, { role: 'user', content: `Tool result:\n${feed}` })
    } catch (e) {
      const rlat = Date.now() - t0
      db.prepare('INSERT INTO audit_log(request_id,session,prompt,model,raw_llm_json,tool_name,safety_tier,status,latency_ms,result_json) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(requestId, session, prompt.slice(0, MAX_PROMPT), auditModel, llm.text.slice(0, 2000), toolName, tier, 'error', rlat, String(e).slice(0, 2000))
      hops.push({ hop, tool: toolName, status: 'error' })
      messages.push({ role: 'assistant', content: llm.text }, { role: 'user', content: `Tool error: ${String(e).slice(0, 500)}` })
    }
  }

  return { ok: false, request_id: requestId, error: `exceeded ${maxHops} hops`, hops }
}

// Optional worker-tier synthesis over collected tool outputs.
export async function synthesize(question: string, context: string): Promise<string> {
  const r = await workerChat([
    { role: 'system', content: 'You are Sentinal Copilot. Summarize the tool outputs into a brief, cited answer. No invented facts.' },
    { role: 'user', content: `Question: ${question}\n\nTool outputs:\n${context.slice(0, 12000)}` },
  ])
  return r.text
}
