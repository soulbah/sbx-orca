import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprint, matches } from '../../src/approval.mjs'

const fixture = `ENVIRONMENT
  Name:  sbxo-native-fixture
  File:  /synthetic/profile/server.yaml

SANDBOX
  + sbxo-native-fixture
      agent: shell

KITS
  + /synthetic/kits/orca-server

AGENT LAUNCH
  + entrypoint
      argv: "[\"/synthetic/kits/orca-server/orca-server-start\",\"-c\"]"
  + cmd
      argv: "[\"while :; do sleep 3600; done\"]"

  4 to add · 0 to change · 0 to destroy
  ○ not approved yet — applying asks once

`

function withSandboxName(plan, name) {
  return plan.replace(/^  Name:  [^\n]+$/m, `  Name:  ${name}`).replace(/^  \+ [^\n]+$/m, `  + ${name}`)
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sbx-approval-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('fingerprint hashes sanitized native plan and matches requested sandbox name', async (t) => {
  const dir = await setup(t)
  let planned
  const run = () => assert.fail('run should only pass through to sbx.plan')
  const sbx = {
    async plan(receivedRun, name, files) {
      assert.equal(receivedRun, run)
      assert.ok(Array.isArray(files) && files.length > 0)
      planned = name
      return withSandboxName(fixture, name)
    }
  }

  const result = await fingerprint(run, sbx, dir, [])
  assert.equal(result.plan, withSandboxName(fixture, planned))
  assert.match(result.profileHash, /^[a-f0-9]{64}$/)
  assert.match(result.approvalHash, /^[a-f0-9]{64}$/)
  assert.ok(result.files.length > 0)

  const requestedName = 'sbxo-target-01'
  const targetPlan = withSandboxName(result.plan, requestedName)
  assert.equal(matches(targetPlan, requestedName, result.profileHash, result.approvalHash), true)
  assert.equal(matches(targetPlan, 'sbxo-other-01', result.profileHash, result.approvalHash), false)
  assert.equal(matches(targetPlan, requestedName, 'f'.repeat(64), result.approvalHash), false)
})

test('matches rejects native plan drift outside the two identity values', async (t) => {
  const dir = await setup(t)
  const sbx = {
    async plan(_run, name) {
      return withSandboxName(fixture, name)
    }
  }
  const result = await fingerprint(() => {}, sbx, dir, [])
  const requestedName = 'sbxo-target-02'
  const targetPlan = withSandboxName(result.plan, requestedName)

  assert.equal(
    matches(
      targetPlan.replace('agent: shell', 'agent: changed'),
      requestedName,
      result.profileHash,
      result.approvalHash
    ),
    false
  )
  assert.equal(
    matches(
      targetPlan.replace('not approved yet', 'already approved'),
      requestedName,
      result.profileHash,
      result.approvalHash
    ),
    false
  )
  assert.equal(matches(targetPlan, requestedName, result.profileHash, '0'.repeat(64)), false)
})

test('fingerprint and matches fail closed on unknown identity shapes', async (t) => {
  const dir = await setup(t)
  const sbx = {
    async plan(_run, name) {
      return withSandboxName(fixture, name).replace(/^SANDBOX$/m, 'NATIVE SANDBOX')
    }
  }
  await assert.rejects(
    fingerprint(() => {}, sbx, dir, []),
    /unsupported_plan/
  )

  const profileHash = 'a'.repeat(64)
  const approvalHash = 'b'.repeat(64)
  const validPlan = withSandboxName(fixture, 'sbxo-target-03')
  assert.equal(
    matches(
      validPlan.replace(/^  \+ [^\n]+$/m, '  + other-name'),
      'sbxo-target-03',
      profileHash,
      approvalHash
    ),
    false
  )
  assert.equal(
    matches(
      validPlan.replace(/^  Name:  [^\n]+$/m, '  Name:  unknown name'),
      'sbxo-target-03',
      profileHash,
      approvalHash
    ),
    false
  )
  assert.equal(matches(validPlan, 'invalid name', profileHash, approvalHash), false)
  assert.equal(matches('unknown plan', 'sbxo-target-03', profileHash, approvalHash), false)
})

test('identity normalization changes only observed ENVIRONMENT Name and SANDBOX value', async (t) => {
  const dir = await setup(t)
  const sbx = {
    async plan(_run, name) {
      return withSandboxName(fixture, name).replace('/synthetic/kits/orca-server', `/synthetic/kits/${name}`)
    }
  }
  const result = await fingerprint(() => {}, sbx, dir, [])
  const targetName = 'sbxo-target-04'
  const targetPlan = withSandboxName(result.plan, targetName).replace(
    `/synthetic/kits/${result.plan.match(/^  \+ \/synthetic\/kits\/([^\n]+)$/m)?.[1]}`,
    '/synthetic/kits/other-name'
  )

  assert.equal(matches(targetPlan, targetName, result.profileHash, result.approvalHash), false)
})

test('native multi-file layout preserves leading newline and column padding', async (t) => {
  const dir = await setup(t)
  const render = (name) =>
    '\n' + withSandboxName(fixture, name).replace('Name:  ', 'Name:   ').replace('File:  ', 'Files:  ')
  const current = await fingerprint(() => {}, { plan: async (_, name) => render(name) }, dir, [])
  assert.equal(matches(render('new-name'), 'new-name', current.profileHash, current.approvalHash), true)
  assert.equal(
    matches(render('new-name').trimStart(), 'new-name', current.profileHash, current.approvalHash),
    false
  )
})
