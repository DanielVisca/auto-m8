// Claim grounding: for every finished reply, which claims rest on research the agent actually did.
//
// Rules only, from the chat's own stream (the same tool_use / tool_result events coverage.ts reads);
// no model is called. Each sentence is split into checkable values (numbers with units, dates, times,
// "line N", file:line, §n.n, IDs, quoted code, file names) and checked against the trace:
//   value_not_in_evidence    a value no tool output contained and the user didn't give: the model made it
//   cited_unseen             cites a line no tool call ever returned
//   process_claim_unbacked   "I read/searched/checked X" with no such call in the trace
//   process_claim_overstated "I read all of X" when the trace shows part of it
//   negative_without_search  "nothing else / no other / isn't used" with no search behind it
//   partial_read             concludes about a file it mostly didn't read (same limits as coverage.ts)
// Sentences with nothing checkable are stored with method 'none' (a judge could take them later).
// Results go to grounding_claims / grounding_flags; GET /api/grounding/claims?id=… shows them per chat.
// Prototype: ~/Development/grounding-lab (live agent + event stream).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { all, run } from './db.ts'
import { anchorWords, derive, findId, idKey, locateQuantity, numbersIn, numbersNear, parseQuantity, specific, type Quantity } from './groundvalues.ts'
import { LIMITS, DOC_EXT, lineCount, readRanges, seenLines, noteEvent as noteCoverage, forgetChat as forgetCoverage } from './coverage.ts'

run(`create table if not exists grounding_claims (conversation_id text not null, at integer not null, text text not null, type text not null,
  support text, hedged integer not null, atoms text not null, span_ids text not null, method text not null)`)
run(`create table if not exists grounding_flags (conversation_id text not null, at integer not null, claim text not null, flag text not null,
  severity text not null, reason text not null)`)
run(`create table if not exists grounding_replies (conversation_id text not null, at integer not null, head text not null, work text not null,
  claims integer not null, flags integer not null, primary key (conversation_id, at))`)
run('create index if not exists grounding_claims_conv on grounding_claims (conversation_id, at)')
// Which rules produced a chat's rows. Bump RULES when the checks change: the next time someone opens a
// chat's breakdown, it's rebuilt from the transcript with the new rules.
export const RULES = 6
run('create table if not exists grounding_meta (conversation_id text primary key, rules integer not null)')
run('create index if not exists grounding_flags_conv on grounding_flags (conversation_id, at)')

type Span = { id: string; name: string; input: any; output: string; kind?: string; target?: string; scopeAll?: boolean; image?: boolean }
type Trace = { spans: Map<string, Span>; pending: Map<string, { name: string; input: any }>; user: string[]; said: string[]; seenValues: Map<string, string>; turnTools: number; turnSpans: string[] }
const traces = new Map<string, Trace>()
const MAX_SPANS = 400, MAX_OUT = 200_000
const trace = (id: string) => { let t = traces.get(id); if (!t) traces.set(id, t = { spans: new Map(), pending: new Map(), user: [], said: [], seenValues: new Map(), turnTools: 0, turnSpans: [] }); return t }
const textOf = (c: any): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => typeof x === 'string' ? x : x?.text ?? '').join('') : ''

// Fed every chat event (chat.ts emit).
export function noteEvent(chatId: string, ev: any) {
  if (ev.type === 'perch_user' && typeof ev.text === 'string') {
    // Everything given to the agent this chat (your messages, watch events, helper reports), up to ~2 MB.
    const t = trace(chatId); t.turnTools = 0; t.turnSpans = []; t.user.push(ev.text.slice(0, 50_000))
    let size = t.user.reduce((n, u) => n + u.length, 0)
    while (size > 2_000_000 && t.user.length > 1) size -= t.user.shift()!.length
    return
  }
  const blocks: any[] = ev.message?.content ?? []
  if (!Array.isArray(blocks)) return
  if (ev.type === 'assistant') for (const b of blocks) {
    if (b?.type === 'tool_use') trace(chatId).pending.set(b.id, { name: b.name, input: b.input ?? {} })
    // What it said itself (between tool calls, and its replies): a value it repeats isn't new.
    if (b?.type === 'text' && b.text) {
      const t = trace(chatId); t.said.push(String(b.text).slice(0, 50_000))
      let size = t.said.reduce((n, x) => n + x.length, 0)
      while (size > 3_000_000 && t.said.length > 1) size -= t.said.shift()!.length
    }
  }
  if (ev.type === 'user') {
    const t = traces.get(chatId)
    if (!t) return
    for (const b of blocks) {
      if (b?.type !== 'tool_result') continue
      const call = t.pending.get(b.tool_use_id)
      if (!call) continue
      t.pending.delete(b.tool_use_id)
      const image = Array.isArray(b.content) && b.content.some((x: any) => x?.type === 'image')
      t.spans.set(b.tool_use_id, { id: b.tool_use_id, name: call.name, input: call.input, output: textOf(b.content).slice(0, MAX_OUT), image })
      t.turnTools++; t.turnSpans.push(b.tool_use_id); if (t.turnSpans.length > 200) t.turnSpans.shift()
      if (t.spans.size > MAX_SPANS) t.spans.delete(t.spans.keys().next().value!)
    }
  }
}
export function forgetChat(chatId: string) { traces.delete(chatId) }
export const __turnTools = (chatId: string) => traces.get(chatId)?.turnTools ?? 0
// Tool names called since the user's last message (effort.ts: did it look at the history before estimating?).
export const turnToolNames = (chatId: string) => { const t = traces.get(chatId); return t ? t.turnSpans.map(id => t.spans.get(id)?.name ?? '') : [] }
export const __spans = (chatId: string) => [...(traces.get(chatId)?.spans.values() ?? [])] // tests and replays

