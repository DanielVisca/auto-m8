// What a value in a reply means, and whether anything the agent saw says the same thing.
//
// grounding.ts used to look for a value's characters in tool output. An audit of all 381
// "not in anything it saw" flags (2026-12-03, grounding-lab/audit) found none that were made up:
// 65% were in a tool result the matcher missed, the rest were values the agent typed into its own
// tool calls or repeated from its own earlier reply. The misses were all representation:
//   "22,188" vs 22188 · "0.018" vs 0.018293565780544505 · "#136678" vs pull/136678
//   "1,465 ms" vs 1.465 (seconds) · "8 GB" vs 8105M · "3%" (one digit: never matchable)
// So values are compared by meaning: a number is a quantity written to some precision in some unit,
// an id is the thing it names. Everything here is deterministic and explains its match.

// ---------- numbers ----------
type Dim = 'time' | 'bytes' | 'pct' | 'plain'
export type Quantity = { v: number; prec: number; sig: number; dim: Dim; text: string }

const TIME: Record<string, number> = { ns: 1e-9, 'µs': 1e-6, us: 1e-6, ms: 1e-3, s: 1, sec: 1, secs: 1, second: 1, seconds: 1, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, day: 86400, days: 86400, week: 604800, weeks: 604800 }
const BYTES: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, k: 1e3, m: 1e6, g: 1e9 }
const COUNT: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9 }

// "1,465 ms" → 1.465 s ± 0.0005 s, 4 significant digits.
export function parseQuantity(text: string): Quantity | null {
  const m = text.replace(/,/g, '').match(/^(-?\d+(?:\.(\d+))?)\s?([a-zµ%×]*)$/i)
  if (!m) return null
  const n = Number(m[1]), dec = m[2]?.length ?? 0
  const unit = /^[1-5]\d\ds$/.test(text) ? '' : m[3].toLowerCase()
  const digits = m[1].replace(/^-?0*\.?0*/, '').replace('.', '')
  const sig = dec ? digits.length : digits.replace(/0+$/, '').length || 1 // 1,200 has 2; 0.050 has 2
  let dim: Dim = 'plain', f = 1
  if (unit === '%') dim = 'pct'
  else if (unit in TIME && unit !== 'm') { dim = 'time'; f = TIME[unit] }
  else if (/^(?:[kmgt]i?b|b)$/.test(unit)) { dim = 'bytes'; f = BYTES[unit] }
  else if (unit in COUNT) f = COUNT[unit]
  else if (unit && !/^[x×]$/.test(unit)) return null
  return { v: n * f, prec: 10 ** -dec * f, sig, dim, text }
}

// Too vague to call made up: "3%", "7 s", "1,200". An honest agent writes those from memory or
// rounds them; and a single digit would match something in any large output by chance.
export const specific = (q: Quantity) => !LABEL.test(q.text) && (q.sig >= 3 || (q.sig >= 2 && q.prec < q.v / 10 && /\./.test(q.text)))
// Labels, not measurements: HTTP status classes ("422s", "5xx" is not a number), years ("2026").
const LABEL = /^(?:[1-5]\d\ds|(?:19|20)\d\d)$/

// Every number in a text (with thousands separators, exponents and k/M/G suffixes), sorted.
const NUM = /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?:\s?([kKmMgG])(?![a-zA-Z]))?/g
const numCache = new Map<string, Float64Array>()
export function numbersIn(text: string): Float64Array {
  const hit = numCache.get(text)
  if (hit) return hit
  const out: number[] = []
  for (const m of text.matchAll(NUM)) {
    const x = Number(m[0].replace(/,/g, '').replace(/\s?[kKmMgG]$/, ''))
    if (!Number.isFinite(x)) continue
    out.push(x)
    // "70,103" is seventy thousand in prose and two values in a JSON array: keep both readings.
    if (m[0].includes(',')) for (const part of m[0].split(',')) out.push(Number(part.replace(/\s?[kKmMgG]$/, '')))
    if (m[1]) out.push(x * ({ k: 1e3, m: 1e6, g: 1e9 } as any)[m[1].toLowerCase()])
  }
  const arr = Float64Array.from(out).sort()
  if (text.length > 2000) { numCache.set(text, arr); if (numCache.size > 600) numCache.delete(numCache.keys().next().value!) }
  return arr
}

