// Tool registry — loads manifests/*.json, binds handler ids to
// deterministic implementations, validates args with Ajv (fail closed).

import { readdirSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv from 'ajv'
import { config, db } from './db.ts'
import * as handlers from './handlers.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const MANIFEST_DIR = resolve(root, 'manifests', 'tools')

export interface ToolManifest {
  name: string
  description: string
  safety_tier: 'T0' | 'T1' | 'T2'
  network?: boolean
  version?: string
  input_schema: Record<string, unknown>
  handler: string
}

const HANDLER_MAP: Record<string, (args: any) => Promise<any>> = {
  'builtin:archiveSearch': handlers.archiveSearch,
  'builtin:opsStatus': handlers.opsStatus,
  'builtin:estateFind': handlers.estateFind,
  'builtin:fsReadSnippet': handlers.fsReadSnippet,
  'builtin:estateMoveFile': handlers.estateMoveFile,
  'builtin:copilotStatus': handlers.copilotStatus,
  'builtin:usageStats': handlers.usageStats,
  'builtin:opsEntities': handlers.opsEntities,
  'builtin:opsDigest': handlers.opsDigest,
  'builtin:githubRepos': handlers.githubRepos,
  'builtin:atlasStats': handlers.atlasStats,
  'builtin:estateCoverage': handlers.estateCoverage,
  'builtin:estateDrift': handlers.estateDrift,
  'builtin:estateSemantic': handlers.estateSemantic,
  'builtin:journalRecall': handlers.journalRecall,
  'builtin:opsSync': handlers.opsSync,
}

const ajv = new Ajv({ allErrors: true, useDefaults: true })

export const tools = new Map<string, ToolManifest & { validate: Ajv.ValidateFunction; run: (args: any) => Promise<any> }>()

export function loadManifests(): ToolManifest[] {
  const out: ToolManifest[] = []
  for (const f of readdirSync(MANIFEST_DIR).filter((x) => x.endsWith('.json'))) {
    const m = JSON.parse(readFileSync(resolve(MANIFEST_DIR, f), 'utf8')) as ToolManifest
    const run = HANDLER_MAP[m.handler]
    if (!run) throw new Error(`manifest ${f}: unknown handler ${m.handler}`)
    const validate = ajv.compile(m.input_schema as any)
    tools.set(m.name, { ...m, validate, run })
    out.push(m)
  }
  return out
}

export function getTool(name: string) {
  return tools.get(name)
}

export function toolManifestForPrompt(only?: string[]) {
  const set = only ? new Set(only) : null
  return [...tools.values()].filter((t) => !set || set.has(t.name)).map((t) => ({
    name: t.name,
    description: t.description,
    safety_tier: t.safety_tier,
    input_schema: t.input_schema,
  }))
}

export function isAirgap() {
  return config.airgap === true
}

// Returns null if callable under current airgap/tier rules, else a reason string.
export function gateCheck(tool: ToolManifest): string | null {
  if (isAirgap() && (tool.network === true || tool.safety_tier !== 'T0')) {
    return `blocked: airgap mode (tier ${tool.safety_tier}${tool.network ? ', network' : ''})`
  }
  // secondary nodes hydrate from the mirror but never own the primary
  // disk — T1/T2 stay locked to the workstation that holds the estate
  if ((config as any).node_role === 'secondary' && tool.safety_tier !== 'T0') {
    return `blocked: secondary node (tier ${tool.safety_tier} locked to primary)`
  }
  return null
}

export function setAirgap(on: boolean) {
  config.airgap = on
  db.prepare('INSERT INTO index_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('airgap', on ? '1' : '0')
}

// persist airgap across restarts
export function restoreAirgap() {
  const r = db.prepare('SELECT value FROM index_meta WHERE key=?').get('airgap') as any
  if (r) config.airgap = r.value === '1'
}

export async function executeTool(name: string, args: unknown): Promise<any> {
  const t = tools.get(name)
  if (!t) throw new Error(`unknown tool: ${name}`)
  const gate = gateCheck(t)
  if (gate) throw new Error(gate)
  if (!t.validate(args)) {
    throw new Error(`schema violation: ${ajv.errorsText(t.validate.errors)}`)
  }
  const timeout = config.limits.tool_timeout_ms
  return Promise.race([
    t.run(args as any),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`tool timeout ${timeout}ms`)), timeout)),
  ])
}
