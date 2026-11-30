// Read coverage: conclusions drawn from files the agent mostly didn't read get one correction.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bashReads, coverageCorrectionFor, groundingStats, merge, noteEvent, seenLines } from './coverage.ts'

const dir = mkdtempSync(join(tmpdir(), 'coverage-'))
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
const design = join(dir, 'DESIGN.md'); writeFileSync(design, lines(2221))
const code = join(dir, 'big.ts'); writeFileSync(code, lines(1500))
const small = join(dir, 'notes.md'); writeFileSync(small, lines(80))

let n = 0
// Simulates the stream: a tool call, then its result (Read numbers its lines like Claude Code does).
function read(chat: string, file: string, from: number, to: number, asked?: { offset?: number; limit?: number }) {
  const id = `t${n++}`
  noteEvent(chat, dir, { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file, ...asked } }] } })
  const body = Array.from({ length: to - from + 1 }, (_, i) => `${String(from + i).padStart(6)}\tline ${from + i}`).join('\n')
  noteEvent(chat, dir, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: body }] } })
}
function bash(chat: string, command: string, output: string) {
  const id = `t${n++}`
  noteEvent(chat, dir, { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
  noteEvent(chat, dir, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } })
}

test('the 300-of-2,221 case gets one correction naming what was seen', () => {
  read('a', design, 1, 300, { limit: 300 })
  const fix = coverageCorrectionFor('a', 'The design in DESIGN.md is sound overall; the metrics show the cache works, so I recommend shipping.')
  assert.ok(fix)
  assert.match(fix!, /DESIGN\.md: saw lines 1–300, 300 of 2221 \(14%\)/)
  // Once per file per chat, so it can't loop.
  assert.equal(coverageCorrectionFor('a', 'DESIGN.md says the same thing, so the design holds.'), null)
})

test('reading it all, in chunks or with Bash, passes', () => {
  read('b', design, 1, 1000, { limit: 1000 }); read('b', design, 1001, 2000, { offset: 1001, limit: 1000 })
  bash('b', `cd ${dir} && sed -n '2001,2221p' DESIGN.md`, lines(221).trimEnd())
  assert.equal(coverageCorrectionFor('b', 'DESIGN.md describes a sound design overall.'), null)
})

test('trusts what Read returned over what was asked', () => {
  read('c', design, 1, 250, {}) // asked for the default 2000, got 250 back (token cap)
  assert.ok(coverageCorrectionFor('c', 'According to DESIGN.md the queue is the root cause.'))
})

test('leaves alone edits, small files, unmentioned files, and partial reads of code that is only edited', () => {
  read('d', design, 1, 100); read('d', small, 1, 10); read('d', code, 700, 760)
  assert.equal(coverageCorrectionFor('d', 'Fixed the typo in DESIGN.md and pushed.'), null) // no conclusion
  assert.equal(coverageCorrectionFor('d', 'notes.md says the plan is fine overall.'), null) // under 150 lines
  assert.equal(coverageCorrectionFor('d', 'The design is sound overall.'), null) // no file named
  assert.equal(coverageCorrectionFor('d', 'Changed the retry loop in big.ts:720 and added a test.'), null)
  // Code needs a bigger gap: 61 of 1500 lines, and a verdict about it.
  assert.ok(coverageCorrectionFor('d', 'big.ts is broken: the root cause is the retry loop.'))
})

test('parses the shell reads agents use', () => {
  const r = (c: string) => bashReads(c, dir).map(x => [x.file.replace(dir, '.'), x.from, x.to === Infinity ? 'end' : x.to, x.tail ?? null])
  assert.deepEqual(r('cat DESIGN.md'), [['./DESIGN.md', 1, 'end', null]])
  assert.deepEqual(r(`sed -n '10,40p;100,120p' DESIGN.md`), [['./DESIGN.md', 10, 40, null], ['./DESIGN.md', 100, 120, null]])
  assert.deepEqual(r('head -n 50 DESIGN.md'), [['./DESIGN.md', 1, 50, null]])
  assert.deepEqual(r('head -200 DESIGN.md'), [['./DESIGN.md', 1, 200, null]])
  assert.deepEqual(r('tail -n 30 DESIGN.md'), [['./DESIGN.md', 1, 'end', 30]])
  assert.deepEqual(r('cat DESIGN.md | head -n 80'), [['./DESIGN.md', 1, 80, null]])
  assert.deepEqual(r('cat DESIGN.md | grep cache'), []) // saw grep's output, not the file
  assert.deepEqual(r(`/bin/zsh -lc 'cd sub && cat x.md'`), [['./sub/x.md', 1, 'end', null]]) // Codex wraps commands
})

test('tail counts from the end; output length caps cat', () => {
  bash('e', 'tail -n 100 DESIGN.md', lines(100).trimEnd())
  bash('e', 'cat DESIGN.md', lines(400).trimEnd()) // output truncated at 400 lines
  assert.match(coverageCorrectionFor('e', 'DESIGN.md proposes the wrong design.')!, /saw lines 1–400, 2122–2221, 500 of 2221/)
})

test('range helpers and stats', () => {
  assert.deepEqual(merge([[5, 10], [1, 3], [4, 4], [20, 30]]), [[1, 10], [20, 30]])
  assert.equal(seenLines([[1, 100], [50, 5000]], 2221), 2221)
  const s = groundingStats(0)
  assert.ok(s.checks >= 5 && s.corrected >= 3)
})
