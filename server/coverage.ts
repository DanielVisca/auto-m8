// Read coverage: how much of a file an agent actually saw before it drew conclusions from it.
//
// 2026-11-30: an agent reported "I read about 300 of the 2,221 lines of the design and then built
// conclusions from metrics". Research agrees this is the common failure, not a one-off: models guess
// what's in unread files (FeatureBench, ICLR 2026), are badly overconfident (an agent succeeding 22%
// of the time predicted 77%, arXiv 2602.06948), and in 72% of failed runs the evidence against the
// error was already in reach (arXiv 2611.13254). Telling agents to "read fully" is only an instruction;
// this measures it from what the harness saw and sends one correction, like replycheck.ts does.
//
// The ledger is built from the chat's own stream (Claude and Codex both emit tool_use / tool_result):
//   Read tool: the line numbers in its result (what was really returned, not what was asked for).
//   Bash: cat / sed -n 'a,bp' / head / tail / nl on a file, capped by the lines that came back.
// When a reply names a file it saw only part of, and the reply is conclusion-shaped, the agent gets
// one correction per file per chat: read the rest (or, for huge files, label claims as partial) and
// re-check each conclusion against what it hadn't read. Every check is logged in grounding_checks.
import { readFileSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { all, run } from './db.ts'

type Range = [number, number] // 1-based, inclusive
type Pending = { file: string; tool: 'read' | 'bash'; from: number; to: number; tail?: number }
type Ledger = { files: Map<string, Range[]>; pending: Map<string, Pending[]>; corrected: Set<string> }

const ledgers = new Map<string, Ledger>()
const ledger = (id: string) => {
  let l = ledgers.get(id)
  if (!l) ledgers.set(id, l = { files: new Map(), pending: new Map(), corrected: new Set() })
  return l
}

run(`create table if not exists grounding_checks (conversation_id text not null, at integer not null, file text not null,
  total integer not null, seen integer not null, conclusive integer not null, corrected integer not null)`)

export const DOC_EXT = new Set(['.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc', '.org', '.tex', ''])
const SKIP_EXT = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ipynb', '.zip', '.gz', '.lock', '.min.js', '.map'])
export const LIMITS = { doc: { minLines: 150, minRatio: 0.8 }, code: { minLines: 600, minRatio: 0.3 }, huge: 5000 }
const READ_DEFAULT = 2000

export function merge(ranges: Range[]): Range[] {
  const s = ranges.filter(r => r[1] >= r[0]).sort((a, b) => a[0] - b[0]), out: Range[] = []
  for (const r of s) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out
}
export const seenLines = (ranges: Range[], total: number) => merge(ranges.map(([a, b]) => [Math.max(1, a), Math.min(total, b)] as Range)).reduce((n, [a, b]) => n + Math.max(0, b - a + 1), 0)

const unquote = (s: string) => s.replace(/^['"]|['"]$/g, '')
// Shell words, keeping quoted strings together. Good enough for the commands agents use to read files.
const words = (s: string) => (s.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map(unquote)

// What a shell command reads, as files with line ranges. Pipelines into a filter (grep, awk, wc…)
// don't count: the agent saw the filter's output, not the file. A trailing `| head -n N` caps it.
export function bashReads(command: string, cwd: string): Pending[] {
  let cmd = command.trim()
  const wrapped = cmd.match(/^\/bin\/(?:zsh|bash|sh) -l?c (['"])([\s\S]*)\1$/)
  if (wrapped) cmd = wrapped[2]
  const out: Pending[] = []
  let dir = cwd
  for (const stmt of splitOutsideQuotes(cmd, ['&&', '||', ';', '\n'])) {
    const pipes = splitOutsideQuotes(stmt, ['|']).map(s => s.trim()).filter(Boolean)
    if (!pipes.length) continue
    const w = words(pipes[0])
    if (w[0] === 'cd' && w[1]) { dir = resolvePath(w[1], dir); continue }
    let cap = Infinity
    if (pipes.length > 1) {
      const rest = pipes.slice(1)
      if (rest.length !== 1) continue
      const hw = words(rest[0])
      if (hw[0] !== 'head') continue
      cap = headCount(hw.slice(1)) ?? 10
    }
    const files = (args: string[]) => args.filter(a => !a.startsWith('-') && a !== '>' && !/^\d+$/.test(a)).map(f => resolvePath(f, dir))
    const add = (file: string, from: number, to: number, tail?: number) => out.push({ file, tool: 'bash', from, to: Math.min(to, from + cap - 1), tail })
    switch (w[0]) {
      case 'cat': case 'nl': case 'bat': for (const f of files(w.slice(1))) add(f, 1, Infinity); break
      case 'head': { const n = headCount(w.slice(1)) ?? 10; for (const f of files(w.slice(1).filter(a => a !== String(n)))) add(f, 1, n); break }
      case 'tail': {
        const a = w.slice(1), i = a.findIndex(x => x === '-n'), v = i >= 0 ? a[i + 1] : a.find(x => /^-\d+$/.test(x))?.slice(1)
        const fs = files(a.filter((x, j) => !(i >= 0 && j === i + 1)))
        for (const f of fs) v?.startsWith('+') ? add(f, Number(v.slice(1)), Infinity) : add(f, 1, Infinity, Number(v ?? 10))
        break
      }
      case 'sed': {
        if (!w.includes('-n')) break
        const script = w.find((x, j) => j > 0 && x !== '-n' && /\d+(?:,\d+)?p/.test(x))
        if (!script) break
        const target = w[w.length - 1]
        if (target === script) break
        for (const m of script.matchAll(/(\d+)(?:,(\d+|\$))?p/g)) add(resolvePath(target, dir), Number(m[1]), m[2] === '$' ? Infinity : Number(m[2] ?? m[1]))
        break
      }
    }
  }
  return out
}
// Split on separators that sit outside quotes (sed -n '1,5p;9,12p' keeps its ;).
function splitOutsideQuotes(s: string, seps: string[]): string[] {
  const out: string[] = []
  let cur = '', q = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (q) { if (ch === q) q = ''; cur += ch; continue }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue }
    const sep = seps.find(x => s.startsWith(x, i) && !(x === '|' && (s[i + 1] === '|' || s[i - 1] === '|')))
    if (sep) { out.push(cur); cur = ''; i += sep.length - 1; continue }
    cur += ch
  }
  out.push(cur)
  return out
}
function headCount(args: string[]): number | null {
  const i = args.indexOf('-n')
  if (i >= 0 && /^\d+$/.test(args[i + 1] ?? '')) return Number(args[i + 1])
  const d = args.find(a => /^-\d+$/.test(a))
  return d ? Number(d.slice(1)) : null
}
const resolvePath = (p: string, cwd: string) => {
  const q = p.replace(/^~(?=\/|$)/, process.env.HOME ?? '~')
  return isAbsolute(q) ? q : resolve(cwd, q)
}

const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((x: any) => typeof x === 'string' ? x : x?.type === 'text' ? String(x.text ?? '') : '').join('\n') : ''

// Feed every chat event through here (chat.ts emit).
export function noteEvent(chatId: string, cwd: string, ev: any) {
  const blocks = ev?.message?.content
  if (!Array.isArray(blocks)) return
  if (ev.type === 'assistant') {
    for (const b of blocks) {
      if (b?.type !== 'tool_use' || !b.id) continue
      const input = b.input ?? {}
      let reads: Pending[] = []
      if (b.name === 'Read' && typeof input.file_path === 'string') {
        const from = Number(input.offset) > 0 ? Number(input.offset) : 1
        reads = [{ file: resolvePath(input.file_path, cwd), tool: 'read', from, to: from + (Number(input.limit) > 0 ? Number(input.limit) : READ_DEFAULT) - 1 }]
      } else if (b.name === 'Bash' && typeof input.command === 'string') reads = bashReads(input.command, cwd)
      if (reads.length) ledger(chatId).pending.set(b.id, reads)
    }
  } else if (ev.type === 'user') {
    const l = ledgers.get(chatId)
    if (!l) return
    for (const b of blocks) {
      if (b?.type !== 'tool_result') continue
      const reads = l.pending.get(b.tool_use_id)
      if (!reads) continue
      l.pending.delete(b.tool_use_id)
      if (b.is_error) continue
      const text = textOf(b.content)
      for (const r of reads) {
        let range: Range | null = null
        if (r.tool === 'read') {
          // Read numbers each line ("  123\t…" or "123→…"): trust what came back over what was asked.
          const nums = [...text.matchAll(/^\s*(\d+)[\t→]/gm)].map(m => Number(m[1]))
          if (nums.length) range = [nums[0], nums[nums.length - 1]]
        } else {
          const got = reads.length === 1 ? text.split('\n').length : Infinity // several files in one cat: can't split the output
          if (r.tail) {
            const total = lineCount(r.file)
            if (total) range = [Math.max(1, total - Math.min(r.tail, got) + 1), total]
          } else range = [r.from, Math.min(r.to, r.from + got - 1)]
        }
        if (range) l.files.set(r.file, [...(l.files.get(r.file) ?? []), range])
      }
    }
  }
}

const lineCache = new Map<string, { mtime: number; n: number }>()
export function lineCount(file: string): number | null {
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size > 20 * 1024 * 1024) return null
    const hit = lineCache.get(file)
    if (hit && hit.mtime === st.mtimeMs) return hit.n
    const s = readFileSync(file, 'utf8')
    const n = s.length ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0
    lineCache.set(file, { mtime: st.mtimeMs, n })
    return n
  } catch { return null }
}

// Conclusion-shaped: the reply judges, explains or recommends, rather than reporting an edit.
const CONCLUDES = /\b(?:design|architecture|root cause|caused by|conclu\w*|verdict|finding|findings|recommend\w*|the (?:doc|spec|plan|rfc|proposal)|proposes|describes|says|states|according to|so the|this means|overall|is (?:wrong|right|sound|broken|missing|fine)|doesn't (?:handle|cover|account)|should (?:be|use|not))\b/i

export type Gap = { file: string; total: number; seen: number; ranges: Range[]; doc: boolean }

export function gapsIn(chatId: string, reply: string): { gaps: Gap[]; checked: Gap[]; conclusive: boolean } {
  // File names don't count as wording ("DESIGN.md" isn't a judgement about a design).
  const l = ledgers.get(chatId), conclusive = CONCLUDES.test(reply.replace(/[\w~./-]*\.[A-Za-z]\w*(?::\d+)?/g, ' '))
  const gaps: Gap[] = [], checked: Gap[] = []
  if (!l || !reply) return { gaps, checked, conclusive }
  for (const [file, ranges] of l.files) {
    const ext = extname(file).toLowerCase()
    if (SKIP_EXT.has(ext)) continue
    const name = basename(file)
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (!new RegExp(`(?:^|[^\\w.-])${esc}(?![\\w-])`).test(reply)) continue
    const total = lineCount(file)
    if (!total) continue
    const doc = DOC_EXT.has(ext), lim = doc ? LIMITS.doc : LIMITS.code
    if (total < lim.minLines) continue
    const merged = merge(ranges.map(([a, b]) => [a, Math.min(b, total)] as Range))
    const g: Gap = { file, total, seen: seenLines(merged, total), ranges: merged, doc }
    checked.push(g)
    if (conclusive && g.seen / total < lim.minRatio && !l.corrected.has(file)) gaps.push(g)
  }
  return { gaps, checked, conclusive }
}

const fmtRanges = (r: Range[]) => r.map(([a, b]) => a === b ? `${a}` : `${a}–${b}`).join(', ')

export const COVERAGE_CORRECTION = (gaps: Gap[]) => `⏰ auto-m8 check: your last reply drew conclusions from files you only partly read:
${gaps.map(g => `- ${g.file}: saw lines ${fmtRanges(g.ranges)}, ${g.seen} of ${g.total} (${Math.round(100 * g.seen / g.total)}%)`).join('\n')}
Conclusions about a file you mostly haven't read are guesses about the unread part. Now:
1. Read the unread lines (Read with offset/limit, in chunks).${gaps.some(g => g.total > LIMITS.huge) ? ` For files over ${LIMITS.huge} lines, read the sections that bear on your conclusions (find them with Grep or the headings), and mark any claim that still rests on unread parts as "partial (lines a–b of N)".` : ''}
2. Hunt for what would make your conclusions wrong: anything in the new lines that contradicts, narrows or changes one of them.
3. Reply briefly: which conclusions held, which changed and why, quoting the lines that decided it. If none changed, say so in one line.
If you didn't actually conclude anything about these files (you only edited or named them), say so in one line.`

// One correction per file per chat; every check (pass or fail) is logged for the grounding rate.
export function coverageCorrectionFor(chatId: string, reply: string, now = Date.now()): string | null {
  const { gaps, checked, conclusive } = gapsIn(chatId, reply)
  for (const g of checked) {
    const fix = gaps.includes(g)
    try { run('insert into grounding_checks (conversation_id, at, file, total, seen, conclusive, corrected) values (?, ?, ?, ?, ?, ?, ?)', chatId, now, g.file, g.total, g.seen, conclusive ? 1 : 0, fix ? 1 : 0) } catch {}
  }
  if (!gaps.length) return null
  const l = ledger(chatId)
  for (const g of gaps) l.corrected.add(g.file)
  return COVERAGE_CORRECTION(gaps)
}

export function forgetChat(chatId: string) { ledgers.delete(chatId) }
// The lines each file has shown this chat so far (grounding.ts checks claims against them).
export const readRanges = (chatId: string): Map<string, Range[]> => new Map([...(ledgers.get(chatId)?.files ?? new Map())].map(([f, r]) => [f, merge(r)]))

// For /api/grounding: how often conclusion-shaped replies leaned on partly read files.
export function groundingStats(sinceMs: number) {
  return all<{ checks: number; conclusive: number; corrected: number; chats: number }>(
    `select count(*) as checks, sum(conclusive) as conclusive, sum(corrected) as corrected, count(distinct conversation_id) as chats
     from grounding_checks where at >= ?`, sinceMs)[0]
}
