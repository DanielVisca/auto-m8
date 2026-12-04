// Grounding in the chat: does each claim in a reply rest on work the agent actually did?
//
// At a glance (inline): nothing, unless a claim isn't what it says. Those get a wavy red underline
// and a small "!" whose tooltip says why. Each checked reply has a quiet chip in its corner.
// Drill down (right-click a reply, or click the chip or a "!"): the info panel's Grounding section
// shows what needs a look first, then the work the agent did that turn, then the backed claims with
// the exact snippet each value was found in, so you can spot-check that the checker itself is right.
//
// Data: server/grounding.ts (rules over the chat's own tool calls; no model). GET /api/grounding/claims.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLive } from './api'

export type GAtom = { kind: string; text: string; origin: 'evidence' | 'user' | 'memory' | 'model' | 'chosen' | 'restated' | 'derived' | 'unverifiable'; source?: string; snippet?: string }
export type GClaim = { text: string; type: string; support: string | null; hedged: boolean; method: string; atoms: GAtom[] }
export type GFlag = { claim: string; flag: string; severity: 'high' | 'medium'; reason: string }
export type GWork = { id: string; tool: string; kind: string; what: string; file?: string; seen?: number; total?: number; error?: boolean }
export type GReply = { at: number; head: string; work: GWork[]; claims: GClaim[]; flags: GFlag[] }

export function useGrounding(convId: string | null | undefined) {
  return useLive<{ replies: GReply[] }>(convId ? `/api/grounding/claims?id=${encodeURIComponent(convId)}` : null, ['grounding' as any]).data?.replies ?? []
}

const norm = (t: string) => t.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`#>|]/g, '').replace(/\s+/g, ' ').trim()
export function replyFor(replies: GReply[], text: string): GReply | undefined {
  if (!text || !replies.length) return undefined
  const t = norm(text)
  for (let i = replies.length - 1; i >= 0; i--) { const h = replies[i].head.slice(0, 90); if (h.length > 20 && t.includes(h)) return replies[i] }
  return undefined
}

// What the flag means, in words. Shown as the "!" tooltip and in the panel.
export const FLAG_LABEL: Record<string, string> = {
  value_not_in_evidence: 'Not found in anything it saw',
  cited_unseen: 'Cites a line it never saw',
  process_claim_unbacked: "Says it did work it didn't do",
  process_claim_overstated: 'Says it covered more than it did',
  negative_without_search: "Says something isn't there without searching",
  partial_read: 'Concludes from a file it mostly didn’t read',
}
const flagged = (r: GReply) => { const by = new Map<string, GFlag[]>(); for (const f of r.flags) by.set(f.claim, [...(by.get(f.claim) ?? []), f]); return by }
const worst = (fs: GFlag[]) => fs.some(f => f.severity === 'high') ? 'high' : 'medium'

// ---------- selection: which reply's breakdown is open, and which claim is in focus ----------
type Sel = { convId: string; at: number; claim?: string; n: number } | null
let sel: Sel = null
const subs = new Set<(s: Sel) => void>()
export function openGrounding(convId: string, at: number, claim?: string) {
  sel = { convId, at, claim, n: (sel?.n ?? 0) + 1 }
  subs.forEach(f => f(sel))
  dispatchEvent(new CustomEvent('perch-open-details'))
}
export const closeGrounding = () => { sel = null; subs.forEach(f => f(sel)) }
// The mark on a reply toggles: open its breakdown and show its concerns in place, or close both.
export function toggleGrounding(convId: string, at: number) { if (sel && sel.convId === convId && sel.at === at && !sel.claim) closeGrounding(); else openGrounding(convId, at) }
function useSel() { const [s, set] = useState<Sel>(sel); useEffect(() => { subs.add(set); return () => { subs.delete(set) } }, []); return s }

// ---------- inline: underline flagged sentences, "!" at the end of each ----------
const H: any = (globalThis as any).Highlight
const registry = new Map<string, { flag: Range[]; warn: Range[]; focus: Range[] }>()
function paint() {
  const reg = (globalThis as any).CSS?.highlights
  if (!reg || !H) return
  const flag: Range[] = [], warn: Range[] = [], focus: Range[] = []
  for (const v of registry.values()) { flag.push(...v.flag); warn.push(...v.warn); focus.push(...v.focus) }
  reg.set('g-flag', new H(...flag)); reg.set('g-warn', new H(...warn)); reg.set('g-focus', new H(...focus))
}

// Find a claim's sentence in the rendered text. Markdown, code and PR pills change the text, so match
// on normalised text and fall back to the claim's opening words through to the end of its sentence.
function rangeOf(root: HTMLElement, claim: string): Range | null {
  const nodes: { n: Text; raw: number }[] = [], map: [Text, number][] = []
  let flat = ''
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: n => (n.parentElement?.closest('.g-badge, pre') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) })
  let space = true
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    nodes.push({ n, raw: 0 })
    const s = n.data
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (/[*_`#>|]/.test(ch)) continue
      if (/\s/.test(ch)) { if (space) continue; space = true; flat += ' '; map.push([n, i]); continue }
      space = false; flat += ch; map.push([n, i])
    }
    if (!space) { flat += ' '; map.push([n, s.length]); space = true }
  }
  const want = norm(claim)
  let a = flat.indexOf(want), b = a >= 0 ? a + want.length : -1
  if (a < 0) {
    for (let k = Math.min(want.length, 60); k >= 24 && a < 0; k -= 6) a = flat.indexOf(want.slice(0, k))
    if (a < 0) return null
    const end = flat.slice(a).search(/[.!?](\s|$)/)
    b = end >= 0 ? a + end + 1 : Math.min(flat.length, a + want.length)
  }
  const [sn, so] = map[a], [en, eo] = map[Math.max(a, b - 1)]
  const r = document.createRange()
  r.setStart(sn, so); r.setEnd(en, Math.min(eo + 1, en.data.length))
  return r
}

