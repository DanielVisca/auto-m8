// How long agent work actually takes, so time claims and estimates rest on measurements, not on
// human-shaped guesses ("I built the checker in about a day" for 20 minutes of work).
//
// The measure is active agent time: the gaps between a session's API calls (usage_msgs), each capped at
// 2 minutes so time nobody was working (you away, a CI wait) doesn't count, summed over the chat and
// the helpers it delegated to. Wall time (first to last call) is shown beside it, never instead of it.
// Same rule as prspend.ts, so the PR spend view and these numbers agree.
//
// Three uses, all cheap SQL with no model call:
//   measure(chat)        what this chat (and its helpers) took so far
//   estimate(text)       past PRs with similar titles and what each took, plus the overall spread
//   durationCorrection   a reply claiming "took about a day" when the trace shows 20 minutes gets one
//                        correction (chat.ts replyCorrection), as does a forward estimate in hours or
//                        days written without looking at the history first
import { all, get } from './db.ts'

export const GAP_CAP_MS = 120_000
const DAY = 86_400_000

export type Measure = { activeMs: number; wallMs: number; calls: number; sessions: number }

const sessionsOf = (chatId: string) => [chatId, ...all<{ child: string }>('select child from delegations where parent = ?', chatId).map(r => r.child)]

export function measure(chatId: string): Measure {
  const ids = sessionsOf(chatId)
  const q = ids.map(() => '?').join(',')
  const r = get<any>(`select sum(min(coalesce(gap, 0), ${GAP_CAP_MS})) active, count(*) calls, count(distinct session) sessions, min(ts) first, max(ts) last from (
      select session, ts, ts - lag(ts) over (partition by session order by ts) gap from usage_msgs where session in (${q}))`, ...ids)
  return { activeMs: r?.active ?? 0, wallMs: r?.first ? r.last - r.first : 0, calls: r?.calls ?? 0, sessions: r?.sessions ?? 0 }
}

export type Past = { url: string; title: string; activeMs: number; wallMs: number; shared: number; at: number }

// Every PR a chat opened, with that chat's (and its helpers') active time: the build, not the shepherd's
// review/CI follow-through afterwards. A chat that opened several
// PRs is split evenly across them; `shared` says by how many, so a reader can discount it.
export function history(days = 120, now = Date.now()): Past[] {
  const rows = all<any>(`with sess as (
      select cp.conversation_id chat, cp.url, coalesce(p.title, c.title, '') title from conversation_prs cp
      left join prs p on p.url = cp.url left join conversations c on c.id = cp.conversation_id left join perch_started ps on ps.id = cp.conversation_id
      where cp.created = 1 and coalesce(ps.by, '') not in ('shepherd', 'needs-review', 'routine') -- build time, not review/CI follow-through
        and not exists (select 1 from delegations d join conversation_prs c2 on c2.conversation_id = d.parent and c2.url = cp.url and c2.created = 1 where d.child = cp.conversation_id)),
    member as (select chat, chat session from (select distinct chat from sess) union select d.parent, d.child from delegations d where d.parent in (select chat from sess)),
    gaps as (select session, ts, ts - lag(ts) over (partition by session order by ts) gap from usage_msgs where session in (select session from member) and ts > ?),
    per as (select m.chat, sum(min(coalesce(g.gap, 0), ${GAP_CAP_MS})) active, min(g.ts) first, max(g.ts) last from member m join gaps g on g.session = m.session group by m.chat),
    n as (select chat, count(*) k from sess group by chat)
    select s.url, s.title, per.active, per.first, per.last, n.k shared from sess s join per on per.chat = s.chat join n on n.chat = s.chat`, now - days * DAY)
  // Two chats that both opened a PR (a retry, a takeover): one PR, their time added.
  const by = new Map<string, Past>()
  for (const r of rows) {
    if (!(r.active > 0)) continue
    const p = by.get(r.url), add = { activeMs: r.active / r.shared, wallMs: (r.last - r.first) / r.shared }
    if (p) { p.activeMs += add.activeMs; p.wallMs = Math.max(p.wallMs, add.wallMs); p.shared = Math.max(p.shared, r.shared); p.at = Math.min(p.at, r.first) }
    else by.set(r.url, { url: r.url, title: String(r.title).replace(/\s+/g, ' ').slice(0, 110), ...add, shared: r.shared, at: r.first })
  }
  return [...by.values()]
}

