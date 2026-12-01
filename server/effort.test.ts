// Effort: measured agent time, and time claims in replies checked against it. Run with `npm test`.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from './db.ts'
import './spend.ts' // usage_msgs
import { durationClaims, durationCorrection, estimate, fmt, measure } from './effort.ts'

const MIN = 60_000
const m20 = { activeMs: 20 * MIN, wallMs: 90 * MIN, calls: 40, sessions: 1 }

test('finds first-person past claims and forward estimates', () => {
  const c = durationClaims('I built the core checker in about a day. Then I wired it up.')
  assert.equal(c.length, 1); assert.equal(c[0].tense, 'past'); assert.equal(c[0].ms, 8 * 60 * MIN)
  assert.equal(durationClaims('This will take 2-3 days to finish.')[0]?.tense, 'future')
  assert.equal(durationClaims("That's a two-week project if we port all of it.")[0]?.tense, 'future')
  assert.equal(durationClaims('We spent half an hour on the tests.')[0]?.ms, 30 * MIN)
})

test('ignores windows, schedules, waits and other people', () => {
  for (const t of [
    'Over the last 7 days the error rate fell.',
    'The deploy lag was about 18 hours.',
    'I set a follow-up in 2 hours to check the merge.',
    'Ben built Dash in a week.',
    'Cache entries expire after 3 days.',
    'Run it with `--days 3`.',
    'The flag was created 2 weeks ago.',
  ]) assert.deepEqual(durationClaims(t), [], t)
})

test('corrects a past claim far from the measured time, and leaves a close one alone', () => {
  const fix = durationCorrection('I built the core checker in about a day.', m20, false)
  assert.match(fix!, /20 min of active agent time/)
  assert.match(fix!, /24x more/)
  assert.equal(durationCorrection('I built the checker in about 25 minutes.', m20, false), null)
})

test('asks for the history before an estimate, unless it was consulted', () => {
  assert.match(durationCorrection('Porting the query layer would take about 3 days.', m20, false)!, /effort \(action=estimate/)
  assert.equal(durationCorrection('Porting the query layer would take about 3 days.', m20, true), null)
  assert.equal(durationCorrection('This should take about 10 minutes.', m20, false), null) // short guesses aren't the problem
})

test('measures a chat and its helpers with gaps capped at 2 minutes', () => {
  run(`create table if not exists delegations (id text primary key, parent text not null, child text not null, name text not null, brief text not null,
    status text not null default 'running', result text, created_at integer not null, finished_at integer, reports integer not null default 0, worktree text, branch text)`)
  const t0 = 1_700_000_000_000
  const ins = (s: string, ts: number) => run('insert into usage_msgs (id, ts, account, source, session) values (?, ?, ?, ?, ?)', `${s}-${ts}`, ts, 'a', 'perch', s)
  for (const ts of [t0, t0 + MIN, t0 + 2 * MIN, t0 + 3 * 3_600_000]) ins('chat-e', ts) // 2 min working, then a 3 h gap counted as 2 min
  run("insert into delegations (id, parent, child, name, brief, created_at) values ('d1', 'chat-e', 'helper-e', 'h', 'b', 0)")
  for (const ts of [t0, t0 + MIN]) ins('helper-e', ts)
  const m = measure('chat-e')
  assert.equal(m.activeMs, 5 * MIN); assert.equal(m.sessions, 2); assert.equal(m.calls, 6)
  assert.equal(fmt(m.activeMs), '5 min')
})

test('estimate ranks similar titles and reports the spread', () => {
  const past = [
    { url: 'https://github.com/o/r/pull/1', title: 'Grounding: flag claims that do not match the trace', activeMs: 25 * MIN, wallMs: 60 * MIN, shared: 1, at: 0 },
    { url: 'https://github.com/o/r/pull/2', title: 'Shepherd: page through checks', activeMs: 10 * MIN, wallMs: 20 * MIN, shared: 1, at: 0 },
    { url: 'https://github.com/o/r/pull/3', title: 'Sweep of everything', activeMs: 900 * MIN, wallMs: 9000 * MIN, shared: 12, at: 0 },
  ]
  const out = estimate('grounding for claims', past)
  assert.match(out, /2 PRs/) // the 12-PR overview chat is left out
  assert.match(out, /- 25 min active.*pull\/1/)
  assert.doesNotMatch(out, /pull\/2/)
})
