// One-shot proactive run for Task Scheduler — exercises the same
// checks as the daemon's hourly loop and writes findings to
// copilot.db, so they accumulate whether or not the server is up.
// Safe to run concurrently with the daemon (findings dedupe by
// signature; SQLite WAL handles the brief write).

import { proactiveRun, proactiveFindings } from './proactive.ts'

const t0 = Date.now()
try {
  const r = await proactiveRun()
  const open = proactiveFindings(100).filter((f: any) => !f.resolved)
  console.log(`[proactive] ${r.recorded} findings in ${Date.now() - t0}ms — ${open.length} open`)
  for (const f of open.slice(0, 10)) console.log(`  - ${f.kind}: ${f.summary}`)
} catch (e) {
  console.error(`[proactive] failed: ${e}`)
  process.exitCode = 1
}
