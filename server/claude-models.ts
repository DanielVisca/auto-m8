// Newest Claude models, automatically. Chats pass the aliases fable/opus/sonnet/haiku to the Claude
// CLI, which maps each one to the newest model in that family it knows about. So a new release
// (Fable 5.3, Opus 5.6) needs two things: a current CLI, and code that never pins a full model id.
//
// - keepCurrent(): auto-m8 runs `claude update` itself every few hours. The background updater is
//   off (DISABLE_AUTOUPDATER), but the native installer keeps each version in its own folder and
//   only moves the symlink, so running sessions keep their binary and new chats get the new one.
// - resolved(): which concrete model each alias means on the installed CLI, learned once per CLI
//   version with a tiny no-tools call. Races and shadow runs record that id (so results stay
//   comparable across releases), and the picker shows it ("Fable 5.2").
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DATA_DIR } from './settings.ts'

const exec = promisify(execFile)
export const ALIASES = ['fable', 'opus', 'sonnet', 'haiku'] as const
export type Alias = typeof ALIASES[number]
const FILE = join(DATA_DIR, 'claude-models.json')
type State = { version?: string; models?: Partial<Record<Alias, string>>; checkedAt?: number; updatedAt?: number; lastUpdate?: string }

const read = (): State => { try { return existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {} } catch { return {} } }
const write = (s: State) => writeFileSync(FILE, JSON.stringify(s, null, 2))
// The env without the updater switch, so `claude update` is allowed to install.
const env = () => { const e = { ...process.env }; delete e.DISABLE_AUTOUPDATER; return e }

export async function cliVersion(): Promise<string | undefined> {
  try { return (await exec('claude', ['--version'], { timeout: 20_000 })).stdout.match(/\d+\.\d+\.\d+/)?.[0] } catch { return undefined }
}

// The model id a turn reports, e.g. {"modelUsage":{"claude-fable-5-2":{...}}} → claude-fable-5-2.
export function modelFromResult(stdout: string, alias: Alias): string | undefined {
  try {
    const r = JSON.parse(stdout.trim().split('\n').pop() ?? '{}')
    return Object.keys(r.modelUsage ?? {}).find(m => m.startsWith(`claude-${alias}-`))
  } catch { return undefined }
}

async function probe(alias: Alias): Promise<string | undefined> {
  try {
    const { stdout } = await exec('claude', ['-p', 'Reply with OK.', '--output-format', 'json', '--model', alias, '--no-session-persistence',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', ''], { timeout: 120_000, cwd: DATA_DIR })
    return modelFromResult(stdout, alias)
  } catch { return undefined }
}

// "claude-fable-5-2" → "5.2"; aliases keep no number.
export const versionOf = (id?: string) => id?.match(/^claude-[a-z]+-(\d+(?:-\d+)?)(?:-\d{8})?$/)?.[1]?.replace('-', '.')

// Concrete id for an alias on the installed CLI, or the alias itself until it's known (the CLI
// still resolves it to the newest, so falling back never pins an old model).
export const latest = (alias: Alias): string => read().models?.[alias] ?? alias
export const resolved = () => { const s = read(); return { version: s.version, models: s.models ?? {}, checkedAt: s.checkedAt, updatedAt: s.updatedAt, lastUpdate: s.lastUpdate } }

let running = false
export async function keepCurrent(o: { update?: boolean } = {}) {
  if (running) return
  running = true
  try {
    const s = read()
    if (o.update !== false) {
      try {
        const { stdout, stderr } = await exec('claude', ['update'], { timeout: 5 * 60_000, env: env() })
        s.lastUpdate = `${stdout}${stderr}`.trim().split('\n').slice(-2).join(' ').slice(0, 300)
      } catch (e: any) { s.lastUpdate = `failed: ${String(e?.stderr || e?.message || e).slice(0, 300)}` }
    }
    s.checkedAt = Date.now()
    const v = await cliVersion()
    // Re-learn the alias table when the CLI changed, or fill in any alias we couldn't learn last time.
    if (v && (v !== s.version || ALIASES.some(a => !s.models?.[a]))) {
      const models: Partial<Record<Alias, string>> = v === s.version ? { ...s.models } : {}
      for (const a of ALIASES) if (!models[a]) { const id = await probe(a); if (id) models[a] = id }
      const changed = ALIASES.filter(a => models[a] && models[a] !== s.models?.[a])
      if (changed.length) console.log('[claude-models]', `CLI ${s.version ?? '?'} → ${v}:`, changed.map(a => `${a}=${models[a]}`).join(' '))
      if (v !== s.version) s.updatedAt = Date.now()
      s.version = v
      s.models = models
    }
    write(s)
  } finally { running = false }
}
