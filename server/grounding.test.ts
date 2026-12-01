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
  assert.ok(flagsOf('The health check takes 0.4 seconds.', [read60, log]).includes('value_not_in_evidence'))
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
