// Regression fixtures for seams that broke in production — each test
// names the incident it guards against. Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { entityMentions } from '../src/dispatch.ts'
import { isIgnored, slug } from '../src/proposals.ts'
import { assertAllowedPath } from '../src/handlers.ts'
import { ingestJournal, journalRecent, recallJournal } from '../src/journal.ts'
import { db } from '../src/db.ts'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('entity mention: word boundaries, no substring false-positives', () => {
  const ents = [
    { id: 'resonatex', name: 'ResonateX' },
    { id: 'sentinal-web', name: 'Sentinal Web' },
    { id: 'gma', name: 'GMA' },
  ]
  // exact-ish mentions hit
  assert.deepEqual(entityMentions('how is resonatex doing?', ents).map(e => e.id), ['resonatex'])
  assert.deepEqual(entityMentions('check the Sentinal Web deploy', ents).map(e => e.id), ['sentinal-web'])
  // substring must NOT hit — the bug class that would inject wrong cards
  assert.equal(entityMentions('resonate with me', ents).length, 0)
  assert.equal(entityMentions('the website is down', ents).length, 0) // 'web' alone != 'sentinal web'
  assert.equal(entityMentions('gma2 analysis', ents).length, 0) // 'gma2' boundary-blocks 'gma'
  // punctuation boundaries count
  assert.deepEqual(entityMentions('status of resonatex!', ents).map(e => e.id), ['resonatex'])
  // cap at 3
  const many = Array.from({ length: 6 }, (_, i) => ({ id: `ent-${i}`, name: `Entity ${i}` }))
  const p = many.map(e => e.id).join(' ')
  assert.equal(entityMentions(p, many).length, 3)
})

test('proposal ignores: seeded noise never re-proposes', () => {
  // config seeds these — regression: rejected non-projects resurfacing hourly
  assert.equal(isIgnored('apps'), true)
  assert.equal(isIgnored('vps-backup-2026-11-05'), true)
  assert.equal(isIgnored('i-amtheone-bfg-report'), true)
  assert.equal(isIgnored('some-real-project'), false)
  // slug-normalised matching: 'My Project' ignores 'my-project'
  assert.equal(slug('My Project'), 'my-project')
})

test('assertAllowedPath: traversal and outside-roots rejected', () => {
  // incident class: relative/mangled paths reaching fs ops
  assert.throws(() => assertAllowedPath('../outside.txt'), /absolute|outside allowed roots/)
  assert.throws(() => assertAllowedPath('C:\\Windows\\System32\\drivers\\etc\\hosts'), /absolute|outside allowed roots/)
  assert.throws(() => assertAllowedPath('relative/path.txt'), /absolute|outside allowed roots/)
  // inside an allowed root resolves fine
  const ok = assertAllowedPath('C:\\Users\\htsou\\CascadeProjects\\sentinal-copilot\\package.json')
  assert.ok(ok.endsWith('package.json'))
})

test('journal ingest: idempotent, malformed lines skipped', async () => {
  // contract: journal/*.jsonl -> journal_entries, id PK dedupes re-runs
  const dir = mkdtempSync(join(tmpdir(), 'journal-'))
  const good = JSON.stringify({ id: 'test-journal-1', ts: '2026-12-10T00:00:00Z', author: 'devin', kind: 'handoff', summary: 'test entry', refs: [], supersedes: null })
  const bad = '{not json'
  writeFileSync(join(dir, '2026-12.devin.jsonl'), good + '\n' + bad + '\n' + good + '\n')
  const r1 = await ingestJournal(dir)
  assert.equal(r1.ingested, 1) // dup line + malformed both skipped
  const r2 = await ingestJournal(dir)
  assert.equal(r2.ingested, 0) // re-run is a no-op
  const row = db.prepare("SELECT * FROM journal_entries WHERE id='test-journal-1'").get() as any
  assert.equal(row.author, 'devin')
  assert.equal(row.kind, 'handoff')
  db.prepare("DELETE FROM journal_entries WHERE id='test-journal-1'").run()
  db.prepare("DELETE FROM journal_embeddings WHERE entry_id='test-journal-1'").run()
  rmSync(join(dir, '2026-12.devin.jsonl'))
  await ingestJournal(dir) // empty dir -> FTS rebuild drops the orphaned test row
})

test('journal recall: superseded entries excluded, refs are searchable', async () => {
  // contract: a corrected decision must not tie with its replacement, and
  // commit/entity refs must hit both recall channels (entryText includes them)
  const dir = mkdtempSync(join(tmpdir(), 'journal-rrf-'))
  const lines = [
    { id: 'test-sup-old', ts: '2026-01-01T00:00:00Z', author: 'harry', kind: 'decision',
      summary: 'Approved moving resonatex build artifacts to archive', refs: ['resonatex'], supersedes: null },
    { id: 'test-sup-new', ts: '2026-12-01T00:00:00Z', author: 'harry', kind: 'decision',
      summary: 'Rejected moving resonatex build artifacts — keep them on C:', refs: ['resonatex'], supersedes: 'test-sup-old' },
    { id: 'test-ref-hash', ts: '2026-12-05T00:00:00Z', author: 'devin', kind: 'handoff',
      summary: 'Latency split shipped and verified', refs: ['sentinal-copilot', 'd5eaf58'], supersedes: null },
  ]
  writeFileSync(join(dir, '2026-12.devin.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  await ingestJournal(dir)
  try {
    const r = await recallJournal('resonatex build artifacts', 10)
    const journalHits = r.results.filter((x: any) => x.source === 'journal').map((x: any) => x.id)
    assert.ok(!journalHits.includes('test-sup-old'), 'superseded entry must not surface')
    assert.equal(journalHits[0], 'test-sup-new', 'replacement decision ranks first among journal hits')
    const rh = await recallJournal('d5eaf58', 10)
    assert.ok(rh.results.some((x: any) => x.id === 'test-ref-hash'), 'commit ref must be recallable')
  } finally {
    db.prepare("DELETE FROM journal_entries WHERE id LIKE 'test-%'").run()
    db.prepare("DELETE FROM journal_embeddings WHERE entry_id LIKE 'test-%'").run()
    rmSync(join(dir, '2026-12.devin.jsonl'))
    await ingestJournal(dir) // empty dir -> FTS rebuild drops orphaned test rows
  }
})

test('task mode: tool allowlist scopes manifest to goal keywords', async () => {
  const { taskToolAllowlist } = await import('../src/dispatch.ts')
  const files = taskToolAllowlist('clean up old files in my downloads folder')
  assert.ok(files?.includes('estate.find') && files?.includes('fs.read_snippet'), 'file goal gets file tools')
  assert.ok(!files?.includes('github.repos'), 'file goal excludes github tools')
  const mem = taskToolAllowlist('what did we decide about the journal contract last week')
  assert.ok(mem?.includes('memory.recall'), 'memory goal gets recall')
  assert.equal(taskToolAllowlist('xyzzy plugh frobnicate'), null, 'unmatched goal keeps full manifest')
})