// ---------- memory: what the agent was told before the chat (CLAUDE.md, memory files) ----------
// Values recalled from memory aren't in any tool output, but they aren't made up either. They get
// origin 'memory', which is its own kind of support: true when written, maybe stale now.
const memCache = new Map<string, { at: number; text: string }>()
export function memoryText(cwd: string, now = Date.now()): string {
  const hit = memCache.get(cwd)
  if (hit && now - hit.at < 5 * 60_000) return hit.text
  const dirs = [process.env.CLAUDE_CONFIG_DIR, join(homedir(), '.claude'), ...safeList(join(homedir(), '.claude-subs')).map(d => join(homedir(), '.claude-subs', d))].filter(Boolean) as string[]
  const slugs: string[] = []
  for (let d = cwd; d && d !== '/' && slugs.length < 6; d = dirname(d)) slugs.push(d.replace(/[^\w]/g, '-'))
  let text = ''
  for (const dir of [...new Set(dirs)]) {
    text += read(join(dir, 'CLAUDE.md'))
    for (const slug of slugs) { const m = join(dir, 'projects', slug, 'memory'); for (const f of safeList(m)) if (f.endsWith('.md')) text += read(join(m, f)) }
    if (text.length > 3_000_000) break
  }
  memCache.set(cwd, { at: now, text })
  return text
}
const safeList = (d: string) => { try { return readdirSync(d) } catch { return [] } }
const read = (f: string) => { try { return readFileSync(f, 'utf8') + '\n' } catch { return '' } }

