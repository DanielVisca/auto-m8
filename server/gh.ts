// GitHub through the gh CLI, for the background syncs (PR status, the shepherd).
//
// Two things went wrong before this existed:
// - gh exits non-zero when any alias in a batched GraphQL query fails (one deleted PR, one repo you
//   lost access to), even though stdout still holds the data for every other PR. The whole batch
//   was thrown away, every tick, so 39 good PRs never updated because of one bad one.
// - When api.github.com was unreachable (VPN, wifi), every sync kept firing and failing on its own
//   schedule. Now the first connection failure pauses GitHub calls with a growing back-off.
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './settings.ts'
import { promisify } from 'node:util'
import { recordError, resolveErrors } from './errors.ts'
import { db, all, run } from './db.ts'

const exec = promisify(execFile)

export const NETWORK = /error connecting to|TLS handshake timeout|connection reset|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|i\/o timeout|no such host|network is unreachable|Client\.Timeout|context deadline exceeded/i
// GitHub's answers when a budget is spent. GraphQL (5,000 points/hour) and REST core (5,000
// requests/hour) are separate budgets shared by every tool on the account, so one used-up budget
// pauses only the calls that spend it. Secondary limits (too many at once) pause everything briefly.
export const RATE_LIMIT = /API rate limit (already )?exceeded|graphql_rate_limit|secondary rate limit|abuse detection/i

// Back-off while GitHub can't be reached: 1, 2, 4 ... up to 15 minutes, cleared by any success.
let offlineUntil = 0
let failures = 0
export const ghOffline = () => Date.now() < offlineUntil || ghLimited('graphql') > 0
export function noteGhNetworkFailure() { failures++; offlineUntil = Date.now() + Math.min(15, 2 ** (failures - 1)) * 60_000 }
export function noteGhOk() { failures = 0; offlineUntil = 0 }
// The error gh() throws for a call it skipped because an earlier call already found GitHub unreachable.
export const isGhSkippedOffline = (e: unknown) => /skipped, api\.github\.com was unreachable/.test(String((e as any)?.message ?? e))
export const ghBackoff = () => ({ failures, until: offlineUntil, limited: { ...limitedUntil } })

// ---------- rate limits: pause until the reset, and count who spends the budget ----------
// Which budget a gh command spends. gh pr/issue/repo view use GraphQL; gh api <path> uses REST core;
// gh search uses REST search (30/minute); auth and local commands spend nothing.
export type GhResource = 'graphql' | 'core' | 'search' | 'none'
export function resourceOf(args: string[]): GhResource {
  const [a, b] = args
  if (a === 'api') return b === 'graphql' ? 'graphql' : /^\/?search\//.test(b ?? '') ? 'search' : b === 'rate_limit' ? 'none' : 'core'
  if (a === 'search') return 'search'
  if (a === 'auth' || a === 'version' || a === 'config') return 'none'
  return 'graphql'
}
const limitedUntil: Record<string, number> = {}
// When a budget is spent, until when (ms) perch leaves it alone; 0 if it isn't.
export const ghLimited = (r: GhResource) => Math.max(limitedUntil[r] ?? 0, limitedUntil.all ?? 0) > Date.now() ? Math.max(limitedUntil[r] ?? 0, limitedUntil.all ?? 0) : 0
export function noteGhRateLimited(r: GhResource, until: number) {
  const key = r === 'none' ? 'all' : r
  limitedUntil[key] = Math.max(limitedUntil[key] ?? 0, until)
  console.log(`[gh] ${key} rate limit hit; pausing those GitHub calls until ${new Date(limitedUntil[key]).toLocaleTimeString()}`)
}
export const clearGhRateLimits = () => { for (const k of Object.keys(limitedUntil)) delete limitedUntil[k] }