export function Grounded({ convId, reply, children }: { convId?: string | null; reply?: GReply; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const s = useSel()
  const [badges, setBadges] = useState<{ x: number; y: number; claim: string; flags: GFlag[] }[]>([])
  const key = useMemo(() => `${convId}:${reply?.at}:${Math.random()}`, [convId, reply?.at])
  const scrolled = useRef(0)
  const byClaim = useMemo(() => reply ? flagged(reply) : new Map<string, GFlag[]>(), [reply])
  const open = !!(s && reply && s.convId === convId && s.at === reply.at) // its breakdown is open: show every concern in place
  const focusClaim = open ? s!.claim : undefined
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !reply) return
    const place = () => {
      const flagRanges: Range[] = [], warnRanges: Range[] = [], focus: Range[] = [], out: typeof badges = []
      const box = el.getBoundingClientRect()
      for (const [claim, fs] of byClaim) {
        const high = worst(fs) === 'high'
        if (!high && !open) continue // until you open the breakdown, only clear problems are marked
        const r = rangeOf(el, claim)
        if (!r) continue
        ;(high ? flagRanges : warnRanges).push(r)
        const rects = r.getClientRects(), last = rects[rects.length - 1]
        if (last) out.push({ x: last.right - box.left + 2, y: last.top - box.top, claim, flags: fs })
      }
      if (focusClaim) { const r = rangeOf(el, focusClaim); if (r) { focus.push(r); if (s && scrolled.current !== s.n) { scrolled.current = s.n; (r.startContainer.parentElement ?? el).scrollIntoView({ block: 'center', behavior: 'smooth' }) } } }
      registry.set(key, { flag: flagRanges, warn: warnRanges, focus }); paint(); setBadges(out)
    }
    place()
    const ro = new ResizeObserver(() => place())
    ro.observe(el)
    return () => { ro.disconnect(); registry.delete(key); paint() }
  }, [reply, byClaim, focusClaim, open, s?.n]) // eslint-disable-line
  return (
    <div ref={ref} className="grounded">
      {children}
      {reply && badges.map(b => <button key={b.claim} className={`g-badge ${worst(b.flags)}`} style={{ left: b.x, top: b.y }}
        title={b.flags.map(f => `${FLAG_LABEL[f.flag] ?? f.flag}: ${f.reason}`).join('\n')} aria-label="Grounding problem: open breakdown"
        onClick={e => { e.stopPropagation(); openGrounding(convId!, reply.at, b.claim) }}>!</button>)}
    </div>
  )
}

