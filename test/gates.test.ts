// Airgap gate coverage — complements tools.test.ts (manifest/schema/fs).
// Run: npm test
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { loadManifests, tools, gateCheck, setAirgap } from '../src/tools.ts'

before(() => loadManifests())

test('airgap blocks network + non-T0, allows local T0', () => {
  setAirgap(true)
  try {
    assert.match(gateCheck(tools.get('github.repos')!)!, /airgap/)
    assert.match(gateCheck(tools.get('archive.search')!)!, /airgap/)
    assert.match(gateCheck(tools.get('estate.move_file')!)!, /airgap/)
    assert.equal(gateCheck(tools.get('ops.status')!), null)
    assert.equal(gateCheck(tools.get('estate.drift')!), null)
  } finally {
    setAirgap(false)
  }
})