// Calls per perch module per hour: which part of perch spends GitHub's budget. Kept in memory for a
// week and written to gh_usage every minute, so a restart no longer wipes the history and the peaks
// stay visible (before, /api/github/budget only ever showed the hours since the last restart).
// points: GitHub's GraphQL rate-limit cost of those calls. One call is not one point: a batch of 10
// PRs that reads each review thread's last comment costs 7, so counting calls made auto-m8's own
// spend look like a third of what GitHub charged and the rest got blamed on other tools.
type Tally = { calls: number; failed: number; limited: number; skipped: number; byResource: Record<string, number>; byFn?: Record<string, number>; points?: number; pointsByFn?: Record<string, number> }
const usage = new Map<number, Map<string, Tally>>()
const HOUR = 3600_000
const KEEP_HOURS = 7 * 24
const dirty = new Set<string>() // `${hour}|${caller}` written since the last flush
try {
  db.exec('create table if not exists gh_usage (hour integer not null, caller text not null, tally text not null, primary key (hour, caller))')
  for (const r of all<{ hour: number; caller: string; tally: string }>('select hour, caller, tally from gh_usage where hour >= ?', Date.now() - KEEP_HOURS * HOUR)) {
    if (!usage.has(r.hour)) usage.set(r.hour, new Map())
    try { usage.get(r.hour)!.set(r.caller, JSON.parse(r.tally)) } catch {}
  }
} catch (e) { console.error('[gh] usage history unavailable', e) }
export function flushGhUsage() {
  if (!dirty.size) return
  const keys = [...dirty]; dirty.clear()
  try {
    for (const k of keys) {
      const [h, caller] = [Number(k.slice(0, k.indexOf('|'))), k.slice(k.indexOf('|') + 1)]
      const t = usage.get(h)?.get(caller)
      if (t) run('insert into gh_usage (hour, caller, tally) values (?, ?, ?) on conflict(hour, caller) do update set tally = excluded.tally', h, caller, JSON.stringify(t))
    }
    run('delete from gh_usage where hour < ?', Date.now() - 30 * 24 * HOUR)
  } catch (e) { for (const k of keys) dirty.add(k); console.error('[gh] usage flush failed', e) }
}
setInterval(flushGhUsage, 60_000).unref?.()
process.once('beforeExit', flushGhUsage)
function callerOf(stack = new Error().stack ?? ''): string {
  return callerAndFn(stack).caller
}
// The module and the function in it that made the call ("shepherd", "snapshots"): which loop in a
// module spends the budget, not just which file.
function callerAndFn(stack = new Error().stack ?? ''): { caller: string; fn: string } {
  for (const line of stack.split('\n').slice(1)) {
    const f = line.match(/\/server\/([\w.-]+)\.ts:/)?.[1]
    if (f && f !== 'gh') return { caller: f, fn: line.match(/at (?:async )?(?:[\w$]+\.)?([\w$<>]+) \(/)?.[1] ?? '?' }
  }
  return { caller: 'other', fn: '?' }
}
function tally(caller: string, r: GhResource, kind: 'ok' | 'failed' | 'limited' | 'skipped', fn?: string, at = Date.now(), points?: number) {
  const h = Math.floor(at / HOUR) * HOUR
  if (!usage.has(h)) { usage.set(h, new Map()); for (const k of usage.keys()) if (k < h - KEEP_HOURS * HOUR) usage.delete(k) }
  const m = usage.get(h)!
  const t = m.get(caller) ?? { calls: 0, failed: 0, limited: 0, skipped: 0, byResource: {} }
  if (kind === 'skipped') t.skipped++
  else { t.calls++; t.byResource[r] = (t.byResource[r] ?? 0) + 1; if (fn) (t.byFn ??= {})[fn] = (t.byFn[fn] ?? 0) + 1; if (kind === 'failed') t.failed++; if (kind === 'limited') { t.failed++; t.limited++ }
    // A GraphQL call whose cost wasn't read (agent calls, --jq output) costs at least 1 point.
    if (r === 'graphql') { const p = points ?? 1; t.points = (t.points ?? 0) + p; if (fn) (t.pointsByFn ??= {})[fn] = (t.pointsByFn[fn] ?? 0) + p } }
  m.set(caller, t)
  dirty.add(`${h}|${caller}`)
}
// ---------- agent sessions' own gh calls ----------
// Agents (Claude, Codex) run gh themselves, outside this wrapper. On Dec 1 the account's GraphQL
// budget ran out while auto-m8's own pollers made ~900 calls/hour, so the rest came from somewhere
// unmeasured. A shim on the PATH auto-m8 gives agents logs each call (time, conversation, the first
// two words of the command, never its arguments) and execs the real gh; the log is folded into the
// same per-hour tally under caller "agent", with the subcommand as the function.
export const GH_SHIM_DIR = join(DATA_DIR, 'bin')
const AGENT_LOG = join(DATA_DIR, 'gh-agent.log')
export function installGhShim(): string | null {
  try {
    const real = execFileSync('/bin/sh', ['-c', 'command -v gh'], { encoding: 'utf8', env: { ...process.env, PATH: String(process.env.PATH ?? '').split(':').filter(d => d !== GH_SHIM_DIR).join(':') } }).trim()
    if (!real) return null
    mkdirSync(GH_SHIM_DIR, { recursive: true })
    const shim = join(GH_SHIM_DIR, 'gh')
    const body = `#!/bin/sh\n# auto-m8: count agent gh calls (see server/gh.ts), then run the real gh\nprintf '%s\\t%s\\t%s %s\\n' "$(date +%s)" "\${PERCH_CONVERSATION_ID:-}" "\${1:-}" "\$(printf '%s' "\${2:-}" | cut -c1-40)" >> ${JSON.stringify(AGENT_LOG)} 2>/dev/null\nexec ${JSON.stringify(real)} "$@"\n`
    if (!existsSync(shim) || readFileSync(shim, 'utf8') !== body) { writeFileSync(shim, body); chmodSync(shim, 0o755) }
    return shim
  } catch (e) { console.error('[gh] agent shim not installed', e); return null }
}
// "api repos/PostHog/posthog/pulls/12" -> "api repos"; "pr view" stays.
const agentFn = (cmd: string) => { const [a, b = ''] = cmd.split(' '); return a === 'api' ? `api ${b.replace(/^\//, '').split('/')[0] || '?'}` : `${a} ${b}`.trim() }
export function ingestAgentGhLog() {
  const taken = AGENT_LOG + '.ingest'
  try { renameSync(AGENT_LOG, taken) } catch { return }
  try {
    for (const line of readFileSync(taken, 'utf8').split('\n')) {
      const [ts, , cmd = ''] = line.split('\t')
      if (!ts || !cmd.trim()) continue
      const [a, b] = cmd.split(' ')
      tally('agent', resourceOf([a, b]), 'ok', agentFn(cmd), Number(ts) * 1000)
    }
  } finally { try { unlinkSync(taken) } catch {} }
}
setInterval(() => { try { ingestAgentGhLog() } catch (e) { console.error('[gh] agent log', e) } }, 60_000).unref?.()

// What GitHub said about the GraphQL budget at the last probe.
export type GhBudget = { limit: number; used: number; remaining: number; resetAt: number; at: number }
let lastBudget: GhBudget | null = null
// True once most of this hour's GraphQL budget is gone (>= 70% used, per a probe less than 10 minutes
// old and still inside GitHub's window). Optional pollers (orchestra watches, presence) skip their
// tick while it holds, so perch doesn't spend the budget down to zero and stall the shepherd.
export function ghPressure(now = Date.now()): boolean {
  const b = lastBudget
  return !!b && b.limit > 0 && now - b.at < 10 * 60_000 && b.resetAt > now && b.used / b.limit >= 0.7
}
export const setGhBudgetForTest = (b: GhBudget | null) => { lastBudget = b }
export function ghUsage(maxHours = 24) {
  const since = Math.floor(Date.now() / HOUR) * HOUR - (maxHours - 1) * HOUR
  const hours = [...usage].filter(([h]) => h >= since).sort(([a], [b]) => b - a).map(([hour, m]) => ({
    hour, total: [...m.values()].reduce((s, t) => s + t.calls, 0), points: [...m.values()].reduce((s, t) => s + (t.points ?? 0), 0),
    callers: [...m].map(([caller, t]) => ({ caller, ...t })).sort((a, b) => b.calls - a.calls),
  }))
  return { graphql: lastBudget, limited: Object.fromEntries(Object.entries(limitedUntil).filter(([, u]) => u > Date.now())), hours }
}

// When a budget runs out, ask GitHub when it resets (these probes are free) and pause until then.
async function resetFor(r: GhResource, said: string): Promise<number> {
  const fallback = Date.now() + (/secondary|abuse/i.test(said) ? 60_000 : 5 * 60_000)
  try {
    if (r === 'graphql') { const b = await probeGraphql(); if (b && b.remaining === 0) return b.resetAt + 5_000 }
    else if (r === 'core' || r === 'search') {
      const j = JSON.parse((await exec('gh', ['api', 'rate_limit'], { timeout: 15_000 })).stdout)
      const x = j?.resources?.[r]; if (x && x.remaining === 0) return x.reset * 1000 + 5_000
    }
  } catch {}
  return fallback
}
// The GraphQL budget, read from the response headers (they're sent even when it's spent).
export async function probeGraphql(): Promise<GhBudget | null> {
  let out = ''
  try { out = (await exec('gh', ['api', 'graphql', '-i', '-f', 'query={ rateLimit { remaining } }'], { timeout: 15_000 })).stdout }
  catch (e: any) { out = String(e?.stdout ?? '') }
  const h = (n: string) => Number(out.match(new RegExp(`^x-ratelimit-${n}:\\s*(\\d+)`, 'im'))?.[1])
  if (!Number.isFinite(h('limit')) || !Number.isFinite(h('reset'))) return null
  lastBudget = { limit: h('limit'), used: h('used'), remaining: h('remaining'), resetAt: h('reset') * 1000, at: Date.now() }
  for (const fn of onGhBudget) try { fn(lastBudget) } catch {}
  return lastBudget
}
export const onGhBudget = new Set<(b: GhBudget) => void>()
// Settings → Health gets a line once 80% of the hour's GraphQL budget is gone, naming the parts of
// perch that made the most calls this hour; it clears once the budget is back under half.
// The budget is shared by every tool on the account (agents running gh, editors, CI tokens), so the
// line says who spent it: when auto-m8's own GraphQL calls in GitHub's window are under half the points
// used, it's other tools, which no change to perch fixes (self-fix leaves those alone).
export function budgetNotice(b: GhBudget): string | null {
  if (!b.limit || b.used / b.limit < 0.8) return null
  const hours = ghUsage().hours
  const top = [...(hours[0]?.callers ?? [])].sort((x, y) => (y.points ?? 0) - (x.points ?? 0)).slice(0, 4).map(c => `${c.caller} ${c.points ?? 0}`).join(', ')
  const windowStart = b.resetAt - HOUR
  // GitHub's window doesn't line up with clock hours, so this counts the whole hours it overlaps.
  const mine = hours.filter(h => h.hour + HOUR > windowStart).reduce((s, h) => s + h.callers.reduce((t, c) => t + (c.points ?? c.byResource.graphql ?? 0), 0), 0)
  const used = `${b.used.toLocaleString()} of ${b.limit.toLocaleString()} GitHub GraphQL points this hour (resets ${new Date(b.resetAt).toLocaleTimeString()})`
  if (mine * 2 < b.used) return `GitHub budget: other tools on your GitHub account have used ${used}; auto-m8's GraphQL calls cost ${mine.toLocaleString()} points of those, and pauses its own until the reset.${top ? ` auto-m8's GraphQL points this hour: ${top}.` : ''}`
  return `GitHub budget: auto-m8's account has used ${used}.${top ? ` auto-m8's GraphQL points this hour: ${top}.` : ''}`
}
onGhBudget.add(b => {
  const n = budgetNotice(b)
  if (n) recordError('GitHub budget', new Error(n))
  else if (b.used / b.limit < 0.5) resolveErrors('GitHub budget')
})
let probing: NodeJS.Timeout | null = null
// Probe every 5 minutes once perch has used gh, so a budget heading for empty shows up before it runs out.
function startProbing() {
  if (probing || process.env.PERCH_NO_GH_PROBE) return
  probing = setInterval(() => { probeGraphql().catch(() => {}) }, 5 * 60_000)
  probing.unref?.()
  setTimeout(() => { probeGraphql().catch(() => {}) }, 10_000).unref?.()
}

// Every gh call perch makes goes through here (drop-in for exec('gh', args, opts)): a spent budget
// is skipped without calling GitHub, a rate-limit answer pauses that budget until its reset, and
// each call is counted against the perch module that made it.
export async function ghExec(args: string[], opts: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ stdout: string; stderr: string }> {
  const r = resourceOf(args), { caller, fn } = callerAndFn()
  startProbing()
  const until = r === 'none' ? 0 : ghLimited(r)
  if (until) {
    tally(caller, r, 'skipped')
    throw Object.assign(new Error(`gh ${args.slice(0, 2).join(' ')}: skipped, GitHub's ${r} rate limit is used up (auto-m8 resumes at ${new Date(until).toLocaleTimeString()})`), { rateLimited: true, stdout: '', stderr: '' })
  }
  const costed = withCost(args)
  try {
    // Timed as a span by latency.ts's subprocess instrumentation ("gh api graphql").
    const out = await exec('gh', costed ?? args, opts as any)
    const { stdout, points } = costed ? takeCost(String(out.stdout)) : { stdout: String(out.stdout), points: undefined }
    tally(caller, r, 'ok', fn, Date.now(), points)
    return { stdout, stderr: String(out.stderr) }
  } catch (e: any) {
    let points: number | undefined
    if (costed && e?.stdout) { const t = takeCost(String(e.stdout)); e.stdout = t.stdout; points = t.points }
    const said = `${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`
    if (RATE_LIMIT.test(said) && r !== 'none') {
      tally(caller, r, 'limited', undefined, Date.now(), points ?? 0)
      // a secondary limit is about bursts, not one budget: pause all of perch's GitHub calls briefly
      noteGhRateLimited(/secondary|abuse/i.test(said) ? 'none' : r, await resetFor(r, said))
    } else tally(caller, r, 'failed', undefined, Date.now(), points)
    throw e
  }
}

// Ask GitHub what a GraphQL query cost by adding `perchCost: rateLimit { cost }` to it (queries
// only: mutations have no rateLimit field), unless gh post-processes the output (--jq, -i, paging).
const COST_ALIAS = 'perchCost'
export function withCost(args: string[]): string[] | null {
  if (args[0] !== 'api' || args[1] !== 'graphql') return null
  if (args.some(a => /^(-q|--jq|-t|--template|-i|--include|--paginate|--silent|--verbose)$/.test(a) || /^--(jq|template)=/.test(a))) return null
  const at = args.findIndex((a, i) => i > 0 && /^(-f|--raw-field|-F|--field)$/.test(args[i - 1]) && a.startsWith('query='))
  if (at < 0) return null
  const q = args[at].slice('query='.length)
  const brace = q.indexOf('{')
  if (brace < 0 || /^\s*(mutation|subscription)\b/.test(q) || q.includes(COST_ALIAS)) return null
  const out = [...args]
  out[at] = `query=${q.slice(0, brace + 1)} ${COST_ALIAS}: rateLimit { cost } ${q.slice(brace + 1)}`
  return out
}
// Read the cost back and remove it, so callers see exactly the reply they asked for.
export function takeCost(stdout: string): { stdout: string; points: number | undefined } {
  if (!stdout.includes(COST_ALIAS)) return { stdout, points: undefined }
  try {
    const body = JSON.parse(stdout)
    const points = Number(body?.data?.[COST_ALIAS]?.cost)
    if (body?.data) delete body.data[COST_ALIAS]
    return { stdout: JSON.stringify(body), points: Number.isFinite(points) ? points : undefined }
  } catch { return { stdout, points: undefined } }
}

// A short error: what gh said, not the 10 KB query it was given (that used to fill the stored
// error detail and push gh's own message off the end).
function ghError(e: any, what: string): Error {
  if (e?.rateLimited) return Object.assign(new Error(String(e.message)), { rateLimited: true })
  const said = String(e?.stderr ?? '').trim() || String(e?.message ?? e).split('\n').slice(1).join(' ').trim()
  return new Error(`${what}: ${e?.killed ? 'timed out. ' : ''}${said.slice(0, 500) || 'failed'}`)
}

async function gh(args: string[], what: string, opts: { timeout?: number; maxBuffer?: number }) {
  if (Date.now() < offlineUntil) throw new Error(`${what}: skipped, api.github.com was unreachable (retrying after ${new Date(offlineUntil).toLocaleTimeString()})`)
  try {
    const r = await ghExec(args, { maxBuffer: opts.maxBuffer ?? 20e6, timeout: opts.timeout ?? 60_000 })
    noteGhOk()
    return { stdout: r.stdout, failed: null as any }
  } catch (e: any) {
    const said = `${e?.stderr ?? ''} ${e?.message ?? ''}`
    if (NETWORK.test(said)) noteGhNetworkFailure()
    return { stdout: String(e?.stdout ?? ''), failed: e }
  }
}

// One GraphQL query. Returns whatever data came back, plus the per-alias errors gh reported.
// Throws only when there is no usable data at all (offline, auth, timeout, malformed query).
export async function ghGraphql(query: string, opts: { timeout?: number; maxBuffer?: number } = {}): Promise<{ data: Record<string, any>; errors: string[] }> {
  const { stdout, failed } = await gh(['api', 'graphql', '-f', `query=${query}`], 'gh api graphql', opts)
  let body: any = null
  try { body = stdout ? JSON.parse(stdout) : null } catch {}
  if (body?.data && typeof body.data === 'object') {
    if (failed) noteGhOk() // reached GitHub; only some aliases failed
    const errors = (body.errors ?? []).map((x: any) => String(x?.message ?? x))
    if (!errors.length && failed) errors.push(String(failed.stderr ?? '').trim())
    return { data: body.data, errors }
  }
  if (failed) throw ghError(failed, 'gh api graphql')
  throw new Error('gh api graphql: empty reply')
}

// GitHub's own hiccups on a single GraphQL call: gh exiting 0 with nothing on stdout, a 5xx,
// "Something went wrong while executing your query", a dropped connection. They clear on the
// next try, so a follow-up call (like a second page of checks) retries them instead of failing.
export const GITHUB_TRANSIENT = /empty reply|HTTP 5\d\d|Something went wrong while executing your query|No server is currently available|unexpected EOF|timed out/i
export async function retryGitHub<T>(fn: () => Promise<T>, waits = [1_000, 3_000]): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn() } catch (e: any) {
      if (i >= waits.length || ghOffline() || !GITHUB_TRANSIENT.test(String(e?.message ?? e))) throw e
      await new Promise(r => setTimeout(r, waits[i]))
    }
  }
}