const STOP = new Set('the a an and or of to in for on at by is are with from into add adds fix fixes make use new it this that be as not via when so its per one'.split(' '))
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []).filter(w => !STOP.has(w)).map(w => w.replace(/(?:ing|ed|es|s)$/, '')))
export const quantile = (xs: number[], q: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))] }

export function fmt(ms: number): string {
  const m = ms / 60_000
  if (m < 1) return '<1 min'
  if (m < 90) return `${Math.round(m)} min`
  return `${(m / 60).toFixed(m < 600 ? 1 : 0)} h`
}

// Past PRs most like the description, by title words, plus the spread across all of them.
export function estimate(text: string, past = history()): string {
  const solo = past.filter(p => p.shared <= 3) // a chat that opened many PRs is an overview, not one task
  if (!solo.length) return 'No measured PR history yet.'
  // Rare shared words count most (idf), so "trace" in half the titles doesn't make everything similar.
  const want = words(text), bags = solo.map(p => words(p.title)), df = new Map<string, number>()
  for (const w of bags) for (const x of w) df.set(x, (df.get(x) ?? 0) + 1)
  const idf = (x: string) => Math.log((solo.length + 1) / ((df.get(x) ?? 0) + 1))
  const norm = (w: Set<string>) => Math.sqrt([...w].reduce((n, x) => n + idf(x) ** 2, 0)) || 1
  const scored = solo.map((p, i) => { let dot = 0; for (const x of want) if (bags[i].has(x)) dot += idf(x) ** 2; return { p, score: dot / (norm(want) * norm(bags[i])) } })
    .filter(s => s.score >= 0.15).sort((a, b) => b.score - a.score).slice(0, 6)
  const act = solo.map(p => p.activeMs)
  const lines = [
    `Active agent time per PR, last 120 days (${solo.length} PRs): p25 ${fmt(quantile(act, 0.25))} · median ${fmt(quantile(act, 0.5))} · p75 ${fmt(quantile(act, 0.75))} · p90 ${fmt(quantile(act, 0.9))}.`,
    scored.length ? 'Most similar past work (active agent time, then wall time first to last call):' : 'No past PR titles share words with this; use the spread above.',
    ...scored.map(({ p }) => `- ${fmt(p.activeMs)} active, ${fmt(p.wallMs)} wall: ${p.title || p.url} ${p.url}${p.shared > 1 ? ` (chat split over ${p.shared} PRs)` : ''}`),
    'State estimates in agent time from these, e.g. "about 30-60 min of agent time, like <PR>". Waiting on review, CI and deploys is separate: say so rather than folding it into the work.',
  ]
  return lines.join('\n')
}

export function measureText(chatId: string): string {
  const m = measure(chatId)
  if (!m.calls) return 'No API calls recorded for this conversation yet.'
  return `This conversation${m.sessions > 1 ? ` and its ${m.sessions - 1} helper${m.sessions > 2 ? 's' : ''}` : ''}: ${fmt(m.activeMs)} of active agent time over ${m.calls} API calls; ${fmt(m.wallMs)} wall time from first to last call (includes waiting and idle).`
}