// Units the evidence might be in, as factors to the claim's base unit.
const SCALES: Record<Dim, number[]> = {
  plain: [1],
  pct: [1, 100], // 3.2 or 0.032
  time: [1, 1e-3, 1e-6, 1e-9, 60, 3600, 86400], // seconds, ms, µs, ns, minutes, hours, days
  bytes: [1, 1e3, 1e6, 1e9, 1e12, 1024, 1024 ** 2, 1024 ** 3, 1024 ** 4],
}
const anyWithin = (sorted: Float64Array, lo: number, hi: number) => {
  let a = 0, b = sorted.length
  while (a < b) { const mid = (a + b) >> 1; if (sorted[mid] < lo) a = mid + 1; else b = mid }
  return a < sorted.length && sorted[a] <= hi ? sorted[a] : null
}
export type NumMatch = { x: number; scale: number; how: 'exact' | 'rounded' | 'unit' }
// The claim, as written, is what some evidence number rounds to: 0.018 ← 0.0182935…, 8 GB ← 8105 MB.
export function matchQuantity(q: Quantity, nums: Float64Array): NumMatch | null {
  const half = q.prec / 2 + Math.abs(q.v) * 1e-9
  for (const s of SCALES[q.dim]) {
    // Rounded (183.4 → 183) or cut off (183.57 → 183): both are honest ways to write what it saw.
    const lo = (q.v - half) / s, hi = (q.v >= 0 ? q.v + q.prec - Math.abs(q.v) * 1e-9 : q.v + half) / s
    const x = anyWithin(nums, Math.min(lo, hi), Math.max(lo, hi))
    if (x == null) continue
    return { x, scale: s, how: s !== 1 ? 'unit' : x === q.v ? 'exact' : 'rounded' }
  }
  return null
}