// Any other gh command, with the same back-off and short errors.
export async function ghJson<T = any>(args: string[], opts: { timeout?: number; maxBuffer?: number } = {}): Promise<T> {
  const what = `gh ${args.slice(0, 2).join(' ')}`
  const { stdout, failed } = await gh(args, what, opts)
  if (failed) throw ghError(failed, what)
  return JSON.parse(stdout) as T
}

export function checkContextFields(pullRequestNumber?: number) {
  const required = pullRequestNumber === undefined ? '' : `isRequired(pullRequestNumber: ${pullRequestNumber})`
  return `totalCount pageInfo { hasNextPage endCursor } nodes {
    ... on CheckRun { name conclusion status completedAt ${required} } ... on StatusContext { context state ${required} }
  }`
}

type CheckContext = { name?: string; conclusion?: string | null; status?: string; completedAt?: string | null; isRequired?: boolean; context?: string; state?: string }
type CheckPage = { nodes: CheckContext[]; totalCount?: number; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type CheckRollup = { id: string; state?: string | null; contexts: CheckPage }
type CheckSummary = { checks: 'passing' | 'failing' | 'running' | 'cancelled' | 'none'; failing: string[]; pending: string[]; optionalCancelled: string[] }

export function summarizeChecks(rollup: string | null | undefined, contexts: CheckContext[]): CheckSummary {
  const name = (c: CheckContext) => c.name ?? c.context ?? 'unnamed check'
  const failed = (c: CheckContext) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'STALE'].includes(c.conclusion ?? c.state ?? '')
  // GitHub sometimes leaves status IN_PROGRESS after publishing a final result and completion time.
  const pendingCheck = (c: CheckContext) => c.state === 'PENDING' || c.state === 'EXPECTED'
    || (!c.conclusion && !c.completedAt && !!c.status && c.status !== 'COMPLETED')
  const failing = contexts.filter(c => failed(c) || c.conclusion === 'CANCELLED' && c.isRequired !== false)
    .map(c => c.conclusion === 'CANCELLED' ? `${name(c)} (cancelled, ${c.isRequired ? 'required' : 'requirement unknown'})` : name(c))
  const pending = contexts.filter(pendingCheck).map(name)
  const optionalCancelled = contexts.filter(c => c.conclusion === 'CANCELLED' && c.isRequired === false).map(name)
  // A red rollup caused entirely by known optional cancellations is neither green nor a test failure.
  // Unknown states still preserve the aggregate failure instead of silently hiding it.
  const explainedByCancellation = optionalCancelled.length > 0 && contexts.every(c => pendingCheck(c)
    || ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion ?? c.state ?? '')
    || c.conclusion === 'CANCELLED' && c.isRequired === false)
  const red = failing.length > 0 || ['FAILURE', 'ERROR'].includes(rollup ?? '') && !explainedByCancellation
  const checks = red ? 'failing' : pending.length ? 'running' : optionalCancelled.length ? 'cancelled'
    : rollup === 'PENDING' || rollup === 'EXPECTED' ? 'running' : contexts.length ? 'passing' : 'none'
  return { checks, failing, pending, optionalCancelled }
}

