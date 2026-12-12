// Drift verdicts — shared classifier for "index vs atlas" divergence.
// handlers.ts:estateDrift runs the full evidence-gathering version (disk
// walks, symlink checks, file samples). This module is the LIGHT version
// for list endpoints (/estate/entities, /ops/entities): same verdict
// vocabulary, only cheap SQLite queries + an existsSync ignore-set probe.
// Symlink detection is skipped — atlas-overcount remains the honest
// fallback verdict for unexplained index-behind divergence.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { config } from './db.ts'
import { lastReindex, newestMtimeUnderPath, statsUnderPath } from './indexer.ts'

// dirs the index deliberately skips — atlas counts raw footprint, the
// index counts knowledge. Presence explains (not proves) index-behind
// divergence in Unity/node/build trees.
export const IGNORE_DIRS = ['Library', 'node_modules', '.git', 'Temp', 'Obj', 'Build', 'build', 'Builds', 'Logs']

export function hasIgnoreDirs(dirPath: string): boolean {
  return IGNORE_DIRS.some((d) => existsSync(join(dirPath, d)))
}

export interface DriftRow {
  id: string
  path: string
  indexed_files: number
  atlas_files: number | null
  atlas_newest?: string | null
}

export interface DriftVerdict {
  verdict: string
  why?: string
}

// atlasAt: atlas scan time in ms. Returns null-verdict callers should
// treat as 'match'/unclassified — only called for divergent rows.
export function driftVerdict(e: DriftRow, atlasAt: number): DriftVerdict {
  const indexed = e.indexed_files
  const af = e.atlas_files
  if (af == null) {
    return { verdict: 'no-atlas-data', why: 'registry entity has no row in atlas latest.json' }
  }
  const drift = Math.round(((indexed - af) / af) * 100)
  if (Math.abs(drift) <= 3) return { verdict: 'match' }

  if (drift > 0) {
    const st = statsUnderPath(e.path, atlasAt)
    if (st.touched_since > 0) {
      return { verdict: 'atlas-stale', why: `${st.touched_since} indexed file(s) modified after the atlas scan — rescan atlas to reconcile` }
    }
    return { verdict: 'atlas-undercount', why: `index has ${indexed - af} more files but none are newer than the atlas scan — atlas likely missed them` }
  }

  // index behind
  const indexAt = lastReindex()?.last_run ? new Date(lastReindex()!.last_run).getTime() : 0
  if (indexAt && indexAt < atlasAt && (Date.now() - indexAt) > Number(config.reindex_interval_h ?? 24) * 3600e3) {
    return { verdict: 'index-stale', why: `index last ran ${new Date(indexAt).toISOString()} — before the atlas scan and past its freshness SLA. Run POST /estate/reindex` }
  }
  const newest = newestMtimeUnderPath(e.path)
  const atlasNewest = e.atlas_newest ? new Date(e.atlas_newest).getTime() : null
  const hasIgnored = hasIgnoreDirs(e.path)
  if (newest && atlasNewest && newest < atlasNewest) {
    return {
      verdict: 'index-missing-files',
      why: `atlas saw newer content (${e.atlas_newest}) than our newest indexed file — files may have been deleted/moved since the scan` +
        (hasIgnored ? ' — NOTE: tree contains ignore-set dirs; the atlas-newest file may live in one (e.g. build/ caches)' : ''),
    }
  }
  if (hasIgnored) {
    return { verdict: 'scope-diff', why: 'index intentionally skips regenerable dirs (Library/node_modules/.git/build caches) — atlas counts raw footprint, index counts knowledge. divergence expected, not drift' }
  }
  return { verdict: 'atlas-overcount', why: 'index is behind with no staleness, missing-file, or ignore-set explanation — atlas may have counted files we skip (symlinks/junctions)' }
}
