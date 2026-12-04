// How claude is billed (server/account.ts): Claude Code's own login by default, or an Anthropic API
// key kept in the macOS keychain and passed to claude processes as ANTHROPIC_API_KEY.
import { useLive } from './api'

type Win = { key: string; label: string; pct: number; resetsAt: number }
export type Billing = { billing: 'login' | 'api'; apiKey: boolean; out: boolean; until: number | null; usage: { windows: Win[] } | null; login?: { email: string | null; org: string | null; plan: string | null } | null }

export const useBilling = () => useLive<Billing>('/api/claude-billing', ['settings', 'chats'], undefined, 60_000)
const time = (t: number) => new Date(t).toLocaleTimeString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })

// Quiet by default: shows only when Claude's usage is filling up (>=70% on any window) or out,
// from what the claude CLI itself reports.
const worstOf = (b: Billing) => (b.usage?.windows ?? []).reduce((m, w) => Math.max(m, w.pct), 0)
export function ClaudePressure() {
  const { data } = useBilling()
  if (!data || !(data.out || worstOf(data) >= 0.7)) return null
  const p = worstOf(data)
  const heat = data.out || p >= 0.9 ? 'hot' : 'warm'
  const detail = `${data.usage?.windows?.length ? data.usage.windows.map(w => `${w.label} ${Math.round(w.pct * 100)}%, resets ${time(w.resetsAt)}`).join('; ') : 'no usage seen yet'}${data.out && data.until ? `; at limit until ${time(data.until)}` : ''}`
  return <span className="usage-chips" title={detail}><span className={`usage-chip ${heat}`}>Claude {data.out ? 'full' : `${Math.round(p * 100)}%`}</span></span>
}

// Claude subscriptions in this profile (server/account.ts): a Team seat and a personal Max plan,
// say. Each is the claude CLI's own login in its own folder; chats keep their context when Auto
// moves them between subscriptions. Order = preference; a pin makes Auto use only that one while it can.
export type ClaudeSub = { id: string; label: string; main: boolean; enabled: boolean; pinned: boolean; active: boolean; login: { loggedIn: boolean; email?: string; org?: string; plan?: string } | null; usage: { windows: Win[]; blocked?: boolean } | null }
export const useClaudeSubs = () => useLive<ClaudeSub[]>('/api/claude-subs', ['settings', 'chats'], undefined, 60_000)
export const subChips = (s: { usage: { windows: Win[] } | null }) => (s.usage?.windows ?? []).map(w => `${w.label} ${Math.round(w.pct * 100)}%`).join(' · ')
