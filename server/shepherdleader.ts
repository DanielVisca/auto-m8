// One shepherd per GitHub account on this Mac. Each profile (Work, Personal…) runs its own server
// with its own data folder, so server.pid (single.ts) doesn't stop two of them shepherding the same
// PRs when both are signed in to the same GitHub account: each posts its own view of perch/plan, and
// the two flip it every minute (#139312, 2026-12-04). The shepherd that holds this lease is the only
// one that ticks: it posts statuses, comments, merges and starts runs. The lease lives in the shared
// base folder, keyed by GitHub login, and is renewed every tick; a holder that died or stopped renewing
// for LEASE_MS is taken over.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const LEASE_MS = 5 * 60_000
export type Lease = { pid: number, profile: string, at: number }
export type Me = { pid: number, profile: string }

const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' } }

// Pure: may `me` hold the lease given what the file says now?
export function mayLead(held: Lease | null, me: Me, now: number, alive: (pid: number) => boolean = pidAlive) {
  if (!held || !held.pid) return true
  if (held.pid === me.pid) return true
  if (!alive(held.pid)) return true
  return now - (held.at ?? 0) > LEASE_MS
}

export const leaseDir = () => process.env.PERCH_SHEPHERD_LEASE_DIR ?? join(homedir(), 'Library/Application Support/perch')
export const leaseFile = (login: string, dir = leaseDir()) => join(dir, `shepherd-leader-${login.toLowerCase().replace(/[^a-z0-9_-]/g, '_')}.json`)

const readLease = (file: string): Lease | null => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

// Take or renew the lease; returns who holds it after the attempt. Two servers racing on the same
// tick both write, then both re-read: only the one whose write survived leads.
export function claimLease(file: string, me: Me, now = Date.now(), alive: (pid: number) => boolean = pidAlive): { lead: boolean, holder: Lease | null } {
  const held = readLease(file)
  if (!mayLead(held, me, now, alive)) return { lead: false, holder: held }
  try {
    mkdirSync(join(file, '..'), { recursive: true })
    const tmp = `${file}.${me.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ pid: me.pid, profile: me.profile, at: now }))
    renameSync(tmp, file)
  } catch { return { lead: true, holder: held } } // can't write the lease (read-only dir): behave as before
  const after = readLease(file)
  return { lead: after?.pid === me.pid, holder: after }
}