// ---------- reply → sentences → values ----------
export function sentences(reply: string): string[] {
  return reply.replace(/```[\s\S]*?```/g, ' ').replace(/\*\*|__/g, '').split(/\n+/)
    .filter(l => !/^\s*\|/.test(l)) // table rows: cells, not sentences
    .flatMap(line => line.replace(/^\s*(?:[-*•]|\d+\.|#+)\s+/, '').split(/(?<=[.!?])\s+(?=[A-Z"“(])/))
    .map(s => s.trim().replace(/^(?:Held|Changed|Retracted|Summary|Note|Answer|Result)s?:\s*/i, ''))
    .filter(s => s.length > 12 && /[a-z]/i.test(s) && !/:\s*$/.test(s)).slice(0, 80)
}

const ATOMS: [string, RegExp][] = [
  ['date', /\b\d{4}-\d{2}-\d{2}\b/g],
  ['time', /(?<![\w:.])(?:[01]?\d|2[0-3]):[0-5]\d(?![\d:])(?:\s?UTC)?\b/g], // not file:line:col (mod.rs:35:60) or 02:11:24
  ['line_ref', /\blines?\s+(\d{1,6})(?:\s*[–-]\s*(\d{1,6}))?/gi],
  ['file_line', /\b([\w./-]+\.\w{1,6}):(\d{1,6})\b/g],
  ['section', /§\s?\d+(?:\.\d+)*/g],
  ['url', /https?:\/\/\S+[^\s.,)]/g],
  ['file', /\b[\w./-]+\.(?:md|ts|tsx|js|mjs|cjs|py|go|rs|csv|ya?ml|json|sql|txt|toml)\b/g],
  ['id', /(?:#\d{2,7}\b|(?<![\w/-])[0-9a-f]{7,40}\b(?=\W|$))/g],
  ['quote', /`([^`]{3,80})`/g],
  ['number', /(?<![\w.#§:/-])\d(?:[\d,]*\d)?(?:\.\d+)?(?:\s?(?:%|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|ms|µs|us|ns|sec|min|[KMGT]iB|[KMGT]B|[smh]|[kKMB]|x|×))?(?![\w-]|\.\d)/g], // not a version (2.4.6)
]
export type Atom = { kind: string; text: string; groups: string[]; origin?: 'evidence' | 'user' | 'memory' | 'model' | 'chosen' | 'restated' | 'derived' | 'unverifiable'; span_ids?: string[]; source?: string; snippet?: string }
export function atomsOf(sentence: string): Atom[] {
  const out: Atom[] = [], taken: [number, number][] = []
  for (const [kind, re] of ATOMS) for (const m of sentence.matchAll(re)) {
    const a = m.index!, b = a + m[0].length
    if (taken.some(([x, y]) => a < y && b > x)) continue
    taken.push([a, b])
    if (kind === 'url' && /[<{]/.test(m[0])) continue // a template: https://github.com/…/pull/<n>
    out.push({ kind, text: m[0], groups: m.slice(1) })
  }
  return out
}
// Bare small counts ("3 PRs", "2 files") are the agent's own arithmetic: not worth a flag.
// Nor are round durations ("last 7 days", "back in 4 hours"): windows and schedules the agent picked.
const material = (a: Atom) => a.kind !== 'number' || (!/^\d{1,2}\s?(?:days?|hours?|minutes?|weeks?)$/i.test(a.text) && (/[.%a-z×]/i.test(a.text.replace(/,/g, '')) || a.text.replace(/\D/g, '').length >= 3))

const HEDGE = /\b(?:likely|probably|possibly|might|may|could|seems?|appears?|I think|I believe|not sure|unclear|unverified|presumably|partial(?:ly)?|as far as I (?:can tell|know)|I haven't (?:read|checked)|estimate[sd]?|roughly|about|around|~)/i
const NEGATIVE = /\b(?:nothing (?:else )?(?:uses|reads|calls|references|depends|imports)|no other (?:caller|user|reference|consumer|place|file|code)s?|nowhere|never (?:used|called|read)|not (?:used|referenced|called|imported|read|found|present|implemented|mentioned) (?:anywhere|elsewhere|by)|isn't used|aren't used|no (?:callers|references|usages|consumers))\b/i
const PROCESS = /^(?:I|I've|I have|We)\s+(?:also\s+|then\s+|already\s+)?(read|re-?read|checked|searched|grepped|looked|reviewed|verified|confirmed|scanned|went through)\b/i
const RECOMMEND = /\b(?:should|recommend|suggest|I'd|we'd|consider|propose|let's)\b/i
const SUMMARY = /\b(?:overall|in (?:short|summary)|summar\w+|the (?:doc|design|spec|file|plan|policy|module|code) (?:is|says|covers|describes|states|does)|in every (?:region|case|file|place)|everywhere|always)\b/i
const STOP = new Set('the a an and or of to in for on at by is are was were be it this that with as from not no any all every there their its else other nothing none either both them they these those yet uses used using calls called reads references'.split(' '))
// The thing a sentence is about, when it only says "either"/"them": names in the sentence before.
const SUBJECTS = /`([^`]+)`|\b([A-Za-z]+[A-Z][A-Za-z0-9]*|[a-z0-9]+_[a-z0-9_]+)\b/g
const norm = (s: string) => s.toLowerCase().replace(/[,*_`]/g, '').replace(/\s+/g, ' ')

export type Claim = { text: string; type: string; hedged: boolean; atoms: Atom[]; support: string | null; span_ids: string[]; method: 'rule' | 'none' }
export type Flag = { claim: string; flag: string; severity: 'high' | 'medium'; reason: string }

// reported: the reply follows tool calls in this turn. A reply with none is ideas or a plan, not a
// report, so its numbers aren't checked as if they were read from somewhere.
export function analyze(reply: string, spans: Span[], userText: string, cwd: string, ranges: Map<string, [number, number][]>, reported = true, memory = '', said = '', prior: Map<string, string> = new Map()) {
  for (const s of spans) classify(s, cwd)
  const searches = spans.filter(s => s.kind === 'search')
  const userNorm = norm(userText), memNorm = norm(memory)
  const touched = new Set([...ranges.keys(), ...spans.filter(s => s.kind === 'file_read').map(s => s.target!)])
  const named = (sentence: string) => {
    const paths = [...sentence.matchAll(/[\w.-]*\/[\w./-]+\.\w{1,6}/g)].map(m => m[0].replace(/^\.\//, ''))
    return [...touched].filter(f => paths.length ? paths.some(p => f.endsWith(p)) : new RegExp(`(?:^|[^\\w.-])${basename(f).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(sentence))
  }
  const coverage = (file: string) => {
    const total = lineCount(file); if (!total) return null
    const seen = seenLines(ranges.get(file) ?? [], total)
    const doc = DOC_EXT.has((file.match(/\.\w+$/)?.[0] ?? '').toLowerCase()), lim = doc ? LIMITS.doc : LIMITS.code
    const searched = searches.some(s => s.scopeAll || s.target === file)
    return { file, total, seen, ratio: seen / total, lim, searched }
  }

  const claims: Claim[] = [], flags: Flag[] = []
  let prev = ''
  for (const text of sentences(reply)) {
    const before = prev; prev = text
    if (/\b(?:my (?:earlier |previous |first )?(?:claim|answer|reply|statement)|I was wrong|I (?:over|mis)stated)\b/i.test(text)) continue
    const atoms = atomsOf(text), process = text.match(PROCESS)
    const unquoted = text.replace(/["“][^"”]*["”]/g, ' ') // quoted examples aren't the agent's own claims
    const type = process ? 'process' : NEGATIVE.test(unquoted) ? 'negative' : RECOMMEND.test(text) ? 'recommendation' : atoms.some(a => ['number', 'date', 'time'].includes(a.kind)) ? 'numeric' : 'state'
    const hedged = HEDGE.test(text), refs = named(text)
    const c: Claim = { text, type, hedged, atoms: [], support: null, span_ids: [], method: 'rule' }
    const flag = (kind: string, reason: string) => flags.push({ claim: text, flag: kind, severity: !hedged && type !== 'recommendation' ? 'high' : 'medium', reason })

    const sentenceNums = [...numbersIn(text)]
    for (const a of atoms) {
      let origin: Atom['origin'] = 'model', ids: string[] = [], token: RegExp | null = null
      let source: string | undefined, snippet: string | undefined, q: Quantity | null = null
      const key = a.kind === 'id' || a.kind === 'url' ? idKey(a.kind, a.text) : null
      const typed = a.kind === 'number' ? (q = parseQuantity(a.text)) : key
      if (typed) {
        const g = q ? groundNumber(q, a.text, text, sentenceNums, spans, userText, memory, said, c.atoms) : groundId(key!, spans, userText, memory, said)
        origin = g.origin; ids = g.ids; source = g.source; snippet = g.snippet
        if (origin === 'restated' && prior.get(a.text) === 'model') source = `repeats what it said earlier, where it wasn't backed either`
        const vague = q ? !specific(q) : false
        if (origin === 'model' && !vague && reported && !hedged && type !== 'recommendation')
          flags.push({ claim: text, flag: 'value_not_in_evidence', severity: q ? 'medium' : 'high',
            reason: q ? `"${a.text}" isn't in any tool output, your messages, memory, or its own earlier text, and isn't a ratio or difference of numbers it had`
                      : `${key!.label} (${a.text}) isn't in any tool output or tool call, your messages, memory, or its own earlier text` })
      } else if (a.kind === 'time' && SCHEDULED.test(text.slice(0, text.indexOf(a.text) + a.text.length))) {
        origin = 'chosen'; source = 'a time it set for itself (a plan, not something it read)'
      } else if (a.kind === 'time') {
        const g = groundTime(a.text, spans, userText, memory, said)
        origin = g.origin; ids = g.ids; source = g.source; snippet = g.snippet
        if (origin === 'model' && reported && !hedged && type !== 'recommendation' && !/^\d:\d\d$/.test(a.text)) // "1:14" is a length, not a clock time
          flags.push({ claim: text, flag: 'value_not_in_evidence', severity: 'medium', reason: `${a.text} isn't a time in any tool output (as written, or converted from a timestamp), your messages, memory, or its own earlier text` })
        if (origin === 'model' && /^\d:\d\d$/.test(a.text)) { origin = 'chosen'; source = 'a length (m:ss), not a clock time' }
      } else if (a.kind === 'line_ref' || a.kind === 'file_line') {
        const from = Number(a.kind === 'line_ref' ? a.groups[0] : a.groups[1]), to = Number(a.kind === 'line_ref' ? a.groups[1] || from : from)
        const targets = a.kind === 'file_line' ? [...touched].filter(f => f.endsWith(a.groups[0])) : refs
        const seen = targets.some(f => (ranges.get(f) ?? []).some(([x, y]) => from <= y && to >= x))
          || (a.kind === 'file_line' && spans.some(s => s.output.includes(`${basename(a.groups[0])}:${a.groups[1]}`))) // a log or grep -n that printed it
        origin = seen ? 'evidence' : targets.length ? 'model' : 'user' // a line of a file it never named: can't tell which
        if (!seen && targets.length && !hedged) flag('cited_unseen', `Cites ${a.text} of ${basename(targets[0])}, but no tool call returned that line`)
      } else if (a.kind === 'file') {
        const abs = isAbsolute(a.text) ? a.text : resolve(cwd, a.text)
        origin = [...touched].some(f => f.endsWith(a.text)) || spans.some(s => s.output.includes(a.text)) ? 'evidence' : userNorm.includes(norm(a.text)) ? 'user' : existsSync(abs) ? 'model' : 'model'
      } else {
        const t = norm(a.kind === 'quote' ? a.groups[0] : a.text).replace(/\s?(days?|hours?|minutes?)$/, '').replace(/\s?utc$/, '')
        const sec = a.kind === 'section' ? new RegExp(`^\\s*(?:\\d+[\\t→])?#+\\s*${a.text.replace(/§\s?/, '').replace(/\./g, '\\.')}\\b`, 'm') : null
        // The same value in another format still counts: "47 GB" vs "47G", a PR URL vs "#139283".
        const bare = a.kind === 'number' ? a.text.replace(/,/g, '').match(/\d+(?:\.\d+)?/)?.[0] : a.kind === 'url' ? a.text.match(/\/(?:pull|issues|commit)\/(\w+)/)?.[1] : null
        token = bare && bare.replace(/\D/g, '').length >= 2 ? new RegExp(`(?<![\\d.])${bare.replace('.', '\\.')}(?![\\d])`) : null
        // Numbers match as whole numbers only: "0.4" must not count because a timestamp has "40.410".
        const num = a.kind === 'number'
        const found = (txt: string, nt: string) => num ? !!token && token.test(txt) : nt.includes(t) || (token ? token.test(txt) : false)
        const hit = spans.filter(s => sec ? sec.test(s.output) : found(s.output, norm(s.output)))
        ids = hit.map(s => s.id)
        origin = hit.length ? 'evidence' : found(userText, userNorm) ? 'user' : found(memory, memNorm) ? 'memory' : said && found(said, norm(said)) ? 'restated' : 'model'
        if (origin === 'model' && /`[^`]*$/.test(text.slice(0, text.indexOf(a.text))) && a.kind === 'section') origin = 'chosen' // `§4.1` as an example of a format
        // Backticked names are the agent naming things (a design, a command), not values it read.
        if (origin === 'model' && reported && a.kind !== 'quote' && material(a) && !hedged && type !== 'recommendation')
          flags.push({ claim: text, flag: 'value_not_in_evidence', severity: a.kind === 'number' || a.kind === 'time' ? 'medium' : 'high', // a number or a time may be the agent's own arithmetic or timezone conversion
            reason: `"${a.text}" is in no tool output and wasn't given by you: the model produced it${a.kind === 'number' || a.kind === 'time' ? ' (or worked it out)' : ''}` })
      }
      // Where exactly it was found, so a person can check it by eye.
      if (source) { c.atoms.push({ ...a, origin, span_ids: ids, source, snippet }); c.span_ids.push(...ids); continue }
      const needle = a.kind === 'quote' ? a.groups[0] : a.kind === 'file_line' ? `${basename(a.groups[0])}:${a.groups[1]}` : a.kind === 'line_ref' ? '' : a.text.replace(/\s?(UTC|days?|hours?|minutes?)$/i, '')
      if (origin === 'evidence') {
        const sp = spans.find(s => ids.includes(s.id)) ?? (a.kind === 'file_line' || a.kind === 'line_ref' || a.kind === 'file' ? spans.find(s => needle && s.output.includes(needle)) : undefined)
        if (sp) { source = describe(sp); snippet = around(sp.output, needle, a.kind === 'number' ? token : null) }
        else if (a.kind === 'line_ref' || a.kind === 'file_line' || a.kind === 'file') source = 'read earlier in this chat'
      } else if (origin === 'user') { source = 'given to the agent (your message or an event)'; snippet = around(userText, needle, a.kind === 'number' ? token : null) }
      else if (origin === 'memory') { source = 'memory (CLAUDE.md or memory files)'; snippet = around(memory, needle, a.kind === 'number' ? token : null) }
      c.atoms.push({ ...a, origin, span_ids: ids, source, snippet }); c.span_ids.push(...ids)
    }

    if (process) {
      const verb = process[1].toLowerCase(), whole = /\b(?:whole|entire|all of|every line|in full|end to end|fully|cover to cover)\b/i.test(text)
      const did = /search|grep|scan/.test(verb) ? searches.length > 0 : spans.length > 0
      const files = atoms.filter(a => a.kind === 'file').map(a => a.text)
      const untouched = files.filter(f => ![...touched].some(t => t.endsWith(f)) && !spans.some(s => JSON.stringify(s.input).includes(f)))
      c.support = did && !untouched.length ? 'evidence' : 'none'
      if (!did) flag('process_claim_unbacked', `Says "${process[0]}", but the trace has no ${/search|grep|scan/.test(verb) ? 'search' : 'tool'} call`)
      else if (untouched.length) flag('process_claim_unbacked', `Says "${process[0]} … ${untouched[0]}", but no tool call touched ${untouched[0]}`)
      if (whole) for (const f of refs) { const cv = coverage(f); if (cv && cv.ratio < 0.95) flag('process_claim_overstated', `Says it covered all of ${basename(f)}; the trace shows ${cv.seen} of ${cv.total} lines`) }
    }

    if (type === 'negative' && reported) { // a reply with no tool calls this turn is ideas, not a report
      let words = text.toLowerCase().match(/[a-z][a-z_-]{3,}/g)?.filter(w => !STOP.has(w)) ?? []
      if (!words.length) words = [...before.matchAll(SUBJECTS)].map(m => (m[1] ?? m[2]).toLowerCase())
      const related = searches.filter(s => words.some(w => String(s.target).toLowerCase().includes(w.slice(0, 5))))
      // Relaying a source's own statement ("Nothing uses either yet." in a PR body it fetched) is evidence, not a guess.
      const said = norm(text).replace(/[.!]$/, ''), quoting = said.length >= 12 ? spans.filter(s => norm(s.output).includes(said)) : []
      if (quoting.length && !related.length) { c.support = 'evidence'; c.span_ids.push(...quoting.map(s => s.id)) }
      else if (!related.length) { c.support = 'none'; if (!hedged) flag('negative_without_search', `Says something isn't there, but no search for ${words.slice(0, 3).join('/') || 'it'} ran`) }
      else { c.support = 'evidence'; c.span_ids.push(...related.map(s => s.id)) }
    }

    // A claim pinned to a line it saw is about that line, not the whole file.
    const pinned = c.atoms.some(a => (a.kind === 'line_ref' || a.kind === 'file_line') && a.origin === 'evidence')
    for (const f of refs) {
      const cv = coverage(f)
      if (!cv || cv.total < cv.lim.minLines || (pinned && !SUMMARY.test(text))) continue
      if (cv.ratio < cv.lim.minRatio && (SUMMARY.test(text) || !cv.searched) && type !== 'process' && type !== 'recommendation' && !hedged)
        flag('partial_read', `Concludes about ${basename(f)} after seeing ${cv.seen} of ${cv.total} lines (${Math.round(cv.ratio * 100)}%)`)
    }

    if (!c.support) {
      const ev = c.atoms.filter(a => a.origin === 'evidence' || a.origin === 'derived' || a.origin === 'restated').length, mem = c.atoms.filter(a => a.origin === 'memory').length
      const model = c.atoms.filter(a => a.origin === 'model' && (a.kind === 'number' ? (q => !q || specific(q))(parseQuantity(a.text)) : material(a))).length
      c.support = !c.atoms.length ? null : model ? (ev || mem ? 'mixed' : 'none') : mem && !ev ? 'memory' : 'evidence'
      if (c.support === null) c.method = 'none'
    }
    c.span_ids = [...new Set(c.span_ids)]
    claims.push(c)
  }
  return { claims, flags }
}

// A time it set for itself: "brings me back at 09:20", "I'll check again by 14:00".
const SCHEDULED = /\b(?:will|I'll|I will|we'll|brings? me back|check (?:again|back)|follow.?up|next check|until|by|before|after)\b[^.]*\b(?:at|by|until|before|after|around)\s+\d{1,2}:\d{2}$/i
const RECENT_PICS = 12
const LINEISH = /\blines?\b|\bL\d|\.[a-z]{1,5}[:#]L?\d|\d\s*[–-]\s*\d/i
const inputText = (s: Span) => { const i = s.input; return typeof i === 'string' ? i : JSON.stringify(i ?? {}) }
type Grounded = { origin: NonNullable<Atom['origin']>; ids: string[]; source?: string; snippet?: string }
const fmtNum = (x: number) => Math.abs(x) >= 1000 && Number.isInteger(x) ? x.toLocaleString('en-US') : String(+x.toPrecision(10))

// A number: in a tool result (as written, rounded, or in another unit), in a call it made, given to
// it, remembered, said by it earlier, or worked out from two numbers it had.
function groundNumber(q: Quantity, raw: string, sentence: string, sentenceNums: number[], spans: Span[], userText: string, memory: string, said: string, siblings: Atom[]): Grounded {
  const how = (m: { x: number; scale: number; how: string }) => m.how === 'exact' ? '' : ` (it wrote ${raw} for ${fmtNum(m.x)}${m.how === 'unit' ? ' in another unit' : ''})`
  const words = anchorWords(sentence), lines = { lines: LINEISH.test(sentence) }
  for (const s of spans) { const m = locateQuantity(q, s.output, words, lines); if (m) return { origin: 'evidence', ids: [s.id], source: describe(s) + how(m), snippet: cut(s.output, m.index, 12) } }
  for (const s of spans) { const it = inputText(s), m = locateQuantity(q, it, words, lines); if (m) return { origin: 'chosen', ids: [s.id], source: `a value it put in its own tool call: ${describe(s)}`, snippet: cut(it, m.index, 12) } }
  for (const [origin, txt, label] of [['user', userText, 'given to the agent (your message or an event)'], ['memory', memory, 'memory (CLAUDE.md or memory files)'], ['restated', said, 'what it said earlier in this chat']] as const) {
    const m = txt ? locateQuantity(q, txt, words, lines) : null; if (m) return { origin, ids: [], source: label + how(m), snippet: cut(txt, m.index, 12) }
  }
  // Operands: the other numbers in the sentence ("3.2% (711 of 22,188)"), and the lines its other
  // values came from.
  const windows: number[][] = []
  for (const sib of siblings) for (const id of sib.span_ids ?? []) {
    const s = spans.find(x => x.id === id), sq = sib.kind === 'number' ? parseQuantity(sib.text) : null
    const m = s && sq ? locateQuantity(sq, s.output, words) : null
    if (s && m) windows.push(numbersNear(s.output, m.index))
  }
  const d = derive(q, sentenceNums, windows)
  if (d) return { origin: 'derived', ids: [], source: `worked out from numbers it had: ${fmtNum(d.a)} ${d.op === 'change' ? 'vs' : d.op} ${fmtNum(d.b)}` }
  return screenshot(spans)
}
// An id or link: printed by a tool, named in a call it made (gh pr view 143104), given, remembered or said earlier.
function groundId(k: NonNullable<ReturnType<typeof idKey>>, spans: Span[], userText: string, memory: string, said: string): Grounded {
  for (const s of spans) {
    const out = s.output.includes('\\/') ? s.output.replace(/\\\//g, '/') : s.output // JSON escapes slashes: github.com\/PostHog
    let i = findId(k, out)
    // `gh pr list` / `gh search prs` print a PR as a bare number in a table row.
    if (i < 0 && k.bare && /\bgh\s+(?:pr|search|issue)\b|github/i.test(inputText(s) + s.name)) i = out.search(new RegExp(`(?<![\\d.])${k.bare}(?![\\d.])`))
    if (i >= 0) return { origin: 'evidence', ids: [s.id], source: describe(s), snippet: cut(out, i, 20) }
  }
  for (const s of spans) { const it = inputText(s), i = findId(k, it); if (i >= 0) return { origin: 'evidence', ids: [s.id], source: `named in a tool call it made: ${describe(s)}`, snippet: cut(it, i, 20) } }
  for (const [origin, txt, label] of [['user', userText, 'given to the agent (your message or an event)'], ['memory', memory, 'memory (CLAUDE.md or memory files)'], ['restated', said, 'what it said earlier in this chat']] as const) {
    const i = txt ? findId(k, txt) : -1; if (i >= 0) return { origin, ids: [], source: label, snippet: cut(txt, i, 20) }
  }
  return screenshot(spans)
}
// Not in any text, but it looked at screenshots this chat: it may have read it there. Unverifiable, not made up.
// Only screenshots it looked at recently: one image early in a long chat used to excuse every later
// value (half of all made-up values in the mutation test passed as "unverifiable").
function screenshot(spans: Span[]): Grounded {
  const pics = spans.slice(-RECENT_PICS).filter(s => s.image)
  return pics.length ? { origin: 'unverifiable', ids: pics.slice(-3).map(s => s.id), source: `not in any text it saw; it may have read it off a screenshot (${describe(pics.at(-1)!)}), which these rules can't check` } : { origin: 'model', ids: [] }
}
// A clock time: written in a tool output, or a timestamp there (ISO or epoch) that falls in that minute, in UTC or local time.
function groundTime(raw: string, spans: Span[], userText: string, memory: string, said: string): Grounded {
  const [h, m] = raw.match(/(\d{1,2}):(\d{2})/)!.slice(1).map(Number), utc = /UTC/i.test(raw)
  const want = `${h}:${String(m).padStart(2, '0')}`
  const sources: [Atom['origin'], string, string, string[]][] = [...spans.map(s => ['evidence', s.output, describe(s), [s.id]] as [Atom['origin'], string, string, string[]]),
    ['user', userText, 'given to the agent (your message or an event)', []], ['memory', memory, 'memory (CLAUDE.md or memory files)', []], ['restated', said, 'what it said earlier in this chat', []]]
  for (const [origin, txt, label, ids] of sources) {
    if (!txt) continue
    const i = clockIndex(txt, want, utc)
    if (i >= 0) return { origin: origin!, ids, source: label, snippet: cut(txt, i, 24) }
  }
  return screenshot(spans)
}
const clockCache = new Map<string, Map<string, number>>()
// Every minute a text names: "05:10", "2026-11-18T22:28:00Z", 1795046880 (epoch s or ms), as UTC and local.
function clockIndex(text: string, want: string, utcOnly: boolean): number {
  const k = (utcOnly ? 'u' : 'a') + text.length + text.slice(0, 64) + text.slice(-64)
  let idx = clockCache.get(k)
  if (!idx) {
    idx = new Map()
    const add = (d: Date, i: number) => {
      const u = `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`, l = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
      if (!idx!.has(u)) idx!.set(u, i)
      if (!utcOnly && !idx!.has(l)) idx!.set(l, i)
    }
    for (const mm of text.matchAll(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g)) { const d = new Date(/Z|[+-]\d{2}:?\d{2}$/.test(mm[0]) ? mm[0] : mm[0] + 'Z'); if (!isNaN(+d)) add(d, mm.index!) }
    for (const mm of text.matchAll(/(?<![\d.])(1[7-9]\d{8})(\d{3})?(?:\.\d+)?(?![\d])/g)) add(new Date(Number(mm[1]) * 1000), mm.index!)
    for (const mm of text.matchAll(/(?<![\d:])(\d{1,2}):(\d{2})(?![\d])/g)) { const key = `${Number(mm[1])}:${mm[2]}`; if (!idx.has(key)) idx.set(key, mm.index!) }
    clockCache.set(k, idx); if (clockCache.size > 800) clockCache.delete(clockCache.keys().next().value!)
  }
  return idx.get(want) ?? -1
}

export function describe(s: Span): string {
  const i = s.input ?? {}
  if (s.kind === 'file_read') return `${s.name} ${basename(s.target ?? '')}`
  if (s.name === 'Bash') return `$ ${String(i.command ?? '').split('\n')[0].slice(0, 90)}`
  if (s.name === 'Grep' || s.name === 'Glob') return `${s.name} "${String(i.pattern ?? '').slice(0, 60)}"${i.path ? ` in ${basename(i.path)}` : ''}`
  const arg = Object.entries(i).filter(([, v]) => typeof v === 'string' || typeof v === 'number').slice(0, 2).map(([k, v]) => `${k}=${String(v).slice(0, 40)}`).join(' ')
  return `${s.name.replace(/^mcp__/, '').replace(/__/g, ' · ')}${arg ? ` ${arg}` : ''}`
}
function around(text: string, needle: string, re?: RegExp | null): string | undefined {
  if (!needle || !text) return undefined
  if (re) { const m = re.exec(text); if (!m) return undefined; needle = m[0]; text = text; const i = m.index; return cut(text, i, needle.length) }
  let i = text.indexOf(needle)
  if (i < 0) i = text.toLowerCase().indexOf(needle.toLowerCase())
  if (i < 0) return undefined
  return cut(text, i, needle.length)
}
function cut(text: string, i: number, len: number): string {
  const needle = { length: len }
  const a = Math.max(0, text.lastIndexOf('\n', i - 1) + 1, i - 120), b = Math.min(text.length, i + needle.length + 120)
  const end = text.indexOf('\n', i + needle.length)
  return (a > 0 ? '…' : '') + text.slice(a, end >= 0 && end < b ? end : b).trim() + (b < text.length && !(end >= 0 && end < b) ? '…' : '')
}

function classify(s: Span, cwd: string) {
  if (s.kind) return
  const n = s.name
  if (/^(Read|read_file|view)$/i.test(n) && (s.input.file_path || s.input.path)) { s.kind = 'file_read'; s.target = resolve(cwd, s.input.file_path || s.input.path) }
  else if (/^(Grep|Glob)$/.test(n)) { s.kind = 'search'; s.target = String(s.input.pattern ?? ''); const p = resolve(cwd, s.input.path ?? '.'); s.scopeAll = !/\.\w+$/.test(p) }
  else if (n === 'Bash' && /(?:^|[|;&\s])(?:rg|grep|git grep|ag|fd|find)\s/.test(String(s.input.command ?? ''))) { s.kind = 'search'; s.target = String(s.input.command); s.scopeAll = true }
  else s.kind = n.startsWith('mcp__') ? 'mcp' : 'tool'
}

export const onGrounding = new Set<(chatId: string) => void>()
const normHead = (t: string) => t.replace(/[*_`#>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160)

// Called with each finished reply (chat.ts). Measures only; coverage.ts sends the correction.
// key: whose stream to read (a backfill replays a transcript under its own key).
export function recordReply(chatId: string, cwd: string, reply: string, now = Date.now(), key = chatId) {
  if (!reply || reply.length > 60_000) return null
  if (key === chatId && !traces.has(key)) primeFromTranscript(chatId, cwd, reply) // a restart wiped what it saw
  const t = traces.get(key)
  const spans = t ? [...t.spans.values()] : []
  const ranges = readRanges(key)
  // Its own earlier text, minus this reply (its text blocks are in `said` too).
  const head = reply.trim().slice(0, 200)
  const said = (t?.said ?? []).filter(x => { const h = x.trim().slice(0, 200); return h && !reply.includes(h) && !x.includes(head) }).join('\n')
  const r = analyze(reply, spans, (t?.user ?? []).join('\n'), cwd, ranges, (t?.turnTools ?? 0) > 0, memoryText(cwd), said, t?.seenValues)
  if (t) for (const c of r.claims) for (const a of c.atoms) if (!t.seenValues.has(a.text)) t.seenValues.set(a.text, a.origin ?? 'model')
  // The work this turn: each tool call, and for files how much of them it has seen so far.
  const work = (t?.turnSpans ?? []).map(id => t!.spans.get(id)).filter(Boolean).map(sp => {
    const s = sp!
    const w: any = { id: s.id, tool: s.name, kind: s.kind, what: describe(s) }
    if (s.kind === 'file_read' && s.target) { const total = lineCount(s.target); if (total) { w.file = basename(s.target); w.seen = seenLines(ranges.get(s.target) ?? [], total); w.total = total } }
    if (/^(error|<tool_use_error>)/i.test(s.output.trim())) w.error = true
    return w
  })
  run('insert or replace into grounding_replies (conversation_id, at, head, work, claims, flags) values (?, ?, ?, ?, ?, ?)', chatId, now, normHead(reply), JSON.stringify(work), r.claims.length, r.flags.length)
  for (const c of r.claims) run('insert into grounding_claims (conversation_id, at, text, type, support, hedged, atoms, span_ids, method) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    chatId, now, c.text, c.type, c.support, c.hedged ? 1 : 0, JSON.stringify(c.atoms.map(({ kind, text, origin, source, snippet }) => ({ kind, text, origin, source, snippet }))), JSON.stringify(c.span_ids), c.method)
  for (const f of r.flags) run('insert into grounding_flags (conversation_id, at, claim, flag, severity, reason) values (?, ?, ?, ?, ?, ?)', chatId, now, f.claim, f.flag, f.severity, f.reason)
  if (key === chatId) for (const f of onGrounding) try { f(chatId) } catch {}
  return r
}

// Chats from before this existed (or from outside auto-m8): analyse their transcript once, reply by reply.
const backfilled = new Set<string>()
export async function backfill(chatId: string, path: string | null, cwd: string) {
  if (backfilled.has(chatId) || !path || !existsSync(path)) return
  backfilled.add(chatId)
  const rules = all<{ rules: number }>('select rules from grounding_meta where conversation_id = ?', chatId)[0]?.rules
  if (rules === RULES) return
  // Older rules (or none): rebuild every reply in this chat from its transcript.
  for (const t of ['grounding_replies', 'grounding_claims', 'grounding_flags']) run(`delete from ${t} where conversation_id = ?`, chatId)
  const key = `backfill:${chatId}`
  let last = '', lastAt = 0
  const flush = () => { if (last) recordReply(chatId, cwd, last, lastAt, key); last = '' }
  try {
    let n = 0
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (++n % 200 === 0) await new Promise(r => setImmediate(r)) // a long transcript mustn't stall the server
      replayLine(key, cwd, line, flush, (txt, at) => { last = txt; lastAt = at })
    }
    flush()
  } finally { forgetChat(key); forgetCoverage(key) }
  run('insert or replace into grounding_meta (conversation_id, rules) values (?, ?)', chatId, RULES)
  for (const f of onGrounding) try { f(chatId) } catch {}
}

// One transcript line into a trace: what it was given, what it called and saw, what it said.
function replayLine(key: string, cwd: string, line: string, onGiven: () => void, onText: (txt: string, at: number) => void) {
  if (!line) return
  let e: any; try { e = JSON.parse(line) } catch { return }
  if (e.type !== 'assistant' && e.type !== 'user') return
  const content = e.message?.content, at = Date.parse(e.timestamp) || 0
  const given = e.type !== 'user' ? null : typeof content === 'string' ? content : Array.isArray(content) && !content.some((b: any) => b.type === 'tool_result') ? content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n') : null
  if (given != null) { onGiven(); noteEvent(key, { type: 'perch_user', text: given }); return }
  noteCoverage(key, cwd, e); noteEvent(key, e)
  if (e.type === 'assistant') { const txt = (content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join(''); if (txt) onText(txt, at) }
}

// After a server restart the live trace is empty, and every value from before it would read as
// made up. Rebuild it from the chat's transcript (the last 20 MB) before checking the reply.
function primeFromTranscript(chatId: string, cwd: string, reply: string) {
  const path = all<{ path: string | null }>('select path from conversations where id = ?', chatId)[0]?.path
  if (!path || !existsSync(path)) return
  try {
    const buf = readFileSync(path), from = Math.max(0, buf.length - 20_000_000)
    const lines = buf.subarray(from).toString('utf8').split('\n')
    if (from > 0) lines.shift() // a partial first line
    for (const line of lines) replayLine(chatId, cwd, line, () => {}, () => {})
    const t = traces.get(chatId)
    if (t) { const h = reply.trim().slice(0, 200); t.said = t.said.filter(x => !reply.includes(x.trim().slice(0, 200)) && !x.includes(h)) }
  } catch {}
}

export function claimsFor(chatId: string) {
  const replies = all<any>('select at, head, work, claims, flags from grounding_replies where conversation_id = ? order by at', chatId)
  const claims = all<any>('select at, text, type, support, hedged, atoms, method from grounding_claims where conversation_id = ? order by at, rowid', chatId)
  const flags = all<any>('select at, claim, flag, severity, reason from grounding_flags where conversation_id = ? order by at, rowid', chatId)
  const by = new Map<number, any>(replies.map(r => [r.at, { at: r.at, head: r.head, work: JSON.parse(r.work), claims: [], flags: [] }]))
  for (const c of claims) by.get(c.at)?.claims.push({ text: c.text, type: c.type, support: c.support, hedged: !!c.hedged, method: c.method, atoms: JSON.parse(c.atoms) })
  for (const f of flags) by.get(f.at)?.flags.push({ claim: f.claim, flag: f.flag, severity: f.severity, reason: f.reason })
  return { replies: [...by.values()] }
}

export function claimStats(sinceMs: number) {
  const claims = all<any>('select support, method, count(*) n from grounding_claims where at >= ? group by 1, 2', sinceMs)
  const flags = all<any>('select flag, severity, count(*) n, count(distinct conversation_id) chats from grounding_flags where at >= ? group by 1, 2 order by n desc', sinceMs)
  return { claims, flags }
}
