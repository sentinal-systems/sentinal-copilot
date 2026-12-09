import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadManifests, tools, getTool, executeTool, toolManifestForPrompt } from '../src/tools.ts'
import { assertAllowedPath } from '../src/handlers.ts'
import { db } from '../src/db.ts'
import { findFiles } from '../src/indexer.ts'

test('manifests load and bind handlers', () => {
  const list = loadManifests()
  assert.ok(list.length >= 5, `expected >=5 tools, got ${list.length}`)
  for (const m of list) {
    assert.match(m.name, /^[a-z0-9_]+\.[a-z0-9_]+$/)
    assert.ok(['T0', 'T1', 'T2'].includes(m.safety_tier))
    assert.ok(m.handler.startsWith('builtin:'))
  }
  assert.ok(getTool('archive.search'))
  assert.ok(getTool('estate.find'))
  assert.ok(getTool('fs.read_snippet'))
  assert.ok(getTool('ops.status'))
  assert.ok(getTool('estate.move_file'))
})

test('prompt manifest is flat and serialisable', () => {
  const pm = toolManifestForPrompt()
  assert.ok(pm.length >= 5)
  for (const t of pm) {
    assert.ok(t.input_schema && t.input_schema.type === 'object')
    JSON.stringify(pm) // must not throw
  }
})

test('executeTool rejects unknown tool', async () => {
  await assert.rejects(() => executeTool('nope.nothing', {}), /unknown tool/)
})

test('executeTool enforces input schema (fail closed)', async () => {
  // estate.find requires q
  await assert.rejects(() => executeTool('estate.find', {}), /schema violation|required/)
  // fs.read_snippet rejects extra args
  await assert.rejects(() => executeTool('fs.read_snippet', { path: 'x', bogus: 1 }), /schema violation|unexpected/)
})

test('fs.read_snippet reads a real file with line bounds', async () => {
  const dir = mkdtempSync(join(process.cwd(), 'test', '.tmp-'))
  const f = join(dir, 'sample.txt')
  writeFileSync(f, Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'))
  const r: any = await executeTool('fs.read_snippet', { path: f, start_line: 10, end_line: 12 })
  assert.equal(r.start_line, 10)
  assert.match(r.content, /line 10/)
  assert.match(r.content, /line 12/)
  assert.ok(!r.content.includes('line 13'))
})

test('path traversal outside allowed roots is refused', () => {
  assert.throws(() => assertAllowedPath('C:\\Windows\\System32\\drivers\\etc\\hosts'), /absolute|outside allowed roots/)
  assert.throws(() => assertAllowedPath('..\\..\\..\\Windows'), /absolute|outside allowed roots/)
})

test('estate.find works against FTS index rows', () => {
  const p = 'C:\\Users\\htsou\\CascadeProjects\\sentinal-copilot\\test-fixture-unique-token.txt'
  db.prepare('INSERT OR REPLACE INTO estate_files(path,root_alias,filename,ext,size_bytes,mtime_ms,snippet_text) VALUES(?,?,?,?,?,?,?)')
    .run(p, 'estate://repos', 'test-fixture-unique-token.txt', '.txt', 100, Date.now(), 'fixture content about quokkas')
  db.prepare('INSERT INTO estate_files_fts(rowid,filename,path,snippet) VALUES((SELECT id FROM estate_files WHERE path=?),?,?,?)')
    .run(p, 'test-fixture-unique-token.txt', p, 'fixture content about quokkas')
  const rows = findFiles('quokkas', { limit: 5 })
  assert.ok(rows.some((r: any) => r.path === p))
  // cleanup
  db.prepare('DELETE FROM estate_files_fts WHERE rowid=(SELECT id FROM estate_files WHERE path=?)').run(p)
  db.prepare('DELETE FROM estate_files WHERE path=?').run(p)
})

test('archive.search rejects non-http url before any network', async () => {
  await assert.rejects(() => executeTool('archive.search', { url: 'ftp://x' }), /http/)
  await assert.rejects(() => executeTool('archive.search', {}), /schema violation|required/)
})
