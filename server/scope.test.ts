import { test } from 'node:test'
import assert from 'node:assert/strict'
import { run, get } from './db.ts'
import { watched } from './shepherdstore.ts'
import './needsstore.ts'
import { orgsOwnedElsewhere } from './profile.ts'
import { settings } from './settings.ts'
import { excludedOrgs, inScope, keyInScope, orgOf, purgeOutOfScope, scopeQuery, scoutsOn } from './scope.ts'

test('no exclusions leaves queries and scouts alone', () => {
  settings.github = { excludeOrgs: [], scouts: true }
  assert.equal(scopeQuery('is:pr author:@me'), 'is:pr author:@me')
  assert.ok(inScope('https://github.com/PostHog/posthog/pull/1'))
  assert.ok(scoutsOn())
})

test('excluded org is dropped from searches, urls and leftover rows', () => {
  settings.github = { excludeOrgs: ['PostHog'], scouts: false }
  assert.deepEqual(excludedOrgs(), ['posthog'])
  assert.equal(scopeQuery('is:pr author:@me'), 'is:pr author:@me -org:posthog')
  assert.equal(orgOf('https://github.com/PostHog/posthog/pull/1'), 'posthog')
  assert.ok(!inScope('https://github.com/PostHog/posthog/pull/1'))
  assert.ok(!inScope('PostHog/charts'))
  assert.ok(inScope('https://github.com/DanielVisca/app/pull/2'))
  assert.ok(!scoutsOn())
  assert.ok(!keyInScope('pr:PostHog/charts#3'))
  assert.ok(keyInScope('chat:abc'))
  run(`insert or replace into prs (url, repo, number, title, authored, state) values ('https://github.com/PostHog/posthog/pull/1','PostHog/posthog',1,'t',1,'OPEN'), ('https://github.com/DanielVisca/app/pull/2','DanielVisca/app',2,'t',1,'OPEN')`)
  run(`insert or replace into shepherd_watch (url, enabled, source, created_at) values ('https://github.com/PostHog/posthog/pull/1', 1, 'auto', 0)`)
  purgeOutOfScope()
  assert.equal(get<any>(`select count(*) n from prs where authored = 1 and url like '%PostHog%'`).n, 0)
  assert.equal(get<any>(`select count(*) n from shepherd_watch where enabled = 1 and url like '%PostHog%'`).n, 0)
  assert.equal(get<any>(`select count(*) n from prs where url like '%DanielVisca%'`).n, 1)
  assert.equal(get<any>(`select count(*) n from shepherd_watch where url like '%PostHog%'`).n, 1, 'history is kept')
  assert.ok(!watched().some(w => /PostHog/.test(w.url)))
})

test('a profile leaves alone what another owns, and keeps declared overlaps', () => {
  const p = (id: string, orgs: string[]) => ({ id, owns: { orgs } }) as any
  const ps = [p('work', ['PostHog', 'Shared']), p('personal', ['DanielVisca', 'shared'])]
  assert.deepEqual(orgsOwnedElsewhere(ps, 'personal'), ['posthog'])
  assert.deepEqual(orgsOwnedElsewhere(ps, 'work'), ['danielvisca'])
})
