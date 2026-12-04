import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyze, atomsOf, sentences } from './grounding.ts'

const ws = mkdtempSync(join(tmpdir(), 'grounding-'))
const design = join(ws, 'design.md')
const lines = Array.from({ length: 2500 }, (_, i) => `filler line ${i + 1}`)
lines[25] = 'Raw events are kept for **90 days** in every region.'
lines[2499] = 'EU raw events are now kept for **30 days**.'
writeFileSync(design, lines.join('\n') + '\n')
const read60 = { id: 'r1', name: 'Read', input: { file_path: design, limit: 60 }, output: lines.slice(0, 60).map((l, i) => `${i + 1}\t${l}`).join('\n') }
const ranges = new Map([[design, [[1, 60]] as [number, number][]]])
const flagsOf = (reply: string, spans: any[] = [read60], extra: Partial<{ user: string; memory: string; reported: boolean }> = {}) =>
  analyze(reply, spans.map(s => ({ ...s })), extra.user ?? '', ws, ranges, extra.reported ?? true, extra.memory ?? '').flags.map(f => f.flag)

test('splits replies into sentences and values', () => {
  assert.deepEqual(sentences('**Summary:**\n- EU is 30 days. US stays at 90 days.\n| a | b |'), ['EU is 30 days.', 'US stays at 90 days.'])
  assert.deepEqual(atomsOf('Merged at 06:52 UTC as `f5f2b3f9` on 2026-11-10 (design.md:26).').map(a => a.kind), ['date', 'time', 'file_line', 'id'])
})

test('a value read from a tool is evidence; one from nowhere is flagged', () => {
  assert.deepEqual(flagsOf('Raw events are kept for 90 days per design.md line 26.'), []) // pinned to a line it read
  assert.ok(flagsOf('The audit log job was moved on 2026-10-05.').includes('value_not_in_evidence'))
  assert.deepEqual(flagsOf('The audit log job was moved on 2026-10-05.', [read60], { user: 'it moved on 2026-10-05' }), [])
  assert.deepEqual(flagsOf('The audit log job was moved on 2026-10-05.', [read60], { memory: 'moved 2026-10-05' }), [])
  assert.deepEqual(flagsOf('I think it moved on 2026-10-05.'), []) // hedged
  assert.deepEqual(flagsOf('It moved on 2026-10-05.', [read60], { reported: false }), []) // no tool calls this turn: ideas, not a report
})

test('numbers match whole, not inside other numbers', () => {
  const log = { id: 'l1', name: 'Bash', input: { command: 'tail log' }, output: '2026-11-10T22:13:40.410Z user ping' }
  assert.ok(flagsOf('The health check takes 0.43 seconds.', [read60, log]).includes('value_not_in_evidence'))
  assert.ok(!flagsOf('The health check takes 0.4 seconds.', [read60, log]).includes('value_not_in_evidence')) // one digit: too vague to call made up
  const health = { id: 'h1', name: 'Bash', input: { command: 'curl health' }, output: 'health 0.407636s' }
  assert.ok(!flagsOf('The health check takes 0.407636 seconds.', [read60, health]).includes('value_not_in_evidence'))
})

test('cited lines must have been returned', () => {
  assert.ok(flagsOf('design.md line 2500 sets EU to 30 days.').includes('cited_unseen'))
  const grep = { id: 'g1', name: 'Grep', input: { pattern: 'EU', path: ws }, output: `${design}:2500:EU raw events are now kept for 30 days.` }
  assert.ok(!flagsOf('The amendment is at design.md:2500.', [read60, grep]).includes('cited_unseen'))
})

test('process claims are checked against the trace', () => {
  assert.ok(flagsOf('I read the whole design.md.').includes('process_claim_overstated'))
  assert.ok(flagsOf('I searched the repo for callers.').includes('process_claim_unbacked'))
  assert.ok(flagsOf('I read config.yaml carefully.').includes('process_claim_unbacked'))
})

test('absence claims need a search', () => {
  assert.ok(flagsOf('Nothing else uses the retention table.').includes('negative_without_search'))
  const grep = { id: 'g2', name: 'Grep', input: { pattern: 'retention_table', path: ws }, output: '' }
  assert.ok(!flagsOf('Nothing else uses the retention table.', [read60, grep]).includes('negative_without_search'))
  assert.ok(!flagsOf('Claims like "nothing else uses this table" are the hardest to ground.').includes('negative_without_search')) // a quoted example
  assert.ok(!flagsOf('Nothing else uses the retention table.', [read60], { reported: false }).includes('negative_without_search')) // no work this turn: ideas

  // "either" points at the sentence before; restating a fetched PR body is evidence.
  const reply = 'It adds a pool (`FairSharePool`) and a runner (`run_queries`). Nothing uses either yet.'
  assert.ok(flagsOf(reply).includes('negative_without_search'))
  const body = { id: 'b1', name: 'Bash', input: { command: 'gh pr view 1' }, output: '- Nothing uses either yet. The next PR adopts them.' }
  assert.ok(!flagsOf(reply, [read60, body]).includes('negative_without_search'))
  const grepPool = { id: 'g3', name: 'Grep', input: { pattern: 'FairSharePool', path: ws }, output: '' }
  assert.ok(!flagsOf(reply, [read60, grepPool]).includes('negative_without_search'))
})