// Follow the rollup's node ID, not the PR branch: a push between pages must not mix two heads.
// A missing/error page is not an empty page; callers must not use it to claim CI is green.
//
// PostHog PRs carry 100+ checks, so every read of one cost a second GraphQL call for page two, on
// every shepherd tick and board read (about a third of perch's hourly budget). Once the rollup is
// settled (SUCCESS / FAILURE / ERROR) its contexts don't change until a push or re-run, and either of
// those changes the rollup's id, state or count: so the full list is kept per rollup and reused.
const settledChecks = new Map<string, { at: number; nodes: CheckContext[] }>()
const SETTLED = new Set(['SUCCESS', 'FAILURE', 'ERROR'])
const SETTLED_TTL = 2 * 3600_000 // keyed by rollup id/state/count with every check finished: only a safety net
export const clearCheckCache = () => settledChecks.clear()
export async function checkContexts(rollup: CheckRollup | null | undefined, pullRequestNumber?: number): Promise<CheckContext[]> {
  if (!rollup) return []
  if (!rollup.contexts.pageInfo.hasNextPage) return [...rollup.contexts.nodes]
  const state = String(rollup.state ?? '')
  const key = SETTLED.has(state) && rollup.id ? `${rollup.id}|${state}|${rollup.contexts.totalCount ?? ''}|${pullRequestNumber ?? ''}` : ''
  const hit = key ? settledChecks.get(key) : undefined
  if (hit && Date.now() - hit.at < SETTLED_TTL) return [...hit.nodes]
  const nodes = await allContexts(rollup, pullRequestNumber)
  // A red rollup can still have checks running; only a list with every check finished is final.
  const done = nodes.every(n => n.name !== undefined ? n.status === 'COMPLETED' || !!n.completedAt : !/^(PENDING|EXPECTED)$/.test(String(n.state ?? '')))
  if (key && done) {
    settledChecks.set(key, { at: Date.now(), nodes })
    if (settledChecks.size > 500) for (const [k, v] of settledChecks) if (Date.now() - v.at >= SETTLED_TTL || settledChecks.size > 400) settledChecks.delete(k)
  }
  return [...nodes]
}
async function allContexts(rollup: CheckRollup, pullRequestNumber?: number): Promise<CheckContext[]> {
  let page = rollup.contexts
  const nodes = [...page.nodes]
  const seen = new Set<string>()
  while (page.pageInfo.hasNextPage) {
    const cursor = page.pageInfo.endCursor
    if (!rollup.id || !cursor || seen.has(cursor)) throw new Error('GitHub checks pagination did not advance')
    seen.add(cursor)
    const { data, errors } = await retryGitHub(() => ghGraphql(`{ node(id: ${JSON.stringify(rollup.id)}) {
      ... on StatusCheckRollup { contexts(first: 100, after: ${JSON.stringify(cursor)}) { ${checkContextFields(pullRequestNumber)} } }
    } }`))
    const next = data.node?.contexts
    if (errors.length || !next?.nodes || !next?.pageInfo) throw new Error(`GitHub checks: ${errors.join('; ') || 'missing context page'}`)
    page = next
    nodes.push(...page.nodes)
  }
  return nodes
}

