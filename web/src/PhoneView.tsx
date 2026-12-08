import { useEffect, useRef, useState } from 'react'
import { post, useLive } from './api'
import './phone.css'

// The agent phone (server/phone.ts): an Android emulator the agents drive with the phone tool.
// Its live view floats over the chat whose agent used it last. "Take over" pauses the agent so you
// can tap, swipe and type yourself (sign in to an app), from the Mac or from your own phone.

export type PhoneStatus = { running: boolean; owner: string | null; at: number | null; paused: boolean; app: string }
export const usePhone = () => useLive<PhoneStatus>('/api/phone', ['phone'])

type Size = 'pip' | 'big' | 'min'
const SKEY = 'perch.phoneDock.size'
const APP_NAMES: Record<string, string> = { 'com.google.android.apps.nexuslauncher': 'Home screen', 'com.android.vending': 'Play Store', 'com.android.chrome': 'Chrome', 'com.android.settings': 'Settings' }
const appName = (pkg: string) => APP_NAMES[pkg] ?? (pkg ? pkg.split('.').filter(p => !['com', 'android', 'app', 'mobile', 'apps'].includes(p)).slice(0, 2).join(' ') || pkg : 'Phone')

export function PhoneDock({ owner }: { owner: string }) {
  const [size, setSizeState] = useState<Size>(() => { try { return (localStorage.getItem(SKEY) as Size) || (innerWidth < 700 ? 'big' : 'pip') } catch { return 'pip' } })
  const setSize = (s: Size) => { setSizeState(s); try { localStorage.setItem(SKEY, s) } catch {} }
  const img = useRef<HTMLImageElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const sock = useRef<WebSocket | null>(null)
  const dev = useRef({ w: 1080, h: 2400 })
  const [st, setSt] = useState<PhoneStatus>({ running: false, owner, at: null, paused: false, app: '' })
  const [hasFrame, setHasFrame] = useState(false)
  const [ratio, setRatio] = useState(1080 / 2400)
  const [err, setErr] = useState<string | null>(null)
  const [typed, setTyped] = useState('')

  useEffect(() => {
    if (size === 'min') return
    let closed = false, retry: any, wait = 1000
    const connect = () => {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/phone`)
      sock.current = ws
      ws.onopen = () => { wait = 1000 }
      ws.onmessage = e => {
        let m: any
        try { m = JSON.parse(e.data) } catch { return }
        if (m.t === 'frame') {
          if (img.current) img.current.src = `data:image/jpeg;base64,${m.d}`
          if (m.m?.deviceWidth) { dev.current = { w: m.m.deviceWidth, h: m.m.deviceHeight }; const r = m.m.deviceWidth / m.m.deviceHeight; setRatio(o => Math.abs(o - r) < 0.001 ? o : r) }
          setHasFrame(true)
        } else if (m.t === 'state') setSt(m)
        else if (m.t === 'error') setErr(m.error)
      }
      ws.onclose = () => { if (sock.current === ws) sock.current = null; if (closed) return; retry = setTimeout(connect, wait); wait = Math.min(wait * 2, 8000) }
    }
    connect()
    return () => { closed = true; clearTimeout(retry); sock.current?.close() }
  }, [size === 'min'])

  const send = (ev: any) => { setErr(null); const ws = sock.current; if (ws?.readyState === 1) ws.send(JSON.stringify({ t: 'input', ev })) }
  const taken = st.paused
  const setPaused = async (paused: boolean) => { setSt(s => ({ ...s, paused })); await post('/api/phone/pause', { paused }).catch(e => setErr(e.message)); if (paused) stage.current?.focus() }
  // Device pixels from a pointer position (the frame fills the stage, same shape).
  const toDev = (cx: number, cy: number) => {
    const r = img.current?.getBoundingClientRect()
    if (!r || !r.width) return null
    const fx = (cx - r.left) / r.width, fy = (cy - r.top) / r.height
    if (fx < 0 || fy < 0 || fx > 1 || fy > 1) return null
    return { x: Math.round(fx * dev.current.w), y: Math.round(fy * dev.current.h) }
  }
  // A press: short and still = tap, held = long press, moved = swipe at the speed you moved.
  const down = useRef<{ x: number; y: number; cx: number; cy: number; t: number } | null>(null)
  const onDown = (e: React.PointerEvent) => {
    if (!taken) return
    const p = toDev(e.clientX, e.clientY)
    if (!p) return
    e.preventDefault(); stage.current?.focus()
    down.current = { ...p, cx: e.clientX, cy: e.clientY, t: Date.now() }
  }
  const onUp = (e: React.PointerEvent) => {
    const d = down.current; down.current = null
    if (!taken || !d) return
    const p = toDev(e.clientX, e.clientY) ?? d
    const moved = Math.hypot(e.clientX - d.cx, e.clientY - d.cy), ms = Date.now() - d.t
    if (moved < 8) send(ms > 550 ? { type: 'long', x: d.x, y: d.y } : { type: 'tap', x: d.x, y: d.y })
    else send({ type: 'swipe', x: d.x, y: d.y, x2: p.x, y2: p.y, ms: Math.min(1200, Math.max(80, ms)) })
  }
  // Mouse wheel scrolls like a finger swipe.
  useEffect(() => {
    const el = stage.current
    if (!el || !taken) return
    let acc = 0, t: any = null, at: { x: number; y: number } | null = null
    const f = (e: WheelEvent) => {
      const p = toDev(e.clientX, e.clientY); if (!p) return
      e.preventDefault(); acc += e.deltaY; at = p
      if (!t) t = setTimeout(() => {
        const dy = Math.max(-dev.current.h * 0.4, Math.min(dev.current.h * 0.4, acc * 2.5))
        send({ type: 'swipe', x: at!.x, y: at!.y, x2: at!.x, y2: Math.round(at!.y - dy), ms: 220 }); acc = 0; t = null
      }, 80)
    }
    el.addEventListener('wheel', f, { passive: false })
    return () => { el.removeEventListener('wheel', f); clearTimeout(t) }
  }, [taken, hasFrame]) // eslint-disable-line react-hooks/exhaustive-deps
  const onKey = (e: React.KeyboardEvent) => {
    if (!taken || e.metaKey || e.ctrlKey) return
    if (['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) { e.preventDefault(); send({ type: 'key', key: e.key }) }
    else if (e.key.length === 1) { e.preventDefault(); send({ type: 'text', text: e.key }) }
  }
  const detach = () => { const ws = sock.current; if (ws?.readyState === 1) ws.send(JSON.stringify({ t: 'detach', owner })) }

  if (size === 'min') return (
    <div className="phone-dock min">
      <button className="phone-pill" onClick={() => setSize('pip')} title="Show the agent phone">📱 {appName(st.app)}{taken && <span className="term-ask"> · you have control</span>}</button>
    </div>
  )
  return (
    <div className={`phone-dock ${size}`} style={{ ['--phone-ratio' as any]: String(ratio) }}>
      <div className="phone-head">
        <span className="grow ellipsis small" title={st.app}>📱 {appName(st.app)}{taken ? <span className="term-ask"> · you have control</span> : <span className="muted"> · agent</span>}</span>
        <button className={`phone-take ${taken ? 'primary' : ''}`} onClick={() => setPaused(!taken)} title={taken ? 'Give the phone back to the agent' : 'Pause the agent and use the phone yourself (sign in to an app)'}>{taken ? 'Hand back' : 'Take over'}</button>
        <button className="icon" onClick={() => setSize(size === 'big' ? 'pip' : 'big')} title={size === 'big' ? 'Smaller' : 'Bigger'}>{size === 'big' ? '⊟' : '⊞'}</button>
        <button className="icon" onClick={() => setSize('min')} title="Minimise">▾</button>
        <button className="icon" onClick={detach} title="Hide from this chat (it comes back when the agent uses the phone again)">×</button>
      </div>
      {err && <div className="muted small bad phone-err">{err}</div>}
      <div ref={stage} className={`phone-stage ${taken ? 'taken' : ''}`} tabIndex={0} onPointerDown={onDown} onPointerUp={onUp} onPointerCancel={() => { down.current = null }} onKeyDown={onKey}
        onPaste={e => { if (!taken) return; const t = e.clipboardData.getData('text'); if (t) { e.preventDefault(); send({ type: 'text', text: t }) } }}>
        <img ref={img} alt="" draggable={false} style={{ visibility: hasFrame ? 'visible' : 'hidden' }} />
        {!hasFrame && <div className="phone-empty muted small">{st.running ? 'Waiting for the first picture…' : 'The phone is starting or not running.'}</div>}
        {!taken && hasFrame && <div className="phone-hint" onClick={() => setPaused(true)}>Take over to tap and type</div>}
      </div>
      {taken && <div className="phone-keys">
        <button className="icon" title="Back" onClick={() => send({ type: 'key', key: 'back' })}>◁</button>
        <button className="icon" title="Home" onClick={() => send({ type: 'key', key: 'home' })}>○</button>
        <button className="icon" title="Recent apps" onClick={() => send({ type: 'key', key: 'app_switch' })}>▢</button>
        {/* On a touch screen there's no keyboard for the picture: type here and send. */}
        <form className="grow phone-type" onSubmit={e => { e.preventDefault(); if (typed) send({ type: 'text', text: typed }); setTyped('') }}>
          <input value={typed} onChange={e => setTyped(e.target.value)} placeholder="Type into the phone…" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        </form>
        <button className="icon" title="Delete a character" onClick={() => send({ type: 'key', key: 'Backspace' })}>⌫</button>
        <button className="icon" title="Enter" onClick={() => send({ type: 'key', key: 'Enter' })}>⏎</button>
      </div>}
    </div>
  )
}