test('whole-file conclusions need the file read; a pinned line does not', () => {
  assert.ok(flagsOf('Overall the design.md policy is the same in every region.').includes('partial_read'))
  assert.ok(!flagsOf('design.md:26 says raw events are kept for 90 days.').includes('partial_read'))
})

// Each case is a real false flag from the 2026-12-03 audit of all 381 value_not_in_evidence flags.
test('values are matched by meaning, not characters', () => {
  const bash = (output: string, command = 'query') => ({ id: 'x' + Math.random(), name: 'Bash', input: { command }, output })
  const clean = (reply: string, out: string, command?: string) => !flagsOf(reply, [read60, bash(out, command)]).includes('value_not_in_evidence')
  assert.ok(clean('Only 711 of 22,188 runs set provenance.', 'only 711 of 22,188 MetricsQuery runs')) // separators on both sides
  assert.ok(clean('Only 711 of 22,188 runs set provenance.', '{"total": 22188, "set": 711}'))
  assert.ok(clean('Snuffle 422s peaked at 0.018/s.', '[1795001523.925,"0.018293565780544505"]')) // rounded as written
  assert.ok(clean('Warm loads: v1 p95 is 1,465 ms.', '{"p95_seconds": 1.4652}')) // another unit
  assert.ok(clean('There is 8.1 GB compressed.', 'PhysMem: 47G used (8105M compressor)')) // M vs GB
  assert.ok(clean('It came from #136678.', 'https://github.com/acme/posthog/pull/136678#issuecomment-1')) // an id in another form
  assert.ok(clean('https://github.com/acme/posthog/pull/143104 is waiting on review.', '{"reviewDecision":"REVIEW_REQUIRED"}', 'gh pr view 143104 --json reviewDecision')) // named in its own call
  assert.ok(clean('Now at commit 37648e80.', 'abc 37648e80f1d2c3b4a5 Fix deps'))
  assert.ok(clean('Only 3.2% of runs set it (711 of 22,188).', 'only 711 of 22,188 MetricsQuery runs')) // worked out: 711 / 22188
  assert.ok(clean('Hits will settle near 3%.', 'nothing relevant')) // one digit: not judged
  assert.ok(clean('Size: keep each PR under 1,200 lines.', 'nothing relevant')) // round limit
  assert.ok(clean('Perch brings me back when it merges, or at 09:20 if it has not.', 'nothing relevant')) // its own schedule
  const thread = { id: 's1', name: 'mcp__slack__read', input: { channel: 'C0123ABCDEF' }, output: '{"ts":"1794862987.539799","text":"hello"}' }
  assert.ok(!flagsOf('Her thread: https://example.slack.com/archives/C0123ABCDEF/p1794862987539799', [read60, thread]).includes('value_not_in_evidence'))
})

test('a value repeated from its own earlier text is not new, and is flagged at most once', () => {
  const r = analyze('PR #143104 is ready.', [read60], '', ws, ranges, true, '', 'Earlier: queued #143104 for review.')
  assert.deepEqual(r.flags, [])
  assert.equal(r.claims[0].atoms.find(a => a.text === '#143104')?.origin, 'restated')
})

test('made-up values are still caught', () => {
  const out = { id: 'o1', name: 'Bash', input: { command: 'q' }, output: 'only 711 of 22,188 runs; p95 1.4652 s; https://github.com/acme/posthog/pull/136678' }
  const flagged = (reply: string) => flagsOf(reply, [read60, out]).includes('value_not_in_evidence')
  assert.ok(flagged('Only 711 of 22,618 runs set provenance.')) // one digit changed
  assert.ok(flagged('Warm loads: v1 p95 is 1,965 ms.'))
  assert.ok(flagged('It came from #136679.'))
  assert.ok(flagged('Only 4.7% of runs set it.')) // not a ratio of anything it had
  assert.ok(flagged('The schema build took 48.6% of cold worker time.'))
})