// The status mark, top right of each checked reply: a faint ✓ when nothing is off, an amber "!" ring
// when a value is worth a glance, a red "!" when a claim doesn't match the work behind it. Clicking it
// opens the breakdown and shows the concerns in place; clicking again hides them.
export function GroundMark({ convId, reply }: { convId: string; reply?: GReply }) {
  const s = useSel()
  if (!reply) return null
  const checked = reply.claims.filter(c => c.atoms.length || c.method === 'rule' && c.support).length
  const bad = new Set(reply.flags.filter(f => f.severity === 'high').map(f => f.claim)).size
  const glance = new Set(reply.flags.filter(f => f.severity !== 'high').map(f => f.claim)).size
  if (!checked && !bad && !glance) return null
  const state = bad ? 'bad' : glance ? 'warn' : 'ok'
  const on = !!s && s.convId === convId && s.at === reply.at
  const title = bad ? `${bad} claim${bad > 1 ? 's' : ''} ${bad > 1 ? "don't" : "doesn't"} match the work behind ${bad > 1 ? 'them' : 'it'}`
    : glance ? `${glance} value${glance > 1 ? 's' : ''} the agent may have worked out itself; worth a glance`
    : `${checked} claim${checked > 1 ? 's' : ''} checked against the work in this turn; nothing off`
  return <button className={`g-mark ${state} ${on ? 'on' : ''}`} onClick={e => { e.stopPropagation(); toggleGrounding(convId, reply.at) }}
    title={`${title}. ${on ? 'Click to hide.' : 'Click for the breakdown.'}`} aria-label={`Grounding: ${title}`} aria-pressed={on}>{state === 'ok' ? '✓' : '!'}</button>
}

// ---------- the panel ----------
const ORIGIN: Record<string, { label: string; cls: string }> = {
  evidence: { label: 'tool output', cls: 'ok' }, derived: { label: 'worked out from tool output', cls: 'ok' },
  user: { label: 'given to it', cls: 'given' }, memory: { label: 'memory', cls: 'mem' },
  chosen: { label: 'its own tool call', cls: 'given' }, restated: { label: 'its own earlier reply', cls: 'mem' },
  unverifiable: { label: 'maybe a screenshot (unchecked)', cls: 'unk' }, model: { label: 'nowhere', cls: 'bad' },
}
const KIND_ICON: Record<string, string> = { file_read: '▤', search: '⌕', mcp: '◇', tool: '•', listing: '☰' }
const fmtTime = (t: number) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

export function GroundingPanel({ convId }: { convId: string }) {
  const s = useSel()
  const replies = useGrounding(s?.convId === convId ? convId : null)
  const ref = useRef<HTMLElement>(null)
  useEffect(() => { if (s?.convId === convId) ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }) }, [s?.n]) // eslint-disable-line
  if (!s || s.convId !== convId) return null
  const r = replies.find(x => x.at === s.at)
  return (
    <section ref={ref} className="grounding">
      <h4>Grounding <span className="muted small">{r ? `reply at ${fmtTime(r.at)}` : ''} <button className="link small" onClick={closeGrounding} aria-label="Close grounding">×</button></span></h4>
      {!r ? <div className="muted small">Checking this reply…</div> : <Breakdown convId={convId} r={r} focus={s.claim} />}
    </section>
  )
}

