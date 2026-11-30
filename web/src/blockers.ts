// Blockers: failures only a settings change clears (a lapsed sign-in, an MCP server needing OAuth, a
// missing key). One classifier, plain regexes, no model: the chat shows a card that does the fix, and
// the server uses it to restart a chat after a sign-in lapse and to flag the lapse in /api/status.
// Shared by web (Chat, Composer) and server (chat.ts, errors.ts).

export type BlockerKind = 'claude-login' | 'claude-missing' | 'codex-login' | 'mcp-auth' | 'mcp-down' | 'gh-login' | 'posthog-key'
// server/serverKind/target: the MCP server an mcp-auth or mcp-down blocker is about (as `claude mcp list` names it).
export type Blocker = { kind: BlockerKind; title: string; detail: string; server?: string; serverKind?: string; target?: string }

// Claude's own wordings for a lapsed sign-in. "Failed to authenticate: OAuth session expired and could
// not be refreshed" was the common one (302 chat failures in two days) and matched nothing before.
export const NEEDS_LOGIN = /\/login\b|invalid api key|oauth (token|session) (has )?(expired|revoked)|could not be refreshed|failed to authenticate|authentication_(error|failed)|not logged in|invalid authentication credentials|api error: 401/i

// Server name from a text like "The Slack MCP server (plugin:slack:slack) needs authorization".
export function serverNeedingAuth(text: string): string | null {
  if (!/needs?[ -](authori[sz]ation|authenticat|auth\b)|needs-auth|not authenticated/i.test(text)) return null
  return text.match(/\bplugin:[\w-]+:[\w-]+/)?.[0]
    ?? text.match(/needs ([\w:.-]+) authorized/)?.[1]
    ?? text.match(/\bclaude\.ai [\w ]+?(?= (?:MCP|connector|server|needs)\b)/)?.[0]
    ?? null
}

// "plugin:slack:slack" → "Slack", "plugin:design:figma" → "Figma", "claude.ai Slack" → "Slack".
export const serverLabel = (s: string) => {
  // "plugin:design:figma" → "Figma": a plugin with several servers is named by the server.
  const base = s.replace(/^claude\.ai /, '').replace(/^plugin:([^:]+):(.*)$/, (_, p, srv) => srv || p)
  return base.charAt(0).toUpperCase() + base.slice(1)
}

// The first match wins; null when the text isn't a settings blocker (network blips, caps and plain
// failures retry on their own and get no card).
export function blockerFor(text: string | undefined | null): Blocker | null {
  const t = String(text ?? '')
  if (!t) return null
  const mcp = serverNeedingAuth(t)
  if (mcp) return { kind: 'mcp-auth', server: mcp, title: `${serverLabel(mcp)} needs authorizing`, detail: `Approve ${serverLabel(mcp)} in your browser; the chat can use it right after.` }
  if (/codex/i.test(t) && /signed out|not logged in|codex login|401 unauthorized|unauthori[sz]ed|refresh token/i.test(t))
    return { kind: 'codex-login', title: 'Codex is signed out', detail: 'Sign in with your ChatGPT account. The chat carries on once it finishes.' }
  if (/gh auth login|not logged in(to)? (to )?(any )?github|To get started with GitHub CLI|gh: not logged/i.test(t))
    return { kind: 'gh-login', title: 'GitHub CLI is signed out', detail: 'PR status, shepherds and gh commands need it.' }
  if (/No PostHog personal API key|PostHog rejected your key|PostHog 401/i.test(t))
    return { kind: 'posthog-key', title: 'PostHog needs your personal API key', detail: 'Paste a personal API key; auto-m8 keeps it in your keychain.' }
  if (/spawn claude ENOENT|claude not found|claude: command not found/i.test(t))
    return { kind: 'claude-missing', title: 'Claude Code isn’t installed', detail: 'Install it, then sign in.' }
  if (NEEDS_LOGIN.test(t)) return { kind: 'claude-login', title: 'Claude is signed out', detail: 'Your Claude sign-in lapsed. Sign in again and your message is sent again.' }
  return null
}

// For agent prose: only a short message that is itself the failure (Claude prints "Not logged in ·
// Please run /login" as an assistant message), never a long reply that merely talks about signing in.
// It has to start like an error ("Not logged in · Please run /login", "Failed to authenticate: …"):
// a reply quoting one ("Claude prints 'Please run /login'…") is not a failure.
const ERROR_START = /^(not logged in|invalid api key|failed to authenticate|api error|oauth|error\b|please run \/login|authentication|the [\w .]+ mcp server \([^)]*\) needs)/i
export const blockerInText = (text: string) => { const t = text.trim(); return t.length < 300 && ERROR_START.test(t) ? blockerFor(t) : null }

// Links only an MCP server can read: host → the servers that read it (matched on the server's name).
const LINK_SOURCES: { host: RegExp; server: RegExp; label: string }[] = [
  { host: /(^|\.)slack\.com$/, server: /slack/i, label: 'Slack' },
  { host: /(^|\.)linear\.app$/, server: /linear/i, label: 'Linear' },
  { host: /(^|\.)notion\.(so|site)$/, server: /notion/i, label: 'Notion' },
  { host: /^mail\.google\.com$/, server: /gmail/i, label: 'Gmail' },
  { host: /^calendar\.google\.com$/, server: /calendar/i, label: 'Google Calendar' },
  { host: /^(docs|drive|sheets|slides)\.google\.com$/, server: /google drive|gdrive|google docs|google workspace/i, label: 'Google Drive' },
  { host: /(^|\.)atlassian\.net$/, server: /atlassian|jira|confluence/i, label: 'Atlassian' },
  { host: /(^|\.)figma\.com$/, server: /figma/i, label: 'Figma' },
  { host: /(^|\.)sentry\.io$/, server: /sentry/i, label: 'Sentry' },
  { host: /grafana/, server: /grafana/i, label: 'Grafana' },
]
type McpRow = { name: string; status: string; kind?: string; target?: string }

// Before you send: links in the message whose MCP server is set up but not connected right now, so the
// agent couldn't read them. A source with any connected server is fine; one with no server at all is
// left alone (auto-m8 may still read it another way). One blocker per server.
export function linkBlockers(text: string, servers: McpRow[] | undefined): Blocker[] {
  if (!servers?.length) return []
  const out: Blocker[] = [], seen = new Set<string>()
  for (const raw of text.match(/https?:\/\/[^\s<>"')\]]+/g) ?? []) {
    let host: string
    try { host = new URL(raw).hostname.toLowerCase() } catch { continue }
    const src = LINK_SOURCES.find(x => x.host.test(host))
    if (!src || seen.has(src.label)) continue
    seen.add(src.label)
    const mine = servers.filter(s => src.server.test(s.name))
    if (!mine.length || mine.some(s => s.status === 'connected')) continue
    const s = mine.find(x => x.status === 'needs-auth' && x.kind !== 'claude.ai') ?? mine.find(x => x.status === 'needs-auth') ?? mine[0]
    const why = s.status === 'needs-auth' ? 'needs authorizing' : 'is disconnected'
    const detail = `The agent can’t read this ${src.label} link until it reconnects.`
    out.push(s.status === 'needs-auth' && s.kind !== 'claude.ai'
      ? { kind: 'mcp-auth', server: s.name, serverKind: s.kind, target: s.target, title: `${src.label} ${why}`, detail }
      : { kind: 'mcp-down', server: s.name, serverKind: s.kind, target: s.target, title: `${src.label} ${why}`, detail })
  }
  return out
}