// ---------- where a value sits: chance matches don't count ----------
// A mutation test (change one digit of a grounded value, re-check it) passed 3 in 10 changed values,
// because a 3-digit number is somewhere in any big output: a line-number gutter ("130\tconst x"), a hash
// (d2d7db401e), an svg coordinate. So a match has to be a number standing on its own, in a unit that
// agrees with the claim, and (unless the value is distinctive) next to a word the claim also uses.
const UNIT_RE = String.raw`(?:ns|µs|us|ms|sec|secs|seconds?|mins?|minutes?|hrs?|hours?|days?|weeks?|[kKMGT]i?B|bytes?|bn|[kKmMgGbBsh%x×])`
// A number on its own: not inside a hash or slug (ee04e1585acb, helper-9666), not the minutes of a
// time (12:30); but "n":163, pull/22298, #142503 and 117L are numbers.
const NUMPOS = new RegExp(String.raw`(?<![\w.]|\w:|[a-zA-Z]-)-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?(?:\s?(${UNIT_RE}))?(?![a-zA-Z]*\d|_|[./]\d)`, 'g')
// Dates and timestamps are not quantities: 2026-11-25 is not 2,026.
const DATES = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g
// Line-number gutters: `cat -n` / Read ("  130\t"), grep -n ("src/a.ts:130:", "130-"), file:line refs.
const GUTTER = /^[ \t]*\d+(?:\t|[:-](?!\d))|[\w)\]]\.[a-z]{1,5}:\d+(?::\d+)?/gim
// 22,188 → [22188]; 70,103 → [70103, 70, 103] (a JSON array has no thousands separators).
function readings(body: string): [number, number][] {
  const out: [number, number][] = [[Number(body.replace(/,/g, '')), 0]]
  if (body.includes(',')) { let off = 0; for (const part of body.split(',')) { out.push([Number(part), off]); off += part.length + 1 } }
  return out.filter(([x]) => Number.isFinite(x))
}
const STOPW = new Set('that this with from were have been than then they them their there what when which while about after before into over under more less most least each every some other only also just very much many such like your will would could should does done made make takes took went still well here where being across total about around between'.split(' '))
export const anchorWords = (sentence: string) => [...new Set((sentence.toLowerCase().match(/[a-z][a-z_]{3,}/g) ?? []).filter(w => !STOPW.has(w)).map(w => w.slice(0, 5)))]
// "Distinctive": 4+ significant digits (22,188; 0.01829; 1,465 ms). The chance that a random number in an
// output lands in its rounding interval is small; for 183 or 0.43 it isn't.
export const distinctive = (q: Quantity) => q.sig >= 4
const CHANCE = 0.05
const countIn = (sorted: Float64Array, lo: number, hi: number) => {
  const at = (v: number) => { let a = 0, b = sorted.length; while (a < b) { const m = (a + b) >> 1; if (sorted[m] < v) a = m + 1; else b = m } return a }
  return at(hi) - at(lo)
}
export type Located = NumMatch & { index: number; anchored: string }
export function locateQuantity(q: Quantity, text: string, anchors: string[], opts: { lines?: boolean } = {}): Located | null {
  if (!text || !matchQuantity(q, numbersIn(text))) return null // fast reject
  const blank = (g: string) => ' '.repeat(g.length)
  let clean = DATES.test(text) ? text.replace(DATES, blank) : text
  DATES.lastIndex = 0
  // A claim about lines ("read 869–1012", "postgres.rs:123") is grounded by the gutter; others aren't.
  if (!opts.lines && (clean.includes('\t') || /\.[a-z]{1,5}:\d/i.test(clean) || /^[ \t]*\d+[:-]/m.test(clean))) clean = clean.replace(GUTTER, blank)
  const half = q.prec / 2 + Math.abs(q.v) * 1e-9
  const lo = q.v - half, hi = q.v >= 0 ? q.v + q.prec - Math.abs(q.v) * 1e-9 : q.v + half
  const inRange = (x: number) => x >= lo && x <= hi
  for (const m of clean.matchAll(NUMPOS)) {
    const u = m[1] ?? '', body = m[0].slice(0, m[0].length - u.length).trim()
    for (const [x, off] of readings(body)) {
    const i = m.index! + off
    const eq = u ? parseQuantity(`${x}${/^[kmgb]$/i.test(u) ? u.toLowerCase() : u}`) : null
    let hit: { x: number; scale: number } | null = null
    if (eq && eq.dim !== 'plain' && q.dim !== 'plain') { if (eq.dim === q.dim && inRange(eq.v)) hit = { x, scale: eq.v / x || 1 } }
    else if (eq && eq.dim !== 'plain' && q.dim === 'plain') { if (inRange(x)) hit = { x, scale: 1 } }
    else {
      const xs = eq && eq.v !== x ? [x, eq.v] : [x]
      for (const v of xs) for (const s of SCALES[q.dim]) if (!hit && inRange(v * s)) hit = { x: v, scale: s }
    }
    if (!hit) continue
    // Agreeing explicit units are context enough ("1.47 s" for "1,465 ms"); otherwise a shared word on the
    // same line or the two above it (a table header, a JSON key), unless the value is distinctive.
    let anchored = eq && eq.dim !== 'plain' && eq.dim === q.dim ? 'unit' : distinctive(q) ? 'distinctive' : ''
    if (!anchored && anchors.length) {
      const ls = clean.lastIndexOf('\n', i - 1), p1 = ls < 0 ? -1 : clean.lastIndexOf('\n', ls - 1), p2 = p1 < 0 ? -1 : clean.lastIndexOf('\n', p1 - 1)
      const le = clean.indexOf('\n', i)
      const win = clean.slice(Math.max(p2 + 1, i - 300), Math.min(le < 0 ? clean.length : le, i + 300)).toLowerCase()
      const w = anchors.find(a => win.includes(a)); if (w) anchored = w
    }
    // Or chance can't explain it: few numbers of that size in this text, so landing in the claim's
    // rounding interval by accident is unlikely ([ts,"0.018293…"] for "0.018/s": 1 number, p≈0.02).
    if (!anchored) {
      const e = Math.floor(Math.log10(Math.abs(hit.x) || 1)), b0 = 10 ** e, b1 = 10 ** (e + 1)
      const nums = numbersIn(clean), n = countIn(nums, b0, b1) + countIn(nums, -b1, -b0)
      // Each unit tried is another chance to hit by accident (7547 for "7.5 s" as ms), so scale by them.
      if (n * ((hi - lo) / hit.scale) / (b1 - b0) * SCALES[q.dim].length < CHANCE) anchored = 'rare'
    }
    if (!anchored) continue
    return { x: hit.x, scale: hit.scale, how: hit.scale !== 1 ? 'unit' : hit.x === q.v ? 'exact' : 'rounded', index: i, anchored }
    }
  }
  return null
}
// The numbers on the lines around a match: what a derivation may combine.
export function numbersNear(text: string, index: number, lines = 2): number[] {
  let a = index, b = index
  for (let k = 0; k <= lines && a > 0; k++) a = text.lastIndexOf('\n', a - 1)
  for (let k = 0; k <= lines && b >= 0 && b < text.length; k++) b = text.indexOf('\n', b + 1)
  return [...numbersIn(text.slice(Math.max(0, a), b < 0 ? text.length : b))]
}