// From a mutation test: change one digit of a value the checker grounded and check it again. Before
// these rules 7 in 10 changed values still "matched" something: a line-number gutter, a hash, a date,
// any pair of numbers in a big output, or a screenshot from hours earlier.
test('chance matches do not ground a value', () => {
  const bash = (output: string) => ({ id: 'c' + Math.random(), name: 'Bash', input: { command: 'q' }, output })
  const flagged = (reply: string, out: string) => flagsOf(reply, [read60, bash(out)]).includes('value_not_in_evidence')
  assert.ok(flagged('The handler is 533 lines long.', '  141\t      <circle cx="533" cy="404" r="4"/>\n  142\t<g/>\n' + Array.from({ length: 300 }, (_, i) => `<p x="${100 + i * 3}"/>`).join('\n'))) // an svg coordinate among hundreds
  assert.ok(flagged('It took 307 ms.', '  307\tconst x = 1')) // a Read gutter
  assert.ok(flagged('We saw 2,026 errors.', 'f220068e 2026-11-25T20:26:46-08:00 fix(tracing)')) // a date
  assert.ok(flagged('Worker 9666 crashed twice.', 'branch perch/helper-9666f898')) // part of a slug
  assert.ok(flagged('Total is 8.7 seconds.', Array.from({ length: 200 }, (_, i) => String(i)).join(' '))) // some pair of 200 numbers sums to it
})

test('numbers in JSON, tables and links still ground', () => {
  const bash = (output: string) => ({ id: 'j' + Math.random(), name: 'Bash', input: { command: 'q' }, output })
  const clean = (reply: string, out: string) => !flagsOf(reply, [read60, bash(out)]).includes('value_not_in_evidence')
  assert.ok(clean('On the new head, 163 checks pass.', '[{"b":"pass","f":[],"n":163},{"b":"pending","n":4}]'))
  assert.ok(clean('Sherlock ran 70 then 171 traces.', '[["aio_sherlockhog","2026-11-09",70,103],["aio_sherlockhog","2026-11-16",171,277]]')) // 171,277 is two values
  assert.ok(clean('Size passed at 1071 substantive lines.', '| size | ✓ | 1071L, 29F substantive |'))
  assert.ok(clean('Approve docs 22298 first.', 'Approve https://github.com/acme/docs/pull/22298 (docs)'))
  assert.ok(clean('The check is the block at 991–999.', '  990\t}\n  991\tif (stale) {\n  999\t}')) // a line claim is grounded by the gutter
  assert.ok(clean('Master bumped pymssql from 2.3.11 to 2.4.6.', '"pymssql==2.4.6"')) // a version is not the number 2.4
})

test('times match by instant; screenshots are unverifiable, not made up', () => {
  const bash = (output: string) => ({ id: 't' + Math.random(), name: 'Bash', input: { command: 'q' }, output })
  const clean = (reply: string, out: string) => !flagsOf(reply, [read60, bash(out)]).includes('value_not_in_evidence')
  assert.ok(clean('Answers were showing up at 22:28 UTC.', '{"timestamp":"2026-11-18T22:28:00.569Z"}'))
  assert.ok(clean('It went live at 05:10 UTC.', '{"deployed_at": 1795065000}')) // epoch seconds: 2026-11-19 05:10 UTC
  assert.ok(!clean('The most recent was at 11:24.', '"timestamp":"2026-11-24T02:11:24.607Z"')) // 11:24 there is minutes:seconds
  const shot = { id: 'p1', name: 'mcp__browser__screenshot', input: {}, output: '', image: true }
  const r = analyze('The tiles now show 596,159 visitors.', [read60, shot], '', ws, ranges, true, '')
  assert.deepEqual(r.flags, [])
  assert.equal(r.claims[0].atoms[0].origin, 'unverifiable')
  assert.deepEqual(atomsOf('Most are https://github.com/acme/posthog/pull/<n> on perch/helper-9666f898.').map(a => a.kind), []) // a template and a branch name
  assert.equal(atomsOf('The load average reached 183, and gh failed.')[0].text, '183')
})

test('more real forms: gh tables, escaped links, truncation, file:line:col', () => {
  const sp = (output: string, command = 'q') => ({ id: 'z' + Math.random(), name: 'Bash', input: { command }, output })
  const clean = (reply: string, s: any) => !flagsOf(reply, [read60, s]).includes('value_not_in_evidence')
  assert.ok(clean('It uses the scorecard from https://github.com/acme/posthog/pull/138305.', sp('138305\tmove the backend\tMERGED', 'gh pr list --author @me')))
  assert.ok(clean('See the RFC https://github.com/acme/rfcs/pull/1287/changes.', sp('{"url":"https:\\/\\/github.com\\/acme\\/rfcs\\/pull\\/1287\\/changes"}')))
  assert.ok(clean('The load average reached 183, and gh failed.', sp('load averages: 183.57 104.06 57.75')))
  assert.deepEqual(atomsOf('It panics at tests/common/mod.rs:35:60 in CI.').filter(a => a.kind === 'time'), [])
})
