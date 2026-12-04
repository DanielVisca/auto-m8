// One shepherd per GitHub account across profiles on this Mac (#139312's perch/plan flipped every
// minute between two writers on 2026-12-04).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claimLease, leaseFile, LEASE_MS, mayLead } from './shepherdleader.ts'

test('only one server leads the shepherd for a GitHub login', () => {
  const file = leaseFile('DanielV', mkdtempSync(join(tmpdir(), 'lease-')))
  const alive = () => true
  const work = { pid: 101, profile: 'work' }, personal = { pid: 202, profile: 'personal' }
  assert.equal(claimLease(file, work, 1000, alive).lead, true, 'first one takes it')
  const other = claimLease(file, personal, 2000, alive)
  assert.equal(other.lead, false, 'second profile stands by')
  assert.equal(other.holder?.profile, 'work')
  assert.equal(claimLease(file, work, 3000, alive).lead, true, 'holder renews')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).at, 3000)
  assert.equal(claimLease(file, personal, 3000 + LEASE_MS + 1, alive).lead, true, 'a holder that stopped renewing is taken over')
  assert.equal(claimLease(file, work, 3000 + LEASE_MS + 2, alive).lead, false, 'and the old one now stands by')
})

test('a dead holder is taken over at once', () => {
  assert.equal(mayLead({ pid: 7, profile: 'work', at: 1000 }, { pid: 8, profile: 'personal' }, 1001, () => false), true)
  assert.equal(mayLead({ pid: 7, profile: 'work', at: 1000 }, { pid: 8, profile: 'personal' }, 1001, () => true), false)
  assert.equal(mayLead(null, { pid: 8, profile: 'personal' }, 1001), true)
})
