// perch/plan follows what GitHub shows, not only what perch last recorded (2026-11-17, #135741).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planNeedsPost } from './shepherd.ts'

test('a stale pending on GitHub is corrected even when the record says success was posted', () => {
  const head = 'd7e2c942'
  assert.equal(planNeedsPost(`${head}:success`, { head, planState: 'pending' }, 'success'), true, 'GitHub shows pending: post success')
  assert.equal(planNeedsPost(`${head}:success`, { head, planState: null }, 'success'), true, 'status missing on GitHub: post it')
  assert.equal(planNeedsPost(`${head}:success`, { head, planState: 'success' }, 'success'), false, 'already right: no post')
  assert.equal(planNeedsPost(`old:success`, { head, planState: 'success' }, 'success'), true, 'new head: post for it')
  assert.equal(planNeedsPost(`${head}:success`, { head }, 'success'), false, 'GitHub state unknown: trust the record')
  assert.equal(planNeedsPost(`${head}:pending`, { head, planState: 'pending' }, 'success'), true, 'prerequisite became verified')
})

// 2026-12-04: something else kept flipping perch/plan on #139304 and auto-m8 corrected it every tick
// until GitHub's 1000-statuses-per-SHA cap; corrections are bounded per head now.
test('perch/plan stops fighting another writer after a few corrections', async () => {
  const { PLAN_REPOSTS, statusCapHit } = await import('./shepherd.ts')
  const head = 'd7e2c942'
  assert.equal(planNeedsPost(`${head}:success`, { head, planState: 'pending' }, 'success', 0), true, 'first correction')
  assert.equal(planNeedsPost(`${head}:success`, { head, planState: 'pending' }, 'success', PLAN_REPOSTS - 1), true, 'still under the limit')
  assert.equal(planNeedsPost(`${head}:success`, { head, planState: 'pending' }, 'success', PLAN_REPOSTS), false, 'limit reached: leave it')
  assert.equal(planNeedsPost(`old:success`, { head, planState: 'pending' }, 'success', PLAN_REPOSTS + 1), true, 'a new head starts over')
  assert.equal(planNeedsPost(`${head}:pending`, { head, planState: 'pending' }, 'success', PLAN_REPOSTS + 1), true, 'our own state changed: post it')
  assert.equal(statusCapHit({ stderr: 'gh: Validation failed: This SHA and context has reached the maximum number of statuses. (Validation Failed)' }), true)
  assert.equal(statusCapHit(new Error('HTTP 502')), false)
})