// ---------- duration claims in replies ----------
const NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, couple: 2, few: 3, several: 4, 'half a': 0.5, 'half an': 0.5 }
const UNIT: Record<string, number> = { min: 60_000, minute: 60_000, hr: 3_600_000, hour: 3_600_000, day: 8 * 3_600_000, week: 40 * 3_600_000, month: 160 * 3_600_000, afternoon: 4 * 3_600_000, morning: 4 * 3_600_000, evening: 3 * 3_600_000 }
// "about a day", "~3 hours", "a couple of days", "half an hour", "2-3 days", "an afternoon"
const DUR = /\b(?:(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?|(half an?|an?|one|two|three|four|five|six|(?:a\s+)?couple(?:\s+of)?|(?:a\s+)?few|several)(?=[\s-]))[\s-]*(min(?:ute)?s?|h(?:ou)?rs?|days?|weeks?|months?|afternoon|morning|evening)\b(?!\s*(?:ago|old|later|from now|window|TTL|timeout|retention))/i
const FIRST_PERSON = /\b(?:I|I've|I'd|I'll|we|we've|we'll|we'd|my|our)\b/i
// Authoring work, not machines: "took" alone is usually a deploy or a test run, so it needs "me/us".
const PAST_WORK = /\b(?:built|wrote|written|implemented|shipped|coded|developed|prototyped|put together|got (?:it|this) working|spent|took (?:me|us))\b/i
const FUTURE_WORK = /\b(?:will|would|should|could|might|'ll|probably)\s+(?:take|need)\b(?!\s+(?:effect|place))|\b(?:\d+|a|an|one|two|three|half)[- ](?:day|week|hour|month)s?[- ](?:project|task|effort|of work|build|port|rewrite)\b|\b(?:days?|weeks?|hours?|months?) of (?:work|effort|engineering)\b/i
// Durations of things that aren't someone's work: windows, schedules, rates, deploys, CI, waits, limits.
const NOT_EFFORT = /\b(?:ago|last|past|every|per|each|since|until|after|before|retention|ttl|timeouts?|window|schedule|cron|cache|expires?|deploy\w*|rerun|ci|checks?|migrat\w*|limit|cutoff|range|budget|behind|within|eta|back|wait\w*|cap|queue\w*|merge\w*|lag|delay|latency|uptime|old|recent|follow[- ]?up|remind|wake|seconds)\b|\b(?:once|twice|times|calls|requests|events|runs|alerts)\s+(?:an?|per)\s/i

export type DurationClaim = { sentence: string; text: string; ms: number; tense: 'past' | 'future' }

export function durationClaims(reply: string): DurationClaim[] {
  const out: DurationClaim[] = []
  const prose = reply.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ')
  for (const s of prose.split(/\n+|(?<=[.!?])\s+/)) {
    if (/^\s*\|/.test(s) || /["“][^"”]*\b(?:day|hour|week)/.test(s)) continue // table cells, quoted examples
    const m = s.match(DUR)
    if (!m || NOT_EFFORT.test(s)) continue
    const lo = m[1] ? Number(m[1]) : NUM[m[3].toLowerCase().replace(/^a\s+/, '').replace(/\s+of$/, '')] ?? 1
    const hi = m[2] ? Number(m[2]) : lo
    const unit = m[4].toLowerCase().replace(/s$/, '').replace(/^hr$|^hour$|^h$/, 'hour').replace(/^minute$/, 'min')
    const ms = ((lo + hi) / 2) * (UNIT[unit] ?? UNIT[unit.replace(/s$/, '')] ?? 0)
    if (!ms) continue
    const future = FUTURE_WORK.test(s), past = !future && FIRST_PERSON.test(s) && PAST_WORK.test(s)
    if (future || past) out.push({ sentence: s.trim().slice(0, 240), text: m[0], ms, tense: future ? 'future' : 'past' })
  }
  return out
}

// One correction for a reply whose time claims don't match the measurements. `consulted`: the agent
// already called effort this turn, so its forward estimate is grounded (whatever it concluded).
export function durationCorrection(reply: string, m: Measure, consulted: boolean): string | null {
  const claims = durationClaims(reply)
  if (!claims.length) return null
  const notes: string[] = []
  for (const c of claims) {
    if (c.tense === 'past' && m.calls && m.activeMs > 0) {
      const ratio = c.ms / m.activeMs
      if (ratio >= 3 || ratio <= 1 / 3)
        notes.push(`You wrote "${c.sentence}", but auto-m8 measured ${fmt(m.activeMs)} of active agent time for this conversation${m.sessions > 1 ? ' and its helpers' : ''} (${fmt(m.wallMs)} wall, first to last call). "${c.text}" is ${ratio >= 3 ? `${Math.round(ratio)}x more` : `${Math.round(1 / ratio)}x less`}. If the claim covers work in other chats, say which; otherwise restate it with the measured time.`)
    } else if (c.tense === 'future' && !consulted && c.ms >= UNIT.hour) {
      notes.push(`You estimated "${c.text}" ("${c.sentence}") without checking how long similar work took. Call effort (action=estimate, what=<the task>) and restate the estimate in agent time, citing the closest past PR; keep review/CI/deploy waits separate.`)
    }
    if (notes.length >= 2) break
  }
  return notes.length ? `TIME CHECK: ${notes.join(' ')}` : null
}