function Breakdown({ convId, r, focus }: { convId: string; r: GReply; focus?: string }) {
  const by = flagged(r)
  const flaggedClaims = r.claims.filter(c => by.has(c.text) && worst(by.get(c.text)!) === 'high')
  const glance = r.claims.filter(c => by.has(c.text) && worst(by.get(c.text)!) !== 'high')
  const backed = r.claims.filter(c => !by.has(c.text) && c.atoms.length)
  const unchecked = r.claims.filter(c => !by.has(c.text) && !c.atoms.length)
  const counts = {
    tool: backed.filter(c => c.atoms.every(a => a.origin === 'evidence' || a.origin === 'derived')).length,
    given: backed.filter(c => c.atoms.some(a => a.origin !== 'evidence' && a.origin !== 'derived' && a.origin !== 'model') && !c.atoms.some(a => a.origin === 'model')).length,
    mixed: backed.filter(c => c.atoms.some(a => a.origin === 'model')).length + glance.length,
    flagged: flaggedClaims.length, unchecked: unchecked.length,
  }
  const total = r.claims.length || 1
  const verdict = flaggedClaims.length
    ? <div className="g-verdict bad">! {flaggedClaims.length} claim{flaggedClaims.length > 1 ? 's' : ''} {flaggedClaims.length > 1 ? "don't" : "doesn't"} match the work behind {flaggedClaims.length > 1 ? 'them' : 'it'}</div>
    : backed.length || glance.length ? <div className="g-verdict ok">✓ Nothing contradicts the work behind this reply{glance.length ? <span className="muted small"> · {glance.length} value{glance.length > 1 ? 's' : ''} to glance at</span> : null}</div>
    : <div className="g-verdict muted">Nothing in this reply had concrete values to check</div>
  return <>
    {verdict}
    <div className="g-bar" role="img" aria-label="How the claims in this reply break down">
      {counts.tool > 0 && <i className="ok" style={{ flex: counts.tool }} />}{counts.given > 0 && <i className="given" style={{ flex: counts.given }} />}
      {counts.mixed > 0 && <i className="warn" style={{ flex: counts.mixed }} />}{counts.flagged > 0 && <i className="bad" style={{ flex: counts.flagged }} />}
      {counts.unchecked > 0 && <i className="none" style={{ flex: counts.unchecked }} />}
      {total === 0 && <i className="none" style={{ flex: 1 }} />}
    </div>
    <div className="g-legend small muted">
      {counts.tool > 0 && <span><i className="ok" />{counts.tool} from tool output</span>}
      {counts.given > 0 && <span><i className="given" />{counts.given} from you or memory</span>}
      {counts.mixed > 0 && <span><i className="warn" />{counts.mixed} worked out by the agent</span>}
      {counts.flagged > 0 && <span><i className="bad" />{counts.flagged} flagged</span>}
      {counts.unchecked > 0 && <span><i className="none" />{counts.unchecked} not checkable</span>}
    </div>

    {flaggedClaims.length > 0 && <div className="g-group">
      <div className="g-sub">Needs a look</div>
      {flaggedClaims.map(c => <ClaimRow key={c.text} convId={convId} at={r.at} c={c} flags={by.get(c.text)} open focus={focus === c.text} />)}
    </div>}

    {glance.length > 0 && <div className="g-group">
      <div className="g-sub">Worth a glance <span className="muted">values it may have worked out itself</span></div>
      {glance.map(c => <ClaimRow key={c.text} convId={convId} at={r.at} c={c} flags={by.get(c.text)} focus={focus === c.text} />)}
    </div>}

    <Work work={r.work} />

    {backed.length > 0 && <details className="g-group" open={!flaggedClaims.length && backed.length <= 6}>
      <summary className="g-sub">Backed claims <span className="muted">{backed.length}</span><span className="muted small"> · click a value to see where it was found</span></summary>
      {backed.map(c => <ClaimRow key={c.text} convId={convId} at={r.at} c={c} focus={focus === c.text} />)}
    </details>}

    {unchecked.length > 0 && <details className="g-group">
      <summary className="g-sub">Not checkable <span className="muted">{unchecked.length}</span></summary>
      <div className="muted small g-note">These sentences have no numbers, dates, lines, files or IDs to trace, so the rules don't judge them. Read them as the agent's reasoning.</div>
      {unchecked.map(c => <div key={c.text} className="g-claim plain" onClick={() => openGrounding(convId, r.at, c.text)}>{c.text}</div>)}
    </details>}
    <div className="muted small g-foot">Checked by rules against this chat's tool calls; no model involved.</div>
  </>
}

