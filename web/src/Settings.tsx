import { useEffect, useState } from 'react'
import { ago, api, post, sendChat, shell, useLive } from './api'
import { Brand, brandFor } from './Brand'
import { ProfilesCard } from './Profile'
import { subChips, useBilling, useClaudeSubs } from './ClaudeAccounts'
import { PrSpendCard, SpendCard } from './Spend'
import { useBrowser } from './BrowserView'
import { Kits } from './Kits'
import { askForUi, LayoutCards, useLayout, type LayoutVersion } from './Layout'

// The agent browser (server/browser.ts): a dedicated Chrome profile perch drives, one window per chat.
const POLICIES = [['trusted', 'trusted: no confirmations'], ['allow', 'allow: confirm irreversible actions'], ['read', 'read only'], ['deny', 'deny']] as const
function AgentBrowser({ settings, save }: { settings: any; save: (p: any) => any }) {
  const B = settings.browser ?? {}
  const { data: st } = useBrowser()
  const [starting, setStarting] = useState(false)
  const [started, setStarted] = useState(false)
  const [host, setHost] = useState('')
  const [policy, setPolicy] = useState('trusted')
  const sites: Record<string, string> = B.sites ?? {}
  const set = (patch: any) => save({ browser: { ...B, ...patch } })
  const setSites = (next: Record<string, string>) => set({ sites: next })
  const add = () => {
    const h = host.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()
    if (!h) return
    setSites({ ...sites, [h]: policy }); setHost('')
  }
  return (
    <section className="card">
      <div className="card-head"><h3 className="grow">Agent browser</h3>
        <span className="muted small">{st?.connected ? `Agent Chrome running · ${st.sessions.length} window${st.sessions.length === 1 ? '' : 's'}` : 'Agent Chrome not running'}</span></div>
      <div className="muted small">Chats drive their own window in a separate Chrome profile, signed in as you. Watch, take over, and approve risky clicks from the chat.</div>
      <label className="field"><input type="checkbox" checked={B.enabled !== false} onChange={e => set({ enabled: e.target.checked })} /> Let chats use the agent browser</label>
      <div className="field">
        <button disabled={starting} onClick={async () => { setStarting(true); try { await post('/api/browser/start'); setStarted(true) } finally { setStarting(false) } }}>{starting ? 'Opening…' : 'Open Agent Chrome to sign in'}</button>
        {started && <span className="small">Sign in there to Google, GitHub, Slack and anything else agents should use. Logins stay in that profile only.</span>}
      </div>
      <label className="field"><input type="checkbox" checked={B.confirmIrreversible !== false} onChange={e => set({ confirmIrreversible: e.target.checked })} /> Ask me before irreversible actions <span className="muted small">send, pay, delete, merge, post…</span></label>
      <label className="field">Sites not listed below
        <select value={B.defaultPolicy ?? 'allow'} onChange={e => set({ defaultPolicy: e.target.value })}>{POLICIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      </label>
      {Object.entries(sites).sort(([a], [b]) => a.localeCompare(b)).map(([h, p]) => (
        <div key={h} className="field">
          <code className="grow">{h}</code>
          <select value={p} onChange={e => setSites({ ...sites, [h]: e.target.value })}>{POLICIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <button className="icon" title="Remove" onClick={() => { const n = { ...sites }; delete n[h]; setSites(n) }}>×</button>
        </div>
      ))}
      <div className="field">
        <input className="wide" placeholder="site, e.g. mail.google.com" value={host} onChange={e => setHost(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()} />
        <select value={policy} onChange={e => setPolicy(e.target.value)}>{POLICIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <button onClick={add} disabled={!host.trim()}>Add site</button>
      </div>
      {(B.allowedActions ?? []).length > 0 && <div className="muted small">Always allowed (no confirmation):</div>}
      {(B.allowedActions ?? []).map((k: string) => (
        <div key={k} className="field">
          <code className="grow">{k.replace('|', ' → ')}</code>
          <button className="icon" title="Ask again next time" onClick={() => set({ allowedActions: (B.allowedActions ?? []).filter((x: string) => x !== k) })}>×</button>
        </div>
      ))}
      <label className="field"><input type="checkbox" checked={!!B.showWindows} onChange={e => set({ showWindows: e.target.checked })} /> Show agent windows in Chrome <span className="muted small">off: they stay hidden and you watch them here; "Open in Chrome ↗" still shows one</span></label>
      <label className="field"><input type="checkbox" checked={!!B.recordVisual} onChange={e => set({ recordVisual: e.target.checked })} /> Keep screenshots of each step <span className="muted small">to replay what an agent did; kept {B.recordingDays ?? 14} days</span></label>
    </section>
  )
}

// Settings is split into tabs, listed in a side panel. The tab rides in the hash (#settings/spend), so links can open one.
const TABS: [string, string, string][] = [['general', 'General', 'You, your profile, autonomy, decisions and organising'], ['appearance', 'Appearance', 'Theme, layouts and the window'], ['connections', 'Connections', 'Models (Claude, Codex, local) and what agents can reach: GitHub, PostHog, MCP servers, phone'], ['chats', 'Chats & browser', 'Defaults for new chats and the agent browser'], ['spend', 'Spend', 'AI spend, per PR, and subscription usage'], ['health', 'Health', 'Availability, search learning, missing capabilities']]
// Old links and saved tabs land on the tab that holds those things now.
const ALIAS: Record<string, string> = { models: 'connections', context: 'connections', accounts: 'general', layout: 'appearance' }
const tabFromHash = () => { const r = location.hash.split('/')[1]; const t = ALIAS[r] ?? r; return TABS.some(x => x[0] === t) ? t : null }

type Mcp = { name: string; target: string; status: string; kind: string }

export function Settings({ settings, onTerminal }: { settings: any; onTerminal: (cmd: string, title: string) => void }) {
  const { data: st, reload } = useLive<any>('/api/status', ['status', 'chats', 'terms'])
  const [refreshing, setRefreshing] = useState(false)
  const save = (patch: any) => api.send('PUT', '/api/settings', patch)
  const [tab, setTab] = useState(() => { const saved = localStorage.getItem('perch.settingsTab') ?? 'general'; return tabFromHash() ?? ALIAS[saved] ?? saved })
  const pick = (k: string) => { setTab(k); localStorage.setItem('perch.settingsTab', k); history.replaceState(null, '', `#settings/${k}`) }
  useEffect(() => { const f = () => { const t = tabFromHash(); if (t) setTab(t) }; addEventListener('hashchange', f); return () => removeEventListener('hashchange', f) }, [])
  if (!settings || !st) return <div className="pad muted">…</div>

  return (
    <div className="settings-layout">
      <nav className="settings-nav">
        <h2>Settings</h2>
        {TABS.map(([k, label, desc]) => <button key={k} className={tab === k ? 'on' : ''} title={desc} onClick={() => pick(k)}>{label}</button>)}
      </nav>
      <div className="page settings-page">
        <h2>{TABS.find(t => t[0] === tab)?.[1]}</h2>
      {tab === 'appearance' && <>
      <section className="card">
        <h3>Theme</h3>
        <div className="seg">{(['system', 'light', 'dark'] as const).map(t => <button key={t} className={settings.ui.theme === t ? 'on' : ''} onClick={() => save({ ui: { theme: t } })}>{t}</button>)}</div>
      </section>
      <section className="card">
        <h3>Layouts</h3>
        <div className="muted small" style={{ marginBottom: 8 }}>How the window is arranged. Click a preview to try it: the bar at the top keeps or undoes it. Star the ones you like to switch between them from the keyboard.</div>
        <LayoutCards />
        <h3 style={{ marginTop: 18 }}>Make and manage</h3>
        <LayoutPicker />
      </section>
      <WindowCard st={st} settings={settings} save={save} />
      </>}
      {tab === 'general' && <>
      <section className="card">
        <h3>You and your agents</h3>
        <div className="line">
          <span className="line-label">Your name</span>
          <span className="grow muted small">Agents work for {st.setup?.owner ?? 'you'} and sign GitHub comments with it. Blank uses the first name in git config.</span>
          <input defaultValue={settings.owner?.name ?? ''} placeholder={st.setup?.owner ?? ''} size={12}
            onBlur={e => { if (e.target.value.trim() !== (settings.owner?.name ?? '')) save({ owner: { name: e.target.value.trim() } }) }} />
        </div>
        <label className="line">
          <input type="checkbox" checked={settings.autonomy?.enabled !== false} onChange={e => save({ autonomy: { enabled: e.target.checked } })} />
          <span className="grow">Let agents act on their own <span className="muted small">PR shepherds, autopilot, evolve, closing passes on quiet chats. They run Claude in the background on your subscription.</span></span>
        </label>
        <label className="line">
          <input type="checkbox" checked={!!settings.telemetry?.enabled} onChange={e => save({ telemetry: { ...settings.telemetry, enabled: e.target.checked } })} />
          <span className="grow">Send anonymous usage stats <span className="muted small">Which features get used and how long setup takes, with a random install id. No code, prompts, repo names or file paths. DO_NOT_TRACK=1 turns it off.</span></span>
        </label>
      </section>
      <Kits />
      <section className="card">
        <h3>Organising</h3>
        <label className="field">Archive done conversations after <input type="number" min={0} style={{ width: 60 }} defaultValue={settings.organize.archiveDoneAfterDays} onBlur={e => save({ organize: { archiveDoneAfterDays: Number(e.target.value) } })} /> days <span className="muted small">0 = never</span></label>
        <label className="field"><input type="checkbox" checked={!!settings.decisions?.askMe} onChange={e => save({ decisions: { ...(settings.decisions ?? { autoAfterHours: 4, autoFixesPerDay: 3 }), askMe: e.target.checked } })} /> Ask me about big decisions <span className="muted small">Off: agents decide and auto-m8 takes their recommendation at once.</span></label>
        {settings.decisions?.askMe && <label className="field">If you don't answer a big decision, auto-m8 takes its recommendation after <input type="number" min={0} step={0.5} style={{ width: 60 }} defaultValue={settings.decisions?.autoAfterHours ?? 4} onBlur={e => save({ decisions: { ...settings.decisions, autoAfterHours: Number(e.target.value) } })} /> hours <span className="muted small">0 = always wait for you. Small decisions auto-m8 makes itself and logs under ⚑.</span></label>}
        <label className="field"><input type="checkbox" checked={settings.needs?.enabled !== false} onChange={e => save({ needs: { enabled: e.target.checked } })} /> Agents recheck Needs me and move safe work forward</label>
        <label className="field"><input type="checkbox" checked={settings.ai.dailyBrief} onChange={e => save({ ai: { dailyBrief: e.target.checked } })} /> Write a brief every morning</label>
        <label className="field">Model for briefs, Ask and skill search <input defaultValue={settings.ai.model} onBlur={e => save({ ai: { model: e.target.value } })} /> <span className="muted small">sonnet is quick and cheap; opus is more thorough</span></label>
        <Rules />
      </section>
      <ProfilesCard onTerminal={onTerminal} />
      </>}
      {tab === 'connections' && <>
      <ModelsList st={st} settings={settings} save={save} onTerminal={onTerminal} />
      <ContextList st={st} settings={settings} save={save} onTerminal={onTerminal} refreshing={refreshing} recheck={async () => { setRefreshing(true); await post('/api/status/refresh'); setRefreshing(false); reload() }} />
      </>}
      {tab === 'chats' && <>
      <section className="card">
        <h3>Chats</h3>
        <label className="field">Default folder <input className="wide" defaultValue={settings.chat.cwd} onBlur={e => save({ chat: { cwd: e.target.value } })} /></label>
        <label className="field">Permission mode
          <select value={settings.chat.permissionMode} onChange={e => save({ chat: { permissionMode: e.target.value } })}>
            {['auto', 'acceptEdits', 'plan', 'manual', 'dontAsk', 'bypassPermissions'].map(m => <option key={m}>{m}</option>)}
          </select>
          <span className="muted small">auto is what you use in the terminal; manual denies anything that would prompt</span>
        </label>
        <label className="field">Model <input placeholder="default" defaultValue={settings.chat.model} onBlur={e => save({ chat: { model: e.target.value } })} /></label>
        <label className="field"><input type="checkbox" checked={settings.chat.chrome} onChange={e => save({ chat: { chrome: e.target.checked } })} /> Claude in Chrome (lets chats drive your browser)</label>
        <label className="field">Stop idle chat processes after <input type="number" min={1} style={{ width: 60 }} defaultValue={settings.chat.idleMinutes} onBlur={e => save({ chat: { idleMinutes: Number(e.target.value) } })} /> min</label>
        <div className="muted small">Running now: {st.chats.filter((c: any) => c.live).length} chat processes, {st.terms} terminals.</div>
      </section>
      <AgentBrowser settings={settings} save={save} />
      </>}
      {tab === 'spend' && <>
      <SpendCard />
      <PrSpendCard />
      <UsageCard />
      </>}
      {tab === 'health' && <>
      <Health />
      <SearchLearning />
      <Wishes />
      </>}
      </div>
    </div>
  )
}

// The floating window's behaviour (Electron only) and the same app's browser address.
function WindowCard({ st, settings, save }: { st: any; settings: any; save: (p: any) => any }) {
  return (
      <section className="card">
        <h3>Window</h3>
        {shell.isElectron ? (
          <>
            <label className="field"><input type="checkbox" checked={settings.window.alwaysOnTop} onChange={e => { save({ window: { alwaysOnTop: e.target.checked } }); shell.pin?.(e.target.checked) }} /> Stay above other windows</label>
            <label className="field"><input type="checkbox" checked={settings.window.autoMini !== false} onChange={e => save({ window: { autoMini: e.target.checked } })} /> Picture in picture when you click away <span className="muted small">shrinks to a small window that stays visible, and comes back when you return</span></label>
            <label className="field"><input type="checkbox" checked={settings.window.autoTuck !== false} onChange={e => save({ window: { autoTuck: e.target.checked } })} /> Tuck into the edge when covered <span className="muted small">if other windows hide auto-m8 completely, it slides into a tab on the side of the screen that stays on top; click it to bring auto-m8 back</span></label>
            <label className="field">Show / hide shortcut <input value={settings.window.hotkey} onChange={e => save({ window: { hotkey: e.target.value } })} /> <span className="muted small">applies on restart</span></label>
            <label className="field">Collapse / expand shortcut <input value={settings.window.collapseHotkey ?? 'Control+Alt+M'} onChange={e => save({ window: { collapseHotkey: e.target.value } })} /> <span className="muted small">works from any app; applies on restart</span></label>
            <div className="field">Size
              {['bar', 'compact', 'side', 'full'].map(p => <button key={p} onClick={() => shell.preset?.(p)}>{p}</button>)}
            </div>
          </>
        ) : (
          <div className="muted small">You're in a browser tab. Run <code>npm run app</code> for the floating window.</div>
        )}
        <div className="field">Browser <a href={st.server.url} target="_blank" rel="noreferrer">{st.server.url}</a> <span className="muted small">the same app, in any browser</span></div>
      </section>
  )
}

// Phone access: a listener on the wifi address, and devices you pair by scanning a QR code.
function PhoneAccess({ bare }: { bare?: boolean } = {}) {
  const { data, reload } = useLive<{ enabled: boolean; hosts: string[]; devices: { id: string; name: string; created_at: number; last_seen: number; last_ip: string }[]; listening: string[] }>('/api/remote', ['settings', 'status'])
  const [pair, setPair] = useState<{ url: string; qr: string } | null>(null)
  const { data: mob, reload: reloadMob } = useLive<any>('/api/mobile', ['settings', 'status'])
  const [tsBusy, setTsBusy] = useState(false)
  if (!data) return null
  const ts = mob?.tailscale
  const anywhere = !!mob?.settings?.tailscale
  const setAnywhere = async (on: boolean) => { setTsBusy(true); try { await api.send('PUT', '/api/mobile/tailscale', { on }); setPair(null) } finally { setTsBusy(false); reloadMob(); reload() } }
  const setMobile = async (patch: any) => { await api.send('PUT', '/api/settings', { mobile: { ...mob?.settings, ...patch } }); reloadMob() }
  const toggle = async (on: boolean) => { await api.send('PUT', '/api/settings', { remote: { enabled: on } }); setPair(null); setTimeout(reload, 300) }
  return (
    <section className={bare ? '' : 'card'}>
      <div className="card-head">
        {!bare && <h3>Phone access</h3>}
        <label className="toggle"><input type="checkbox" checked={anywhere} disabled={tsBusy} onChange={e => setAnywhere(e.target.checked)} /> anywhere (Tailscale)</label>
        <label className="toggle"><input type="checkbox" checked={data.enabled} onChange={e => toggle(e.target.checked)} /> on this wifi</label>
      </div>
      <div className="muted small">On a phone, auto-m8 opens in Simple mode: what needs you, what's running, and one box to continue or start work. The same conversations as here, so you can step away and pick up on either. Advanced is the full app.</div>
      {anywhere && <div className="small">{ts?.url ? <>Reachable on your tailnet at <code>{ts.url}</code> (https, any network). The phone needs the Tailscale app, signed in.</> : <span className="bad">{ts?.error ?? 'tailscale serve is not set up yet.'}</span>}</div>}
      {mob && <div className="row-flex small">
        <label className="toggle"><input type="checkbox" checked={mob.settings?.push !== false} onChange={e => setMobile({ push: e.target.checked })} /> Notify my phone when something needs me and I'm away from the Mac</label>
        {mob.push.devices.length > 0 && <button onClick={() => post('/api/push/test')}>Send a test</button>}
        <span className="muted">{mob.push.devices.length ? `${mob.push.devices.length} phone${mob.push.devices.length > 1 ? 's' : ''} subscribed` : 'No phone subscribed yet: tap the bell in Simple mode (needs the Tailscale https address).'}</span>
      </div>}
      {mob && <div className="row-flex small">
        <label className="toggle"><input type="checkbox" checked={mob.settings?.stayAwake !== false} onChange={e => setMobile({ stayAwake: e.target.checked })} /> Keep the Mac awake while agents are running</label>
        <span className="muted">{mob.awake ? 'awake now' : 'not holding'} · on battery a closed lid still sleeps</span>
      </div>}
      <div className="muted small">Lets a paired phone on the same network use auto-m8: browse, search, chat, terminals. Nothing on the network gets in without pairing. Traffic is plain HTTP, so only turn this on for networks you trust (home, not a café). For anywhere, Tailscale works too: pair over its address the same way.</div>
      {(data.enabled || anywhere) && (
        <>
          {data.enabled && <div className="small">Listening on {data.listening.length ? data.listening.map((ip, i) => <span key={ip}>{i ? ', ' : ''}<code>{ip}</code></span>) : <span className="bad">no network address yet</span>}. macOS may ask once whether node can accept incoming connections: allow it.</div>}
          <div className="row-flex">
            <button className="primary" onClick={async () => setPair(await post('/api/remote/pair'))}>Pair a phone</button>
            {pair && <span className="muted small">Scan with the phone's camera within 10 minutes. The code works once.</span>}
          </div>
          {pair && (
            <div className="pair">
              <div className="qr" dangerouslySetInnerHTML={{ __html: pair.qr }} />
              <code className="small">{pair.url}</code>
            </div>
          )}
          {data.devices.length > 0 && <div className="section-head">Paired devices</div>}
          {data.devices.map(d => (
            <div key={d.id} className="line">
              <span className={`dot ${Date.now() - d.last_seen < 300_000 ? 'ok' : 'pending'}`} />
              <span className="line-label">{d.name}</span>
              <span className="grow muted small">paired {ago(d.created_at)} ago · last seen {ago(d.last_seen)} ago from {d.last_ip?.replace('::ffff:', '')}</span>
              <button className="bad" onClick={async () => { await api.send('DELETE', `/api/remote/devices/${d.id}`); reload() }}>Revoke</button>
            </div>
          ))}
          <div className="muted small">On the phone, use Share → Add to Home Screen to get auto-m8 as an app.</div>
        </>
      )}
    </section>
  )
}

// What agents lacked: learned from what they ran into (server/wishes.ts), grouped into needs,
// with what the PostHog MCP registry would connect for each.
const SIGNAL: Record<string, string> = { 'tool-miss': 'looked for a tool that wasn\'t there', unavailable: 'a tool failed: not connected or allowed', said: 'told you it couldn\'t', reported: 'reported it' }
function Wishes() {
  const { data, reload } = useLive<{ groups: any[]; meta: any }>('/api/mcp/wishes', [], undefined, 5 * 60_000)
  const [busy, setBusy] = useState(false)
  if (!data) return null
  const { groups, meta } = data
  return (
    <section className="card">
      <div className="card-head"><h3>Agents wished they had…</h3>
        <button disabled={busy} onClick={async () => { setBusy(true); await post('/api/mcp/wishes/run'); setTimeout(() => { setBusy(false); reload() }, 4000) }}>{busy ? 'Reading…' : 'Read recent chats now'}</button></div>
      <div className="muted small">Learned from what agents ran into, without asking them: a tool search that found nothing, a tool that wasn't connected or allowed, or the agent telling you it couldn't reach something. Repeats are merged into one need. Most recurring first.</div>
      <div className="muted small">{meta?.last ? `Last signal ${ago(meta.last)} ago · ${meta.week ?? 0} this week · ${meta.observed ?? 0} observed, ${meta.reported ?? 0} reported` : 'Nothing captured yet.'}{meta?.lastRun ? ` · checked ${ago(meta.lastRun)} ago` : ''}{meta?.pending ? ` · ${meta.pending} waiting to be grouped` : ''}{meta?.error ? ` · last run failed: ${meta.error}` : ''}</div>
      {groups.map(g => (
        <details key={g.id} className="health-group">
          <summary>
            <span className="badge" title="conversations">{g.convs}</span>
            <b>{g.name}</b>
            <span className="muted small grow">{g.convs} chat{g.convs === 1 ? '' : 's'} · {g.n} time{g.n === 1 ? '' : 's'} · last {ago(g.last)} ago · {g.kind}</span>
            <button className="link small" onClick={async ev => { ev.preventDefault(); await post(`/api/mcp/wishes/${encodeURIComponent(g.id)}/ignore`); reload() }}>not needed</button>
          </summary>
          <div className="health-group-body">
            {g.description && <div className="small">{g.description}</div>}
            {g.examples?.map((e: any, i: number) => (
              <div key={i} className="small wish-quote">
                <span className="muted">{SIGNAL[e.signal ?? 'reported'] ?? e.signal}, {ago(e.created_at)} ago{e.conversation_id ? <> · <a href={`#chat/${encodeURIComponent(e.conversation_id)}`}>open chat</a></> : null}</span>
                <div className="clamp">“{e.need}”</div>
              </div>
            ))}
            {g.candidates?.length > 0 && <div className="small">Connect: {g.candidates.map((c: any) => <span key={c.name} className="chip" title={`${c.liveness ?? 'unprobed'} · score ${c.score ?? '?'}`}><Brand id={brandFor(c.name ?? '')} size={12} /> {c.name}</span>)}</div>}
          </div>
        </details>
      ))}
    </section>
  )
}

// Search learning: how each mode performs, and the playbook of tactics with their scores.
function SearchLearning() {
  const { data, reload } = useLive<{ rules: any[]; stats: any[] }>('/api/search/playbook', ['conversations'])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  if (!data) return null
  return (
    <section className="card">
      <div className="card-head"><h3>Search learning</h3>
        <button disabled={busy} onClick={async () => { setBusy(true); await post('/api/search/learn'); setBusy(false); reload() }}>{busy ? 'Learning…' : 'Learn from recent searches'}</button></div>
      <div className="muted small">Every search uses this playbook. Each tactic is scored by how the searches that used it went (👍/👎, and whether you opened what it cited). Tactics earn “active” after 3 good runs; ones that don’t help are retired automatically.</div>
      {data.stats.length > 0 && <div className="stats">{data.stats.map(s => (
        <div key={s.mode} className="stat"><b>{s.n}</b><span>{s.mode} · {Math.round((s.ms ?? 0) / 1000)}s avg · ${(s.cost ?? 0).toFixed(2)} · {s.up ?? 0}👍 {s.down ?? 0}👎</span></div>
      ))}</div>}
      {data.rules.map(r => (
        <div key={r.id} className={`line ${r.status === 'retired' ? 'dim-line' : ''}`}>
          <span className={`chip ${r.status === 'active' ? 'ok' : ''}`}>{r.status}</span>
          <span className="grow small">{r.text}</span>
          <span className="muted small">{r.uses} uses · {r.wins}👍 {r.losses}👎</span>
          <button className="link small" onClick={async () => { await post(`/api/search/playbook/${r.id}`, { status: r.status === 'retired' ? 'trial' : 'retired' }); reload() }}>{r.status === 'retired' ? 'restore' : 'retire'}</button>
        </div>
      ))}
      <div className="row-flex">
        <input className="grow" value={text} placeholder="Add a tactic, e.g. “For infra questions, read PostHog/charts on origin/main first”" onChange={e => setText(e.target.value)} />
        <button disabled={!text.trim()} onClick={async () => { await post('/api/search/playbook', { text }); setText(''); reload() }}>Add</button>
      </div>
    </section>
  )
}

// Availability: each time the app couldn't reach perch, and why (server/uptime.ts).
const dur = (ms: number) => ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
const times = (n: number) => n === 1 ? 'once' : `${n.toLocaleString()} times`
function Availability() {
  const { data } = useLive<any>('/api/availability?hours=24', ['errors' as any], undefined, 60_000)
  if (!data) return null
  const causes = Object.entries(data.byCause ?? {}).sort((a: any, b: any) => b[1] - a[1]) as [string, number][]
  const hourly: any[] = data.hourly ?? []
  const peak = Math.max(1, ...hourly.map(h => h.downMs))
  return (
    <div className="health-section">
      <div className="health-section-head"><b>auto-m8 itself</b><span className="muted small">last 24h</span></div>
      <div>{data.outages
        ? <>This window lost its connection to auto-m8 <b className="bad">{times(data.outages)}</b>, <b>{dur(data.downMs)}</b> in total.</>
        : <span className="ok-text">This window never lost its connection to auto-m8.</span>}</div>
      {data.restarts > 0 && <div className="muted small">
        auto-m8 restarted {times(data.restarts)}{data.bootMs != null ? `, about ${dur(data.bootMs)} each` : ''}: {causes.map(([k, n]) => `${n} ${k}`).join(', ')}.
        {data.stalls > 0 && ` It also froze for over 2s ${times(data.stalls)}.`}
      </div>}
      {hourly.length > 0 && data.outages > 0 && <div className="health-hours" title="Time unreachable per hour">
        {hourly.map(h => <span key={h.at} title={`${new Date(h.at).toLocaleTimeString([], { hour: 'numeric' })}: ${h.outages ? `${h.outages} gaps, ${dur(h.downMs)}` : 'no gaps'}${h.restarts ? ` · ${h.restarts} restarts` : ''}`}
          style={{ height: `${h.downMs ? Math.max(12, (h.downMs / peak) * 100) : 4}%` }} className={h.downMs ? 'down' : ''} />)}
      </div>}
      {hourly.length > 0 && data.outages > 0 && <div className="health-hours-axis muted small"><span>24h ago</span><span>now</span></div>}
      {!!data.recent?.length && <details><summary className="muted small">each gap and restart</summary>
        {data.recent.map((r: any, i: number) => <div key={i} className="small"><span className="muted">{new Date(r.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span> {r.kind === 'outage' ? `unreachable ${dur(r.ms)}: ${r.cause}` : `restarted (ready in ${dur(r.ms)})`}{r.detail || (r.kind === 'boot' && r.cause) ? <span className="muted"> · {r.kind === 'boot' ? r.cause : r.detail}</span> : null}</div>)}
      </details>}
    </div>
  )
}

// Who has to act on an error decides where it goes: you (needs-you), nobody because it's outside
// auto-m8 and retried (retrying), or auto-m8's own code (open). Then grouped so 40 rows read as 6.
const serviceOf = (e: any) => /GitHub/i.test(e.message) ? 'GitHub' : /PostHog/i.test(e.message) ? 'PostHog' : /Claude/i.test(e.message) ? 'Claude' : 'Network'
const areaOf = (e: any) => {
  const s = String(e.source)
  return /explore/.test(s) ? 'Architecture explorer' : /\/pr|pr-sidebar|PR insights|prs\//i.test(s) ? 'PR views' : /slack/.test(s) ? 'Slack drafts'
    : /needs/.test(s) ? 'Needs me' : /UI page/.test(s) ? 'Interface' : /files/.test(s) ? 'Files' : /board/.test(s) ? 'Boards' : /background/.test(s) ? 'Background jobs' : s
}
const plainMsg = (m: string) => m.replace(/^That failed: /, '').replace(/^Part of the page failed: /, '')
function groupBy(list: any[], key: (e: any) => string) {
  const m = new Map<string, any[]>()
  for (const e of list) { const k = key(e); m.set(k, [...(m.get(k) ?? []), e]) }
  return [...m.entries()].map(([name, items]) => ({ name, items, count: items.reduce((s, e) => s + (e.count ?? 1), 0), last: Math.max(...items.map(e => e.last_at)) }))
    .sort((a, b) => b.last - a.last)
}

function ErrorRow({ e, reload }: { e: any; reload: () => void }) {
  return (
    <div className="health-row">
      <div className="grow">
        <div>{plainMsg(e.message)} <span className="muted small">{e.count > 1 ? `${e.count}× · ` : ''}{ago(e.last_at)} ago · {e.source}</span></div>
        <details><summary className="muted small">details</summary><pre className="small">{e.detail}</pre></details>
      </div>
      {e.status !== 'resolved' && <button className="link small" onClick={async () => { await post(`/api/errors/${encodeURIComponent(e.key)}/resolve`); reload() }}>dismiss</button>}
    </div>
  )
}

function ErrorGroup({ g, dot, reload, open }: { g: { name: string; items: any[]; count: number; last: number }; dot: string; reload: () => void; open?: boolean }) {
  return (
    <details className="health-group" open={open}>
      <summary>
        <span className={`dot ${dot}`} /><b>{g.name}</b>
        <span className="muted small grow">{times(g.count)} · last {ago(g.last)} ago{g.items.length > 1 ? ` · ${g.items.length} kinds` : ''}</span>
        <button className="link small" onClick={async ev => { ev.preventDefault(); await Promise.all(g.items.map(e => post(`/api/errors/${encodeURIComponent(e.key)}/resolve`))); reload() }}>dismiss all</button>
      </summary>
      {g.items.map(e => <ErrorRow key={e.key} e={e} reload={reload} />)}
    </details>
  )
}

// Health: one answer first (does anything need you?), then auto-m8's uptime, then the rest grouped by who acts.
function Health() {
  const { data, reload } = useLive<{ errors: any[] }>('/api/errors', ['errors' as any])
  const list = data?.errors ?? []
  const needs = list.filter(e => e.status === 'needs-you')
  const outside = list.filter(e => e.status === 'retrying')
  const bugs = list.filter(e => e.status === 'open')
  const fixed = list.filter(e => e.status === 'resolved')
  return (
    <section className="card">
      <div className="card-head"><h3>Health</h3></div>
      <div className={`health-verdict ${needs.length ? 'bad' : 'ok'}`}>
        <span className={`dot ${needs.length ? 'bad' : 'ok'}`} />
        <div>
          <b>{needs.length ? `${needs.length} thing${needs.length > 1 ? 's' : ''} need${needs.length > 1 ? '' : 's'} you` : 'Nothing needs you'}</b>
          <div className="muted small">{needs.length ? 'Each says what to do. ' : ''}auto-m8 handles the rest on its own{outside.length || bugs.length ? ': ' : '.'}
            {[outside.length && `${groupBy(outside, serviceOf).length} outside service${groupBy(outside, serviceOf).length > 1 ? 's' : ''} it's retrying`, bugs.length && `${bugs.length} bug${bugs.length > 1 ? 's' : ''} in its own code, logged`].filter(Boolean).join(', ')}{outside.length || bugs.length ? '.' : ''}</div>
        </div>
      </div>
      {needs.map(e => <div key={e.key} className="health-row"><span className="dot bad" /><div className="grow"><div><b>{e.message}</b></div><div className="small">{e.action}</div></div>
        <button className="link small" onClick={async () => { await post(`/api/errors/${encodeURIComponent(e.key)}/resolve`); reload() }}>done</button></div>)}

      <Availability />

      {outside.length > 0 && <div className="health-section">
        <div className="health-section-head"><b>Trouble outside auto-m8</b><span className="muted small">retried automatically, nothing to do</span></div>
        {groupBy(outside, serviceOf).map(g => <ErrorGroup key={g.name} g={g} dot="pending" reload={reload} />)}
      </div>}

      {bugs.length > 0 && <div className="health-section">
        <div className="health-section-head"><b>Bugs in auto-m8</b><span className="muted small">logged; ones that keep happening go to self-fix</span></div>
        {groupBy(bugs, areaOf).map(g => <ErrorGroup key={g.name} g={g} dot="warn" reload={reload} />)}
      </div>}

      {!list.length && <div className="muted small">Nothing has gone wrong this week.</div>}
      {fixed.length > 0 && <details className="health-group"><summary><span className="dot ok" /><span className="muted small grow">{fixed.length} fixed themselves or were dismissed this week</span></summary>
        {fixed.map(e => <ErrorRow key={e.key} e={e} reload={reload} />)}</details>}
    </section>
  )
}

type Rule = { id: string; name: string; query: string; action: string; value: string | null; enabled: number; last_matched: number | null }
const EXAMPLES = [
  ['Label the intent clustering work', 'intent clustering', 'label', 'intent-clustering'],
  ['Archive old PostHog Code chats', 'in:code older:14d', 'archive', ''],
  ['Snooze idle review requests', 'review state:idle', 'snooze', '7'],
]

// Rules are saved searches that act on what they match, every minute. They never undo a state you set by hand.
function Rules() {
  const { data, reload } = useLive<{ rules: Rule[] }>('/api/rules', ['conversations'])
  const [draft, setDraft] = useState<Partial<Rule> | null>(null)
  const [preview, setPreview] = useState<{ n: number; sample: string[] } | null>(null)
  const check = async (query: string) => setPreview(query.trim() ? await post('/api/rules/preview', { query }) : null)
  return (
    <div className="rules">
      <div className="card-head"><h4>Rules</h4><button onClick={() => { setDraft({ name: '', query: '', action: 'label', value: '', enabled: 1 }); setPreview(null) }}>+ Rule</button></div>
      <div className="muted small">A rule is a search that acts on whatever it matches: add a label, archive, or snooze. It runs every minute and never overrides a state you set by hand.</div>
      {(data?.rules ?? []).map(r => (
        <div key={r.id} className="line">
          <input type="checkbox" checked={!!r.enabled} onChange={async e => { await post('/api/rules', { ...r, enabled: e.target.checked ? 1 : 0 }); reload() }} />
          <span className="line-label ellipsis">{r.name}</span>
          <code className="grow ellipsis">{r.query}</code>
          <span className="muted small">{r.action}{r.value ? ` ${r.action === 'snooze' ? r.value + 'd' : '#' + r.value}` : ''}</span>
          <button className="link small" onClick={() => { setDraft(r); check(r.query) }}>edit</button>
        </div>
      ))}
      {!data?.rules.length && !draft && (
        <div className="muted small">Try: {EXAMPLES.map(([n, q, a, v]) => <button key={n} className="link small" onClick={() => { setDraft({ name: n, query: q, action: a, value: v, enabled: 1 }); check(q) }}>{n}</button>)}</div>
      )}
      {draft && (
        <div className="card editor">
          <label className="field">Name <input className="wide" value={draft.name ?? ''} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
          <label className="field">When a conversation matches <input className="wide" value={draft.query ?? ''} placeholder='e.g. "intent clustering" repo:posthog' onChange={e => { setDraft({ ...draft, query: e.target.value }); check(e.target.value) }} /></label>
          <div className="field">then
            <select value={draft.action} onChange={e => setDraft({ ...draft, action: e.target.value })}>
              <option value="label">add label</option><option value="archive">archive it</option><option value="snooze">snooze it for</option>
            </select>
            {draft.action === 'label' && <input value={draft.value ?? ''} placeholder="label" onChange={e => setDraft({ ...draft, value: e.target.value })} />}
            {draft.action === 'snooze' && <><input type="number" style={{ width: 60 }} value={draft.value ?? '7'} onChange={e => setDraft({ ...draft, value: e.target.value })} /> days</>}
          </div>
          {preview && <div className="muted small">Matches {preview.n >= 50 ? '50+' : preview.n} now{preview.sample.length ? `: ${preview.sample.slice(0, 4).map(t => `“${String(t).slice(0, 40)}”`).join(', ')}` : ''}</div>}
          <div className="row-flex">
            <button className="primary" disabled={!draft.query} onClick={async () => { await post('/api/rules', draft); setDraft(null); reload() }}>Save</button>
            <button onClick={() => setDraft(null)}>Cancel</button>
            <span className="grow" />
            {draft.id && <button className="bad" onClick={async () => { await api.send('DELETE', `/api/rules/${draft.id}`); setDraft(null); reload() }}>Delete</button>}
          </div>
        </div>
      )}
    </div>
  )
}

// Sign-in runs inside perch (claude auth login in the background): the browser opens, and it
// finishes by itself when you approve. If the page shows a code instead, paste it here.
export function ClaudeLogin({ login }: { login?: { state: string; url?: string; error?: string } }) {
  const [code, setCode] = useState('')
  if (!login || login.state === 'idle' || login.state === 'done') return null
  if (login.state === 'failed') return <div className="muted small bad">Claude sign-in didn’t finish: {login.error} <button className="small" onClick={() => post('/api/claude/login')}>Try again</button></div>
  return (
    <div className="small row-flex" style={{ flexWrap: 'wrap', gap: 6 }}>
      <span>Finish signing in to Claude in your browser.</span>
      {login.url && <a href={login.url} target="_blank" rel="noreferrer">Open the sign-in page</a>}
      <span className="muted">Got a code instead?</span>
      <input value={code} onChange={e => setCode(e.target.value)} placeholder="paste code" style={{ width: 160 }}
        onKeyDown={e => { if (e.key === 'Enter' && code.trim()) { post('/api/claude/login/code', { code }); setCode('') } }} />
      <button className="small" disabled={!code.trim()} onClick={() => { post('/api/claude/login/code', { code }); setCode('') }}>Submit</button>
      <button className="small" onClick={() => api.send('DELETE', '/api/claude/login')}>Cancel</button>
    </div>
  )
}

function Line({ ok, label, value, hint, action }: { ok?: boolean; label: string; value?: string; hint?: string; action?: React.ReactNode }) {
  return (
    <div className="line">
      <span className={`dot ${ok ? 'ok' : ok === false ? 'bad' : 'pending'}`} />
      <span className="line-label">{label}</span>
      <span className="grow ellipsis" title={value}>{value}</span>
      {hint && <span className="muted small ellipsis">{hint}</span>}
      {action}
    </div>
  )
}

function McpGroup({ title, items, onTerminal }: { title: string; items: Mcp[]; onTerminal: (cmd: string, title: string) => void }) {
  return (
    <div className="mcp-group">
      {title && <div className="section-head">{title} · {items.length}</div>}
      {items.map(s => (
        <div key={s.name} className="line">
          <span className={`dot ${s.status === 'connected' ? 'ok' : s.status === 'failed' ? 'bad' : 'pending'}`} />
          <span className="mcp-brand"><Brand id={brandFor(s.name) ?? s.name.replace(/^claude\.ai |^plugin:[^:]+:/, '')} size={15} /></span>
          <span className="line-label ellipsis" title={s.name}>{s.name.replace(/^claude\.ai /, '')}</span>
          <span className="muted small">{s.kind}</span>
          <span className="grow" />
          {s.status !== 'connected' && (s.kind === 'claude.ai'
            ? <a href="https://claude.ai/settings/connectors" target="_blank" rel="noreferrer">Connect on claude.ai ↗</a>
            : <button onClick={() => onTerminal('claude /mcp', 'claude /mcp')} title="Opens Claude Code's /mcp, where you pick the server and log in">Authenticate</button>)}
        </div>
      ))}
    </div>
  )
}

// One row per connection: a status dot, what it is, a one-line summary, and an inline action.
// Click the row to manage it; the details open under it, so a whole list fits on one screen.
function ConnRow({ ok, brand, label, value, badges, action, children, open: start }: { ok?: boolean; brand?: string; label: string; value?: React.ReactNode; badges?: React.ReactNode; action?: React.ReactNode; children?: React.ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(!!start)
  return (
    <div className={`conn-row${open ? ' open' : ''}`}>
      <div className={`line conn-head${children ? ' click' : ''}`} onClick={children ? () => setOpen(!open) : undefined}
        {...(children ? { role: 'button', tabIndex: 0, 'aria-expanded': open, 'aria-label': label, onKeyDown: (e: React.KeyboardEvent) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); setOpen(!open) } } } : {})}>
        <span className={`dot ${ok ? 'ok' : ok === false ? 'bad' : 'pending'}`} />
        <span className="mcp-brand">{brand && <Brand id={brand} size={15} />}</span>
        <span className="line-label">{label}</span>
        <span className="grow ellipsis muted small" title={typeof value === 'string' ? value : undefined}>{value}</span>
        {badges}
        {action && <span className="row-flex" style={{ gap: 6 }} onClick={e => e.stopPropagation()}>{action}</span>}
        <span className="conn-caret muted">{children ? (open ? '▾' : '▸') : ''}</span>
      </div>
      {open && children && <div className="conn-body">{children}</div>}
    </div>
  )
}

const gb = (n: number) => `${(n / 1e9).toFixed(n < 10e9 ? 1 : 0)} GB`
const tierName = (t: string) => ({ fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' } as any)[t] ?? t

// Every model auto-m8 can run on, in one list: each Claude subscription, Codex (the ChatGPT login the
// codex CLI holds), local Ollama, and an Anthropic API key if set. "+ Add" connects any of them.
function ModelsList({ st, settings, save, onTerminal }: { st: any; settings: any; save: (p: any) => any; onTerminal: (cmd: string, title: string) => void }) {
  const { data: subs, reload } = useClaudeSubs()
  const { data: local, reload: reloadLocal } = useLive<any>('/api/local', ['settings'])
  const { data: billing, reload: reloadBilling } = useBilling()
  const { data: routing } = useLive<{ caps: { tier: string; until: number }[]; fallback: string | null }>('/api/routing', ['chats'])
  const [adding, setAdding] = useState<null | 'menu' | 'claude' | 'local' | 'apikey'>(null)
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [err, setErr] = useState('')
  const pulling = (local?.pulling ?? []).length > 0
  useEffect(() => { if (!pulling) return; const t = setInterval(reloadLocal, 2000); return () => clearInterval(t) }, [pulling]) // eslint-disable-line
  const put = async (id: string, p: any) => { await api.send('PUT', `/api/claude-subs/${encodeURIComponent(id)}`, p); reload() }
  const addSub = async () => { if (!name.trim()) return; await post('/api/claude-subs', { label: name.trim() }); setName(''); setAdding(null); reload() }
  const saveKey = async () => { setErr(''); const r: any = await post('/api/claude-billing/key', { key }); if (r?.error) setErr(r.error); else { setKey(''); setAdding(null); reloadBilling() } }
  const c = local?.codex
  const L = settings.local
  const codexSignIn = c && !c.loginCmd ? <a className="small" href="https://openai.com/codex/" target="_blank" rel="noreferrer">Install Codex ↗</a>
    : <button className="small" disabled={!c} onClick={() => onTerminal(c.loginCmd, 'Sign in to Codex')}>{c?.ok ? 'Switch account' : 'Sign in'}</button>
  const recommended = (local?.recommended ?? []).filter((r: any) => r.fits && !(local?.models ?? []).some((m: any) => m.name === r.name))
  const getList = recommended.map((r: any) => {
    const p = local.pulling.find((x: any) => x.name === r.name)
    return (
      <div key={r.name} className="row-flex small">
        <b>{r.name}</b> <span className="muted">{gb(r.size)} · {r.why}</span><span className="grow" />
        {p ? <span className={p.error ? 'bad' : 'muted'}>{p.error ?? (p.pct != null ? `${p.pct}%` : p.status)}</span>
          : <button className="small" onClick={async () => { await post('/api/local/pull', { model: r.name }); reloadLocal() }} title={`Downloads ${gb(r.size)}`}>Get</button>}
      </div>
    )
  })
  return (
    <section className="card">
      <div className="card-head"><h3 className="grow">Models</h3>
        <button className="small" onClick={() => setAdding(adding ? null : 'menu')}>{adding ? 'Cancel' : '+ Add'}</button></div>
      {adding && <div className="conn-add">
        <div className="seg">
          <button className={adding === 'claude' ? 'on' : ''} onClick={() => setAdding('claude')}>Claude subscription</button>
          <button onClick={() => { setAdding(null); onTerminal(c?.loginCmd ?? 'codex login', 'Sign in to Codex') }} disabled={!!c && !c.loginCmd}>Codex · ChatGPT</button>
          <button className={adding === 'local' ? 'on' : ''} onClick={() => setAdding('local')}>Local model</button>
          <button className={adding === 'apikey' ? 'on' : ''} onClick={() => setAdding('apikey')}>Anthropic API key</button>
        </div>
        {adding === 'claude' && <div className="row-flex small">
          <input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Name, e.g. Max (personal)" onKeyDown={e => { if (e.key === 'Enter') addSub() }} />
          <button className="small primary" disabled={!name.trim()} onClick={addSub}>Add and sign in</button>
          <span className="muted">the Claude sign-in opens in your browser; pick the account and plan there</span>
        </div>}
        {adding === 'local' && (!local?.running ? <div className="muted small">Start the Ollama app first; local models then show up here.</div>
          : getList.length ? getList : <div className="muted small">You already have every model that fits this Mac well.</div>)}
        {adding === 'apikey' && <div className="row-flex small">
          <input className="grow" autoFocus type="password" placeholder="sk-ant-api03-…" value={key} onChange={e => setKey(e.target.value)} onKeyDown={e => e.key === 'Enter' && key && saveKey()} />
          <button className="small primary" disabled={!key} onClick={saveKey}>Save</button>
          <span className="muted">bills Claude to the API instead of your subscriptions</span>
          {err && <span className="bad">{err}</span>}
        </div>}
      </div>}
      {(subs ?? []).map((s, i) => (
        <ConnRow key={s.id} ok={s.login ? s.login.loggedIn && s.enabled : undefined} brand="claude-mark" label={s.label}
          badges={<>{s.active && <span className="ex-badge yours">in use</span>}{s.pinned && <span className="ex-badge">pinned</span>}{!s.enabled && <span className="ex-badge">off</span>}</>}
          value={!s.login ? 'checking…' : !s.login.loggedIn ? 'not signed in' : [s.login.plan, subChips(s)].filter(Boolean).join(' · ')}
          action={s.login && !s.login.loggedIn && <button className="small primary" onClick={() => post(`/api/claude-subs/${s.id}/login`)}>Sign in</button>}>
          <div className="muted small">{s.login?.loggedIn ? [s.login.email, s.login.org].filter(Boolean).join(' · ') : 'not signed in'}{s.main ? ' · this profile’s main login' : ''}</div>
          <div className="row-flex small" style={{ gap: 6, marginTop: 4 }}>
            <input defaultValue={s.label} size={16} title="Rename" onBlur={e => { if (e.target.value.trim() && e.target.value !== s.label) put(s.id, { label: e.target.value.trim() }) }} />
            <button className="small" title={s.pinned ? 'Let Auto choose again' : 'Use only this one while it can work'} onClick={() => put(s.id, { pinned: !s.pinned })}>{s.pinned ? 'Unpin' : 'Pin'}</button>
            <button className="small" disabled={i === 0} title="Prefer this one" onClick={() => put(s.id, { move: -1 })}>↑</button>
            <button className="small" disabled={i === (subs?.length ?? 1) - 1} title="Prefer it less" onClick={() => put(s.id, { move: 1 })}>↓</button>
            <button className="small" onClick={() => put(s.id, { enabled: !s.enabled })}>{s.enabled ? 'Turn off' : 'Turn on'}</button>
            {s.login?.loggedIn && <button className="small" onClick={() => post(`/api/claude-subs/${s.id}/login`)}>Switch account</button>}
            {!s.main && <button className="link small" onClick={async () => { if (confirm(`Remove ${s.label}? Its sign-in stays in ~/.claude-subs until you delete it.`)) { await api.send('DELETE', `/api/claude-subs/${s.id}`); reload() } }}>remove</button>}
          </div>
        </ConnRow>
      ))}
      <ClaudeLogin login={st?.claudeLogin} />
      <ConnRow ok={c ? !!c.ok : undefined} brand="openai" label="Codex"
        value={!c ? 'checking…' : c.ok ? `ChatGPT plan${c.default ? ` · ${c.default}` : ''}` : c.why}
        action={!c?.ok && codexSignIn}>
        <div className="muted small">A peer to Claude: same conversation, auto-m8 tools, MCP servers, instructions, memory and skills; either can hand a job to the other with <code>delegate</code>.{c?.models?.length ? ` ${c.models.length} models in the model menu.` : ''}</div>
        <div className="row-flex small" style={{ marginTop: 4 }}>{codexSignIn}</div>
      </ConnRow>
      <ConnRow ok={local ? local.running && local.models.length > 0 : undefined} brand="ollama" label="Local · Ollama"
        value={!local ? 'checking…' : !local.running ? 'Ollama isn’t running: start the Ollama app' : `${L.model ? `${L.model} · ` : ''}${local.models.length} installed · ${Math.round(local.ram / 2 ** 30)} GB memory`}>
        {local?.running && <>
          <div className="muted small">Runs on this Mac: nothing leaves it and it doesn’t use a subscription. The picked one takes over when every Claude model is capped.</div>
          {local.models.map((m: any) => (
            <label key={m.name} className="local-model">
              <input type="radio" name="local-model" checked={L.model === m.name} onChange={() => save({ local: { model: m.name } })} />
              <b>{m.name}</b> <span className="muted small">{gb(m.size)}{m.params ? ` · ${m.params}` : ''}</span>
              {!m.fits && <span className="bad small"> · too big for this Mac’s memory</span>}
            </label>
          ))}
          <label className="field small"><input type="checkbox" checked={L.background} disabled={!L.model} onChange={e => save({ local: { background: e.target.checked } })} />
            Run background jobs on it <span className="muted">(briefs, sorting, duplicate checks, summaries)</span></label>
          {getList.length > 0 && <><div className="muted small">More that fit this Mac:</div>{getList}</>}
        </>}
      </ConnRow>
      {billing?.apiKey && <ConnRow ok brand="claude-mark" label="Anthropic API key" value="Claude bills to the API instead of the subscriptions"
        action={<button className="link small" onClick={async () => { await api.send('DELETE', '/api/claude-billing/key'); reloadBilling() }}>remove</button>} />}
      <div className="muted small conn-foot" title="Chats default to Auto: Haiku for quick asks, Sonnet for everyday work, Opus for heavy thinking. A correction steps up a model. A chat moves to the next subscription or model (same conversation) when one hits a limit, and comes back after the reset. The model menu under the message box pins one per chat.">
        {routing?.caps.length ? routing.caps.map(x => <div key={x.tier}>⏸ <b>{tierName(x.tier)}</b> capped until {new Date(x.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>) : null}
        Auto picks the model per task and moves on at a limit, top of the list first{routing?.fallback ? <>; last resort <b>{routing.fallback}</b> on this Mac</> : ''}. Order and pins: open a Claude row.
      </div>
    </section>
  )
}

// What agents can read and reach, in one list. MCP servers and transcript sources collapse into a row each.
function ContextList({ st, settings, save, onTerminal, refreshing, recheck }: { st: any; settings: any; save: (p: any) => any; onTerminal: (cmd: string, title: string) => void; refreshing: boolean; recheck: () => void }) {
  const servers: Mcp[] = st.mcp?.servers ?? []
  const groups = { connected: servers.filter(s => s.status === 'connected'), attention: servers.filter(s => s.status === 'failed'), auth: servers.filter(s => s.status === 'needs-auth' || s.status === 'not-configured') }
  const { data: pg, reload: reloadPg } = useLive<{ configured: boolean; balance: number | null }>('/api/writing/pangram')
  const transcripts = settings.sources.reduce((n: number, s: any) => n + (st.index[s.id]?.files ?? 0), 0)
  const phone = usePhoneSummary()
  return (
    <section className="card">
      <h3>Context</h3>
      <ConnRow ok={st.gh?.ok} brand="github" label="GitHub" value={st.gh?.ok ? `${st.gh.account} · PRs, reviews, CI via gh` : st.gh?.error ?? 'checking…'}
        action={!st.gh?.ok && <button className="small" onClick={() => onTerminal('gh auth login', 'gh login')}>Log in</button>} />
      <ConnRow ok={st.posthog?.checking ? undefined : st.posthog?.ok ?? (st.posthog?.hasKey ? false : undefined)} brand="posthog" label="PostHog"
        value={st.posthog?.checking && st.posthog?.hasKey ? 'checking…' : st.posthog?.ok ? `${st.posthog.user?.email ?? ''} · ${st.posthog.tasks} tasks${st.posthog.lastSync ? `, synced ${ago(st.posthog.lastSync) === 'now' ? 'just now' : ago(st.posthog.lastSync) + ' ago'}` : ''}` : st.posthog?.hasKey ? st.posthog.error : 'add a personal API key for tasks, skills and scouts'}
        open={!st.posthog?.hasKey && false}>
        <KeyForm placeholder={st.posthog?.hasKey ? 'replace key…' : 'phx_…'} has={!!st.posthog?.hasKey} onSave={k => post('/api/posthog/key', { key: k })} onRemove={() => post('/api/posthog/key', { key: '' })} />
        <div className="row-flex small" style={{ marginTop: 4 }}>
          <select value={settings.posthog.host} onChange={e => save({ posthog: { ...settings.posthog, host: e.target.value, projectId: null } })}>
            {[...new Set(['https://us.posthog.com', 'https://eu.posthog.com', settings.posthog.host])].map(h => <option key={h} value={h}>{h.replace('https://', '')}</option>)}
          </select>
          <span className="muted">project</span>
          <input size={6} defaultValue={settings.posthog.projectId || ''} placeholder="from key" onBlur={e => { const n = Number(e.target.value) || null; if (n !== (settings.posthog.projectId || null)) save({ posthog: { ...settings.posthog, projectId: n } }) }} />
        </div>
        <div className="muted small">This key is auto-m8’s own: it syncs your PostHog tasks and runs skills and scouts.{(() => { const m = servers.filter(x => /posthog/i.test(x.name)); return m.length ? <> Agents in chats reach PostHog separately, through MCP servers: {m.map((x, i) => <span key={x.name}>{i ? ', ' : ''}<b>{x.name.replace(/^claude\.ai /, '')}</b> ({x.kind}{x.status === 'connected' ? '' : `, ${x.status}`})</span>)}.</> : null })()}</div>
        <div className="muted small">Create one at <a href={`${settings.posthog.host}/settings/user-api-keys`} target="_blank" rel="noreferrer">PostHog → Personal API keys</a> with read access to tasks, users and LLM skills (and scouts to run them). Kept in the macOS keychain.</div>
      </ConnRow>
      <ConnRow ok={st.appleNotes?.access === 'granted'} brand="notes" label="Apple Notes"
        value={st.appleNotes?.access === 'granted' ? `${st.appleNotes.count} notes, searchable` : st.appleNotes?.access === 'missing' ? 'Notes isn’t set up on this Mac' : 'needs Full Disk Access (read-only)'}
        action={st.appleNotes?.access === 'needs-access' && <button className="small" onClick={() => post('/api/applenotes/grant')} title="Opens Privacy → Full Disk Access. Add node, then restart auto-m8.">Grant access</button>} />
      <ConnRow ok={pg?.configured || undefined} label="Pangram"
        value={pg?.configured ? `AI-text check in the writing editor${pg.balance != null ? ` · $${pg.balance.toFixed(2)} credit` : ''}` : 'optional: AI-text check in the writing editor'}>
        <KeyForm placeholder={pg?.configured ? 'replace key…' : 'Pangram API key'} has={!!pg?.configured} onSave={async k => { const r = await post<any>('/api/writing/pangram', { key: k }); reloadPg(); return r }} onRemove={async () => { await post('/api/writing/pangram', { clear: true }); reloadPg() }} />
        <div className="muted small">Get one at <a href="https://www.pangram.com" target="_blank" rel="noreferrer">pangram.com</a>. Prepaid, $0.05 per 100 words. Text goes to Pangram only when you press Check on a doc.</div>
      </ConnRow>
      <ConnRow ok={st.mcp ? groups.attention.length === 0 : undefined} label="MCP servers"
        value={st.mcp ? `${groups.connected.length} connected${groups.attention.length ? ` · ${groups.attention.length} failing` : ''}${groups.auth.length ? ` · ${groups.auth.length} not connected` : ''} · checked ${ago(st.mcp.checkedAt)} ago` : st.mcpChecking ? 'checking…' : '—'}
        action={<button className="small" disabled={refreshing || st.mcpChecking} onClick={recheck}>{refreshing || st.mcpChecking ? 'Checking…' : 'Re-check'}</button>}>
        <div className="muted small">Every chat gets all of these, like Claude Code in your terminal. claude.ai connectors are managed on claude.ai; local and plugin servers sign in through Claude Code's <code>/mcp</code>.</div>
        {groups.attention.length > 0 && <McpGroup title="Failing" items={groups.attention} onTerminal={onTerminal} />}
        <McpGroup title="Connected" items={groups.connected} onTerminal={onTerminal} />
        {groups.auth.length > 0 && <details><summary className="muted small">{groups.auth.length} not connected</summary><McpGroup title="" items={groups.auth} onTerminal={onTerminal} /></details>}
      </ConnRow>
      <ConnRow ok={transcripts > 0} brand="claude-mark" label="Chat history" value={`${transcripts.toLocaleString()} transcripts from ${settings.sources.length} source${settings.sources.length === 1 ? '' : 's'}, searchable`}
        action={<button className="small" onClick={() => post('/api/reindex')}>Reindex</button>}>
        {settings.sources.map((s: any) => (
          <Line key={s.id} ok={!st.index[s.id]?.error && st.index[s.id]?.files > 0} label={s.label} value={st.index[s.id] ? `${st.index[s.id].files} transcripts` : '—'} hint={s.dir.replace(/^\/Users\/[^/]+/, '~')} />
        ))}
        <div className="muted small">Claude Code deletes transcripts after <code>cleanupPeriodDays</code> (30 by default). Raise it in <code>~/.claude/settings.json</code> to keep old chats searchable.</div>
      </ConnRow>
      {phone.show && <ConnRow ok={phone.on ? true : undefined} brand="terminal" label="Phone" value={phone.summary}><PhoneAccess bare /></ConnRow>}
    </section>
  )
}

function usePhoneSummary() {
  const { data } = useLive<any>('/api/remote', ['settings', 'status'])
  const { data: mob } = useLive<any>('/api/mobile', ['settings', 'status'])
  const show = shell.isElectron || location.hostname === '127.0.0.1' || location.hostname === 'localhost'
  const anywhere = !!mob?.settings?.tailscale
  const n = data?.devices?.length ?? 0
  const on = anywhere || !!data?.enabled
  return { show, on, summary: !data ? 'checking…' : on ? `${anywhere ? 'anywhere via Tailscale' : 'on this wifi'} · ${n} paired` : 'off: pair a phone to use auto-m8 away from the Mac' }
}

// A secret kept in the macOS keychain: paste to save or replace, or remove it.
function KeyForm({ placeholder, has, onSave, onRemove }: { placeholder: string; has: boolean; onSave: (k: string) => Promise<any>; onRemove: () => any }) {
  const [key, setKey] = useState('')
  const [msg, setMsg] = useState('')
  const save = async () => { setMsg('Checking…'); const r: any = await onSave(key); setKey(''); setMsg(r?.error ?? r?.note ?? 'Saved to keychain') }
  return (
    <div className="row-flex small">
      <input type="password" className="grow" placeholder={placeholder} value={key} onChange={e => setKey(e.target.value)} onKeyDown={e => e.key === 'Enter' && key && save()} />
      <button className="small" disabled={!key} onClick={save}>Save</button>
      {has && <button className="link small" onClick={async () => { await onRemove(); setMsg('Removed') }}>remove</button>}
      {msg && <span className="muted">{msg}</span>}
    </div>
  )
}

// Usage across your chats in perch: by model, the costliest chats, and what model switches cost.
function UsageCard() {
  const [days, setDays] = useState(30)
  const { data: u } = useLive<any>(`/api/usage?days=${days}`, ['chats'])
  const money = (n: number) => n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`
  const name = (m: string) => { const c = m.match(/^claude-(opus|sonnet|haiku|fable)/)?.[1]; return c ? c[0].toUpperCase() + c.slice(1) : m.replace(/:latest$/, '') }
  return (
    <section className="card">
      <div className="row-flex"><h3 className="grow">Usage</h3>
        <select value={days} onChange={e => setDays(Number(e.target.value))}>{[1, 7, 30, 90].map(d => <option key={d} value={d}>{d === 1 ? 'today' : `${d} days`}</option>)}</select></div>
      {!u ? <div className="muted small">…</div> : !u.turns ? <div className="muted small">No measured turns yet in this window. Chats run in auto-m8 report their usage from now on.</div> : (
        <>
          <div className="stats">
            <div className="stat"><b>{money(u.cost)}</b><span>API-equivalent, {u.turns} turns</span></div>
            <div className="stat"><b>{u.switches.n}</b><span>costly model switches{u.switches.n ? `: ${money(u.switches.cost)}` : ''}</span></div>
          </div>
          <div className="usage-cols">
            <div><h4>By model</h4>{u.byModel.map((m: any) => <div key={m.model} className="usage-row small"><span className="grow">{name(m.model)}</span><span className="muted">{m.turns} turns</span><b>{money(m.cost)}</b></div>)}</div>
            <div><h4>Costliest chats</h4>{u.topChats.map((c: any) => <a key={c.id} className="usage-row small" href={`#chat/${encodeURIComponent(c.id)}`}><span className="grow ellipsis">{c.title}</span><span className="muted">{c.turns}</span><b>{money(c.cost)}</b></a>)}</div>
          </div>
          <div className="muted small">On a subscription none of this is billed: it’s what the same work would cost on the API, which is how your plan’s usage limits are measured. A model switch makes the new model load the whole conversation again; Auto avoids stepping down when the conversation is large.</div>
        </>
      )}
    </section>
  )
}

// Which layout file draws the window (server/layout.ts). Shipped ones can't be edited: copy one,
// then edit the copy's JSON (or ask an agent to; the folder's AGENTS.md says how).
function LayoutPicker() {
  const l = useLayout()
  const [as, setAs] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [change, setChange] = useState('')
  if (!l) return null
  const pick = async (name: string) => { const r = await api.send<any>('PUT', '/api/layouts/active', { name }); setMsg(r?.error ?? null) }
  const copy = async () => {
    const name = as.trim()
    const r = await post<any>('/api/layouts/clone', { from: l.active, as: name })
    if (r?.error) return setMsg(r.error)
    setAs(''); await pick(name); setMsg(`Copied to ${l.dir}/${name}.json. Edit that file and the window follows.`)
  }
  const ask = async () => {
    if (!change.trim()) return
    try { await askForUi(change.trim(), l); setChange(''); setMsg('Asked an agent. Keep or Undo it from the bar at the top of the window.') } catch (e: any) { setMsg(String(e?.message ?? e)) }
  }
  return <>
    <div className="field">Ask for a change
      <input value={change} placeholder="e.g. put Needs me above the chat list, make the accent green" style={{ flex: 1, minWidth: 260 }} onChange={e => setChange(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && change.trim()) ask() }} />
      <button className="small" disabled={!change.trim()} onClick={ask}>Ask</button>
      <span className="muted small">or ⌘⇧U anywhere</span>
    </div>
    <div className="field">Copy <b>{l.active}</b> as <input value={as} placeholder="my-layout" style={{ width: 140 }} onChange={e => setAs(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && as.trim()) copy() }} />
      <button className="small" disabled={!as.trim()} onClick={copy}>Copy</button>
      <button className="small" onClick={() => post('/api/layouts/reveal', {})} title={l.dir}>Show folder</button>
    </div>
    {l.error && <div className="bad small">{l.error}. auto-m8 is showing the last version that worked.</div>}
    {msg && <div className="muted small">{msg}</div>}
    <LayoutGallery />
    <LayoutVersions />
  </>
}

// The gallery: built-in layouts, yours, and ones other people shared on GitHub (topic auto-m8-layout,
// server/layout.ts). Trying a shared one asks an agent to add it, as a draft you Keep or Undo.
type Shared = { repo: string; name: string; description: string; stars: number; url: string; preview: string }
function LayoutGallery() {
  const l = useLayout()
  const [open, setOpen] = useState(false)
  const { data: g } = useLive<{ items: Shared[]; problem: string | null; topic: string }>(open ? '/api/layouts/gallery' : null, [])
  const [msg, setMsg] = useState<string | null>(null)
  if (!l) return null
  const tryIt = async (x: Shared) => {
    try {
      await askForUi(`Add the shared layout ${x.repo}`, l, `Add the layout shared at ${x.url} (GitHub repo ${x.repo}) and switch to it, following "Layouts other people made" in AGENTS.md. Read its RECIPE.md and every file first.`)
      setMsg(`Asked an agent to add ${x.repo}. Keep or Undo it from the bar at the top.`)
    } catch (e: any) { setMsg(String(e?.message ?? e)) }
  }
  return <div className="field" style={{ alignItems: 'flex-start' }}>Shared
    <div style={{ flex: 1 }}>
      {!open ? <button className="small" onClick={() => setOpen(true)}>Browse shared layouts</button> : <>
        <div className="muted small" style={{ margin: '2px 0 6px' }}>Shared by others <a href={`https://github.com/topics/${g?.topic ?? 'auto-m8-layout'}`} target="_blank" rel="noreferrer">on GitHub</a></div>
        {!g ? <div className="muted small">Loading…</div> : g.problem && !g.items.length ? <div className="bad small">{g.problem}</div> : !g.items.length
          ? <div className="muted small">Nobody has shared one yet. Make yours with ⌘⇧U, then ask an agent to “share my layout”: it writes the recipe and preview and shows you the repo before publishing.</div>
          : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 10 }}>
            {g.items.map(x => <div key={x.repo} style={{ border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden' }}>
              <img src={x.preview} alt="" style={{ width: '100%', aspectRatio: '16/10', objectFit: 'cover', background: 'var(--bg)', display: 'block' }} onError={e => { (e.target as HTMLImageElement).style.visibility = 'hidden' }} />
              <div style={{ padding: 8 }} className="small">
                <div><b>{x.name}</b> <span className="muted">★ {x.stars}</span></div>
                <div className="muted" style={{ minHeight: 30 }}>{x.description}</div>
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}><button className="small" onClick={() => tryIt(x)}>Try it</button><a className="small" href={x.url} target="_blank" rel="noreferrer">{x.repo}</a></div>
              </div>
            </div>)}
          </div>}
        {msg && <div className="muted small" style={{ marginTop: 6 }}>{msg}</div>}
      </>}
    </div>
  </div>
}

// Every change to the layouts folder is kept as a version (server/layout.ts); restore any of them.
// Restoring saves what's there now first, so it can be undone the same way.
function LayoutVersions() {
  const { data } = useLive<LayoutVersion[]>('/api/layouts/versions', ['layouts'])
  const [all, setAll] = useState(false)
  if (!data?.length) return null
  const shown = all ? data : data.slice(0, 6)
  return <div className="field" style={{ alignItems: 'flex-start' }}>Versions
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1 }}>
      {shown.map((v, i) => <div key={v.id} className="small" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <span className="muted" style={{ width: 70 }}>{ago(v.at)}</span>
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={v.label}>{v.label} <span className="muted">· {v.active}</span></span>
        {i === 0 ? <span className="muted">now</span> : <button className="small" onClick={() => post('/api/layouts/restore', { id: v.id })}>Restore</button>}
      </div>)}
      {data.length > 6 && <button className="small link" onClick={() => setAll(a => !a)}>{all ? 'Fewer' : `All ${data.length}`}</button>}
    </div>
  </div>
}

