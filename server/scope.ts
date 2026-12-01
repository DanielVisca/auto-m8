// What this profile is allowed to see and spend on. The Work and Personal profiles can be signed in
// to the same GitHub account, so "my PRs" (author:@me) alone would show work PRs in Personal and let
// its shepherds, needs checks and Claude subscription work on them. excludeOrgs drops those orgs at
// the source (every PR search), and PostHog scouts only sync where scouts is on.
import { settings } from './settings.ts'
import { run } from './db.ts'

export const excludedOrgs = () => (settings.github?.excludeOrgs ?? []).map(o => o.trim().toLowerCase()).filter(Boolean)
export const orgOf = (urlOrSlug: string) => urlOrSlug.replace(/^https?:\/\/github\.com\//i, '').split('/')[0]?.toLowerCase() ?? ''
export const inScope = (urlOrSlug: string | null | undefined) => !urlOrSlug || !excludedOrgs().includes(orgOf(urlOrSlug))
// GitHub search negation for a query string: `-org:PostHog`.
export const scopeQuery = (q: string) => [q, ...excludedOrgs().map(o => `-org:${o}`)].join(' ')
export const scoutsOn = () => settings.github?.scouts !== false

// Drop what an excluded org already left behind: its PR rows, the shepherds watching them and the
// needs they raised. Chat transcripts stay (they belong to the Claude dir), but nothing new starts.
export function purgeOutOfScope() {
  for (const org of excludedOrgs()) {
    const like = `https://github.com/${org}/%`
    // The tables belong to other modules; one not created yet has nothing to drop.
    const quiet = (sql: string, ...a: any[]) => { try { run(sql, ...a) } catch {} }
    run(`delete from prs where lower(url) like ?`, like.toLowerCase())
    quiet(`delete from shepherd_watch where lower(url) like ?`, like.toLowerCase())
    quiet(`update needs set status = 'dismissed' where status not in ('resolved', 'dismissed') and (lower(url) like ? or lower(source_key) like ?)`, like.toLowerCase(), `%github.com/${org}/%`)
  }
}
