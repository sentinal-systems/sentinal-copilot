// Regression fixtures for seams that broke in production — each test
// names the incident it guards against. Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { entityMentions } from '../src/dispatch.ts'
import { isIgnored, slug } from '../src/proposals.ts'
import { assertAllowedPath } from '../src/handlers.ts'
import { ingestJournal, journalRecent } from '../src/journal.ts'
import { db } from '../src/db.ts'
import { mkdtempSync, writeFileSync } from 'node:fs'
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

test('journal ingest: idempotent, malformed lines skipped', () => {
  // contract: journal/*.jsonl -> journal_entries, id PK dedupes re-runs
  const dir = mkdtempSync(join(tmpdir(), 'journal-'))
  const good = JSON.stringify({ id: 'test-journal-1', ts: '2026-12-10T00:00:00Z', author: 'devin', kind: 'handoff', summary: 'test entry', refs: [], supersedes: null })
  const bad = '{not json'
  writeFileSync(join(dir, '2026-12.devin.jsonl'), good + '\n' + bad + '\n' + good + '\n')
  const r1 = ingestJournal(dir)
  assert.equal(r1.ingested, 1) // dup line + malformed both skipped
  const r2 = ingestJournal(dir)
  assert.equal(r2.ingested, 0) // re-run is a no-op
  const row = db.prepare("SELECT * FROM journal_entries WHERE id='test-journal-1'").get() as any
  assert.equal(row.author, 'devin')
  assert.equal(row.kind, 'handoff')
  db.prepare("DELETE FROM journal_entries WHERE id='test-journal-1'").run()
})