// A batch of `repository { pullRequest }` aliases (p0, p1, ...) for PR urls, split into chunks.
// A chunk that fails as a whole is retried once as two halves, so one slow or oversized PR
// can't keep the others from updating. A chunk that still fails is reported in `failed` and the
// rest carry on; once GitHub is unreachable the remaining chunks are skipped. `missing` lists PRs
// GitHub answered for but doesn't know (deleted, renamed repo, no access).
export async function prBatch(urls: string[], fields: string | ((url: string) => string), opts: { size?: number; timeout?: number } = {}): Promise<{ prs: Map<string, any>; missing: string[]; errors: string[]; failed: Error | null }> {
  const prs = new Map<string, any>()
  const missing: string[] = []
  const errors: string[] = []
  let failed: Error | null = null
  const alias = (u: string, j: number) => {
    const [, owner, repo, , n] = new URL(u).pathname.split('/')
    return `p${j}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { pullRequest(number: ${Number(n)}) { ${typeof fields === 'function' ? fields(u) : fields} } }`
  }
  const one = async (chunk: string[], split: boolean): Promise<void> => {
    try {
      const { data, errors: errs } = await ghGraphql(`{ ${chunk.map(alias).join('\n')} }`, { timeout: opts.timeout })
      errors.push(...errs)
      chunk.forEach((u, j) => { const pr = data[`p${j}`]?.pullRequest; if (pr) prs.set(u, pr); else missing.push(u) })
    } catch (e: any) {
      if (split && chunk.length > 1 && !ghOffline() && !NETWORK.test(String(e?.message))) {
        const h = Math.ceil(chunk.length / 2)
        await one(chunk.slice(0, h), false)
        await one(chunk.slice(h), false)
        return
      }
      throw e
    }
  }
  const size = opts.size ?? 25
  for (let i = 0; i < urls.length; i += size) {
    try { await one(urls.slice(i, i + size), true) } catch (e: any) { failed = e; if (ghOffline()) break }
  }
  return { prs, missing, errors, failed }
}
