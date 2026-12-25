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
import { lastReindex, newestMtimeUnderPath, statsUnderPath, ignoredDirHasNewer } from './indexer.ts'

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
  span?: string
  indexed_files: number
  atlas_files: number | null
  atlas_newest?: string | null
  // remote-sync rollup (remotesync.ts): 'remote-ahead' means GitHub has
  // commits the local checkout lacks — files can match atlas perfectly
  // while canonical truth is elsewhere (laptop/Devin-cloud pushes).
  remote_status?: string | null
  remote_repo?: string | null
}

export interface DriftVerdict {
  verdict: string
  why?: string
}

// atlasAt: atlas scan time in ms. Returns null-verdict callers should
// treat as 'match'/unclassified — only called for divergent rows.
export function driftVerdict(e: DriftRow, atlasAt: number): DriftVerdict {
  const fv = fileDriftVerdict(e, atlasAt)
  // remote-ahead overrides only BENIGN file verdicts: a hard local problem
  // (missing files, stale index) stays visible on its own verdict; the
  // remote_sync field still carries the divergence on the row.
  if (e.remote_status === 'remote-ahead' && ['match', 'scope-diff', 'no-atlas-data'].includes(fv.verdict)) {
    return {
      verdict: 'remote-behind',
      why: `${e.remote_repo || 'declared repo'} default branch has commits the local checkout lacks — pushed from another device/session; the index cannot see them. git pull to reconcile`,
    }
  }
  return fv
}

function fileDriftVerdict(e: DriftRow, atlasAt: number): DriftVerdict {
  if ((e as any).span === 'umbrella') {
    return { verdict: 'umbrella-churn', why: 'spans a container root - perpetual churn makes drift comparison meaningless. informational only' }
  }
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
    // before crying missing-files: if the tree has ignore-set dirs, prove
    // whether atlas's newest file lives inside one. thermalio's "missing"
    // files were .gradle locks under build/ — scope-diff, not deletions.
    if (hasIgnored && ignoredDirHasNewer(e.path, atlasNewest)) {
      return {
        verdict: 'scope-diff',
        why: `atlas's newest file (${e.atlas_newest}) was found inside an ignore-set dir (Library/build/node_modules/…) — the divergence is scope, not missing files`,
      }
    }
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
