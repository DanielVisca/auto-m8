import { test } from 'node:test'
import assert from 'node:assert/strict'
import { latest, modelFromResult, versionOf } from './claude-models.ts'

test('reads the concrete model an alias ran on', () => {
  const out = '{"type":"result","modelUsage":{"claude-haiku-5-5":{"costUSD":0},"claude-fable-5-3":{"costUSD":0.01}}}'
  assert.equal(modelFromResult(out, 'fable'), 'claude-fable-5-3')
  assert.equal(modelFromResult(out, 'opus'), undefined)
  assert.equal(modelFromResult('not json', 'opus'), undefined)
})

test('version label follows the id', () => {
  assert.equal(versionOf('claude-fable-5-2'), '5.2')
  assert.equal(versionOf('claude-opus-6'), '6')
  assert.equal(versionOf('claude-sonnet-5-5-20261101'), '5.5')
  assert.equal(versionOf('opus'), undefined)
})

test('falls back to the alias until the CLI is probed, so nothing pins an old model', () => {
  assert.equal(latest('opus'), 'opus')
})