// Worked out from two numbers it had: 3.2% = 711 / 22,188; +21% = (1.43 - 1.18) / 1.18.
export type Derivation = { a: number; b: number; op: string }
export function derive(q: Quantity, sentence: number[], windows: number[][] = []): Derivation | null {
  const half = q.prec / 2 + Math.abs(q.v) * 1e-9
  const ok = (r: number) => Number.isFinite(r) && Math.abs(r - q.v) <= half
  const uniq = (xs: number[]) => [...new Set(xs.filter(x => Number.isFinite(x) && x !== 0 && x !== q.v))]
  const pair = (A: number[], B: number[]): Derivation | null => {
    for (const a of A) for (const b of B) {
      if (a === b) continue
      if (q.dim === 'pct') {
        if (ok(a / b * 100)) return { a, b, op: '÷' }
        if (ok((a - b) / b * 100) || ok(Math.abs(a - b) / b * 100)) return { a, b, op: 'change' }
      } else {
        if (ok(a - b) || ok(b - a)) return { a, b, op: '−' }
        if (ok(a + b)) return { a, b, op: '+' }
        if (ok(a / b)) return { a, b, op: '÷' }
      }
    }
    return null
  }
  // Two numbers it wrote side by side ("711 of 22,188"), one it wrote and one on the line it came from,
  // or two on the same few lines of one output. Not any pair from a whole output: with hundreds of
  // operands some pair hits any 2-3 digit value by chance.
  const S = uniq(sentence).slice(0, 24)
  const W = windows.map(w => uniq(w).slice(0, 40))
  return pair(S, S) ?? pair(S, uniq(W.flat()).slice(0, 120)) ?? W.reduce<Derivation | null>((d, w) => d ?? pair(w, w), null)
}

// ---------- ids: PRs, issues, commits, Slack messages, links ----------
export type IdKey = { label: string; res: RegExp[]; bare?: string }
export const findId = (k: IdKey, text: string) => { for (const re of k.res) { const m = re.exec(text); if (m) return m.index } return -1 }
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// What an id names, and every way a tool might print it.
export function idKey(kind: 'id' | 'url', text: string): IdKey | null {
  const pr = kind === 'id' ? text.match(/^#(\d{2,7})$/)?.[1] : text.match(/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/(\d+)/)?.[1]
  if (pr) {
    const re = new RegExp(`(?:#|/pull/|/issues/|\\bPR\\s?#?|\\bpull request\\s?#?|"number"\\s*:\\s*|\\b(?:pr|issue) (?:view|checks|diff|merge|edit|comment|close|ready|review)\\s+)${pr}(?!\\d)`, 'i')
    return { label: `PR/issue ${pr}`, res: [re], bare: pr }
  }
  const sha = kind === 'id' ? text.match(/^[0-9a-f]{7,40}$/i)?.[0] : text.match(/\/commit\/([0-9a-f]{7,40})/i)?.[1]
  if (sha) return { label: `commit ${sha.slice(0, 8)}`, res: [new RegExp(`(?<![0-9a-f])${esc(sha.toLowerCase())}`, 'i')] }
  if (kind === 'id') return null
  const slack = text.match(/slack\.com\/archives\/(\w+)\/p(\d{10})(\d{6})/)
  if (slack) {
    const [, ch, s, us] = slack, re = new RegExp(`p${s}${us}|${s}\\.${us}`)
    return { label: `Slack message in ${ch}`, res: [re] }
  }
  // Any other link: the same host and path, ignoring scheme, query order and trailing punctuation.
  const u = text.replace(/^https?:\/\/(?:www\.)?/, '').replace(/[)\].,;:'"]+$/, '').replace(/\?.*$/, '').replace(/\/$/, '')
  const last = u.split('/').pop() ?? ''
  const re = new RegExp(esc(u))
  // Or its distinctive last segment (a short id such as an insight's 3h2JY1rE) on its own.
  const tail = /^(?=.*\d)[\w-]{6,}$/.test(last) ? new RegExp(`(?<![\\w-])${esc(last)}(?![\\w-])`) : null
  return { label: u, res: tail ? [re, tail] : [re] }
}
