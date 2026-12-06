// Minimal scaffold — manifest contract + arg validation + airgap gate.
// Run: node --test test/
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { loadManifests, tools, gateCheck, setAirgap } from '../src/tools.ts'

before(() => loadManifests())

test('all manifests load and compile', () => {
  assert.ok(tools.size >= 13, `expected >=13 tools, got ${tools.size}`)
  for (const [name, t] of tools) {
    assert.equal(typeof t.validate, 'function', `${name} missing ajv validator`)
    assert.equal(typeof t.run, 'function', `${name} missing handler`)
    assert.ok(['T0', 'T1', 'T2'].includes(t.safety_tier), `${name} bad tier ${t.safety_tier}`)
  }
})

test('schema rejects malformed args (fail closed)', () => {
  assert.equal(tools.get('estate.find')!.validate({}), false, 'estate.find should require q')
  assert.equal(tools.get('estate.drift')!.validate({ limit: 999 }), false, 'limit max is 122')
  assert.equal(tools.get('fs.read_snippet')!.validate({}), false, 'read_snippet requires path')
  assert.equal(tools.get('estate.semantic')!.validate({ q: 'x' }), true)
})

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
