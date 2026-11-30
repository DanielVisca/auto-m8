import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blockerFor, blockerInText, linkBlockers, serverLabel } from '../web/src/blockers.ts'
import { friendly } from './errors.ts'

// Real texts from chats and background jobs (Nov 2026).
test('lapsed Claude sign-ins become a claude-login blocker', () => {
  for (const t of [
    'Failed to authenticate: OAuth session expired and could not be refreshed', // 302 chat failures in 2 days, matched nothing before
    'Not logged in · Please run /login',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
    'Invalid API key · Please run /login',
  ]) assert.equal(blockerFor(t)?.kind, 'claude-login', t)
})

test('other connections get their own fix', () => {
  assert.equal(blockerFor('Codex is signed out (codex login)')?.kind, 'codex-login')
  const m = blockerFor('The Slack MCP server (plugin:slack:slack) needs authorization')
  assert.equal(m?.kind, 'mcp-auth'); assert.equal(m?.server, 'plugin:slack:slack')
  assert.equal(blockerFor('You are not logged into any GitHub hosts. To log in, run: gh auth login')?.kind, 'gh-login')
  assert.equal(blockerFor('No PostHog personal API key')?.kind, 'posthog-key')
  assert.equal(blockerFor('spawn claude ENOENT')?.kind, 'claude-missing')
})

test('network blips, caps and prose are not blockers', () => {
  for (const t of [
    "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
    'API Error: Your computer went to sleep mid-response. The response above may be incomplete.',
    "You've hit your limit · resets 5pm",
    'The analytics MCP is disconnected in this session, so I\'ll query the API through the browser instead.',
  ]) assert.equal(blockerFor(t), null, t)
  assert.equal(blockerInText('A long reply that explains how /login works. '.repeat(20)), null)
  // An agent's progress note quoting the error drew a sign-in button under it.
  assert.equal(blockerInText('Signed-out Claude prints "Not logged in · Please run /login". The app already matches that, so the text you saw comes from somewhere else.'), null)
  assert.equal(blockerInText('Not logged in · Please run /login')?.kind, 'claude-login')
})

test('background jobs read the OAuth expiry as a sign-in, not a generic failure', () => {
  const f = friendly(new Error('Failed to authenticate: OAuth session expired and could not be refreshed'), 'Organising folders')
  assert.equal(f.setup, true)
  assert.match(f.message, /isn't logged in/)
})

test('MCP servers are named by the server, not the plugin bundle', () => {
  assert.equal(serverLabel('plugin:slack:slack'), 'Slack')
  assert.equal(serverLabel('plugin:design:figma'), 'Figma')
  assert.equal(serverLabel('claude.ai Slack'), 'Slack')
})

test('links whose MCP server is disconnected get a reconnect card before you send', () => {
  const slack = 'see https://posthog.slack.com/archives/C123/p1700000000 please'
  const row = (name: string, status: string, kind = 'plugin', target = 'https://mcp.slack.com/mcp') => ({ name, status, kind, target })
  assert.deepEqual(linkBlockers(slack, undefined), [])
  assert.deepEqual(linkBlockers(slack, [row('plugin:slack:slack', 'connected')]), [])
  // Any connected server for the source is enough.
  assert.deepEqual(linkBlockers(slack, [row('plugin:slack:slack', 'failed'), row('claude.ai Slack', 'connected', 'claude.ai')]), [])
  const auth = linkBlockers(slack, [row('plugin:slack:slack', 'needs-auth')])
  assert.equal(auth.length, 1); assert.equal(auth[0].kind, 'mcp-auth'); assert.equal(auth[0].server, 'plugin:slack:slack')
  const down = linkBlockers(slack + ' and https://acme.slack.com/archives/C9', [row('plugin:slack:slack', 'failed')])
  assert.equal(down.length, 1); assert.equal(down[0].kind, 'mcp-down'); assert.match(down[0].title, /Slack is disconnected/)
  // claude.ai connectors needing auth reconnect on claude.ai, not with `claude mcp login`.
  assert.equal(linkBlockers(slack, [row('claude.ai Slack', 'needs-auth', 'claude.ai')])[0].kind, 'mcp-down')
  // No server for the source, or a link nothing special reads: no card.
  assert.deepEqual(linkBlockers(slack, [row('grafana', 'failed', 'local', 'npx mcp-grafana')]), [])
  assert.deepEqual(linkBlockers('https://github.com/a/b/pull/1', [row('plugin:slack:slack', 'failed')]), [])
  assert.equal(linkBlockers('https://linear.app/x/issue/ENG-1', [row('claude.ai Linear', 'failed', 'claude.ai')])[0].title, 'Linear is disconnected')
})