function ClaimRow({ convId, at, c, flags, open, focus }: { convId: string; at: number; c: GClaim; flags?: GFlag[]; open?: boolean; focus?: boolean }) {
  const [shown, setShown] = useState<number | null>(open ? c.atoms.findIndex(a => a.origin === 'model') : null)
  return (
    <div className={`g-claim ${flags ? worst(flags) : ''} ${focus ? 'focus' : ''}`}>
      <div className="g-claim-text" onClick={() => openGrounding(convId, at, c.text)} title="Show it in the message">{c.text}</div>
      {flags?.map((f, i) => <div key={i} className="g-reason"><b>{FLAG_LABEL[f.flag] ?? f.flag}.</b> {f.reason}</div>)}
      {c.atoms.length > 0 && <div className="g-atoms">
        {c.atoms.map((a, i) => <button key={i} className={`g-atom ${ORIGIN[a.origin]?.cls ?? ''} ${shown === i ? 'on' : ''}`} onClick={() => setShown(shown === i ? null : i)}
          title={`${a.kind}: came from ${ORIGIN[a.origin]?.label ?? a.origin}${a.source ? ` (${a.source})` : ''}`}>{a.text}</button>)}
      </div>}
      {shown != null && shown >= 0 && c.atoms[shown] && <Source a={c.atoms[shown]} />}
    </div>
  )
}

function Source({ a }: { a: GAtom }) {
  if (a.origin === 'model') return <div className="g-source bad small">Nothing it saw contained <code>{a.text}</code>{a.kind === 'number' ? ' in any form: not as written, rounded, in another unit, or worked out from two numbers it had' : a.kind === 'time' ? ', and no timestamp it saw falls in that minute' : ''}. The agent produced it.</div>
  const needle = a.kind === 'quote' ? a.text.replace(/`/g, '') : a.text.replace(/\s?(UTC|days?|hours?|minutes?)$/i, '')
  const snip = a.snippet ?? ''
  const i = snip.toLowerCase().indexOf(needle.toLowerCase())
  return (
    <div className="g-source small">
      <div className="muted">Found in {a.source ?? ORIGIN[a.origin]?.label}</div>
      {snip && <pre>{i >= 0 ? <>{snip.slice(0, i)}<mark>{snip.slice(i, i + needle.length)}</mark>{snip.slice(i + needle.length)}</> : snip}</pre>}
    </div>
  )
}

function Work({ work }: { work: GWork[] }) {
  const [all, setAll] = useState(false)
  if (!work.length) return <div className="g-group"><div className="g-sub">Work this turn</div><div className="muted small">No tool calls this turn: the reply is from what it already had.</div></div>
  const files = work.filter(w => w.file && w.total), list = all ? work : work.slice(0, 6)
  const seenFiles = [...new Map(files.map(w => [w.file, w])).values()]
  return (
    <div className="g-group">
      <div className="g-sub">Work this turn <span className="muted">{work.length} tool call{work.length > 1 ? 's' : ''}</span></div>
      {seenFiles.length > 0 && <div className="g-files">
        {seenFiles.map(w => { const pct = Math.round(100 * (w.seen ?? 0) / (w.total ?? 1)); return (
          <div key={w.file} className="g-file" title={`${w.seen} of ${w.total} lines seen so far in this chat`}>
            <span className="g-fname">{w.file}</span><span className="g-cov"><i style={{ width: `${Math.max(pct, 2)}%` }} className={pct < 30 ? 'low' : pct < 80 ? 'mid' : ''} /></span><span className="muted small">{w.seen}/{w.total}</span>
          </div>) })}
      </div>}
      {list.map(w => <div key={w.id} className={`g-work ${w.error ? 'err' : ''}`} title={w.what}><span className="g-ico">{KIND_ICON[w.kind] ?? '•'}</span><span className="g-what">{w.what}</span>{w.error && <span className="bad small">error</span>}</div>)}
      {work.length > 6 && <button className="link small" onClick={() => setAll(!all)}>{all ? 'show fewer' : `show all ${work.length}`}</button>}
    </div>
  )
}
