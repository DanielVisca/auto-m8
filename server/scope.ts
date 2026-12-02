// What this profile is allowed to see and spend on. The Work and Personal profiles can be signed in
// to the same GitHub account, so "my PRs" (author:@me) alone would show work PRs in Personal and let
// its shepherds, needs checks and Claude subscription work on them. excludeOrgs drops those orgs at
// the source (every PR search), and PostHog scouts only sync where scouts is on.
import { settings, UNDER_TEST } from './settings.ts'
import { orgsOwnedElsewhere, profiles, PROFILE_ID } from './profile.ts'
import { run } from './db.ts'

// Orgs another profile owns (profiles.json `owns`), plus any this profile's settings exclude by hand.
export const excludedOrgs = () => [...new Set([// Tests don't read this Mac's profiles.json.
  ...(UNDER_TEST ? [] : orgsOwnedElsewhere(profiles(), PROFILE_ID)),
  ...(settings.github?.excludeOrgs ?? []).map(o => o.trim().toLowerCase()).filter(Boolean)])]
export const orgOf = (urlOrSlug: string) => urlOrSlug.replace(/^https?:\/\/github\.com\//i, '').split('/')[0]?.toLowerCase() ?? ''
export const inScope = (urlOrSlug: string | null | undefined) => !urlOrSlug || !excludedOrgs().includes(orgOf(urlOrSlug))
// GitHub search negation for a query string: `-org:PostHog`.
export const scopeQuery = (q: string) => [q, ...excludedOrgs().map(o => `-org:${o}`)].join(' ')
export const scoutsOn = () => settings.github?.scouts !== false

// A needs key naming a PR of an excluded org (needssources chatNeedKey: `pr:Org/repo#n`).
export const keyInScope = (key: string) => !/^pr:[^/]+\//.test(key) || inScope(key.slice(3))

// Stop acting on what an excluded org already left behind. Nothing is deleted, so removing the exclusion
// loses no PR history or shepherd watermarks (a stopped shepherd is turned back on by watching it again).
export function purgeOutOfScope() {
  for (const org of excludedOrgs()) {
    const like = `https://github.com/${org}/%`
    // The tables belong to other modules; one not created yet has nothing to stop.
    const quiet = (sql: string, ...a: any[]) => { try { run(sql, ...a) } catch (e: any) { if (!/no such table/.test(String(e?.message))) throw e } }
    quiet(`update prs set authored = 0 where authored = 1 and lower(url) like ?`, like)
    quiet(`update shepherd_watch set enabled = 0, awaiting = null, pending = null, revive_at = null, stopped_at = ?, paused_reason = 'out of scope for this profile'
      where lower(url) like ? and (enabled = 1 or revive_at is not null)`, Date.now(), like)
    quiet(`update needs set status = 'dismissed' where status not in ('resolved', 'dismissed') and (lower(url) like ? or lower(source_key) like ? or lower(source_key) like ?)`,
      like, `%github.com/${org}/%`, `pr:${org}/%`)
  }
}
