import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { create, inspect, plan, remove, restart, suspend } from '../../src/sbx.mjs'

const id = '123e4567-e89b-12d3-a456-426614174000'

async function nativeFile(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sbx-native-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'environment.yaml')
  await writeFile(file, 'schemaVersion: "1"\nagent: shell\n', { mode: 0o600 })
  return [await realpath(file)]
}

function planText(name, approval = 'needed', extra = '') {
  const status =
    approval === 'approved'
      ? '  ✓ already approved — applying 4 changes'
      : '  ○ not approved yet — applying 4 changes'
  return `ENVIRONMENT\n  Name:  ${name}\n\nSANDBOX\n  + ${name}\n${extra}${status}\n`
}

function listRow(name, sandboxId = id, state = 'running', detached) {
  const row = { id: sandboxId, name, status: state }
  if (detached !== undefined) row.detached = detached
  return JSON.stringify([row])
}

function inspection(name, sandboxId = id, state = 'running', detached) {
  const row = {
    name,
    id: sandboxId,
    state,
    working_dir: '',
    host_mounts: [],
    runtime_mounts: [],
    sessions: 0
  }
  if (detached !== undefined) row.detached = detached
  return JSON.stringify(row)
}

function scripted(responses) {
  const queue = [...responses]
  const calls = []
  const run = async (tool, args, options) => {
    calls.push({ tool, args: [...args], options })
    if (queue.length === 0) throw new Error('synthetic response queue exhausted')
    const response = queue.shift()
    if (response instanceof Error) throw response
    return response
  }
  return { run, calls, remaining: () => queue.length }
}

function category(categoryName) {
  return (error) => error instanceof Error && error.message === categoryName
}

test('inspect cross-checks exact ID, state, and optional detached flag', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-inspect'
  const fixture = scripted([listRow(name), inspection(name), listRow(name)])
  const result = await inspect(fixture.run, name)
  assert.deepEqual(result, { id, name, state: 'running', sessions: 0, detached: false })
  assert.deepEqual(
    fixture.calls.map((call) => call.args.slice(0, 3)),
    [
      ['--no-input', 'ls', '--json'],
      ['--no-input', 'inspect', name],
      ['--no-input', 'ls', '--json']
    ]
  )
  assert.equal(fixture.remaining(), 0)
  assert.equal(files.length, 1)
})

test('inspect rejects missing fields, duplicate names, and identity drift', async () => {
  const name = 'mission-inspect'
  const duplicate = scripted([
    JSON.stringify([
      { id, name, status: 'running' },
      { id: '123e4567-e89b-12d3-a456-426614174001', name, status: 'running' }
    ])
  ])
  await assert.rejects(inspect(duplicate.run, name), category('identity_conflict'))

  const missingMounts = JSON.stringify({
    name,
    id,
    state: 'running',
    working_dir: '',
    host_mounts: [],
    sessions: 0
  })
  await assert.rejects(inspect(scripted([listRow(name), missingMounts]).run, name), category('unsupported'))

  const drift = scripted([
    listRow(name),
    inspection(name, id),
    listRow(name, '123e4567-e89b-12d3-a456-426614174001')
  ])
  await assert.rejects(inspect(drift.run, name), category('identity_conflict'))
})

test('inspect returns null only for successful exact-name absence', async () => {
  assert.equal(await inspect(scripted(['[]']).run, 'mission-absent'), null)
  await assert.rejects(
    inspect(scripted([new Error('private daemon detail')]).run, 'mission-absent'),
    category('command_failed')
  )
  await assert.rejects(inspect(scripted(['not json']).run, 'mission-absent'), category('command_failed'))
  await assert.rejects(
    inspect(scripted([listRow('mission-absent'), new Error('raw CLI error')]).run, 'mission-absent'),
    category('command_failed')
  )
})

test('plan compares full and skipped output while separating exact approval marker', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-plan'
  const full = planText(name, 'needed')
  const skipped = planText(name, 'approved')
  const fixture = scripted([full, skipped])
  assert.equal(await plan(fixture.run, name, files), full)
  assert.deepEqual(
    fixture.calls.map((call) => call.args),
    [
      ['--no-input', 'env', 'plan', '--name', name, ...files],
      ['--no-input', 'env', 'plan', '--skip-host-commands', '--name', name, ...files]
    ]
  )

  const hostCommand = scripted([
    planText(name, 'needed'),
    planText(name, 'needed', 'Host command: echo synthetic\n')
  ])
  await assert.rejects(plan(hostCommand.run, name, files), category('host_commands'))
})

test('create requires raw reviewed plan, then uses force only for create-only command', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-create'
  const reviewed = planText(name, 'needed')
  const current = planText(name, 'needed')
  const fixture = scripted([
    current,
    current,
    '[]',
    `✓ Created sandbox ${name}\n`,
    listRow(name, id, 'running', false),
    inspection(name, id, 'running', false),
    listRow(name, id, 'running', false),
    'started detached',
    listRow(name, id, 'running', true),
    inspection(name, id, 'running', true),
    listRow(name, id, 'running', true)
  ])
  assert.equal(await create(fixture.run, name, files, reviewed), id)
  const createCall = fixture.calls.find((call) => call.args.includes('create'))
  const runCall = fixture.calls.find((call) => call.args.includes('run'))
  assert.deepEqual(createCall.args, [
    '--no-input',
    'env',
    'create',
    '--force',
    '--skip-host-commands',
    '--name',
    name,
    ...files
  ])
  assert.deepEqual(runCall.args, ['--no-input', 'run', '--detach', '--name', name])
  assert.equal(runCall.args.includes('--force'), false)
  assert.equal(fixture.remaining(), 0)
})

test('create calls onCreated after identity proof and before native reattach', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-create-callback'
  const reviewed = planText(name, 'needed')
  const fixture = scripted([
    reviewed,
    reviewed,
    '[]',
    `✓ Created sandbox ${name}\n`,
    listRow(name),
    inspection(name),
    listRow(name)
  ])
  let callbackId
  await assert.rejects(
    create(fixture.run, name, files, reviewed, async (createdId) => {
      callbackId = createdId
      throw new Error('synthetic store write failure')
    }),
    category('uncertain')
  )
  assert.equal(callbackId, id)
  assert.equal(
    fixture.calls.some((call) => call.args[1] === 'run'),
    false
  )
  assert.equal(fixture.calls.length, 7)
})

test('onCreated preserves ID when native reattach fails', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-create-reattach-error'
  const reviewed = planText(name, 'needed')
  const fixture = scripted([
    reviewed,
    reviewed,
    '[]',
    `✓ Created sandbox ${name}\n`,
    listRow(name),
    inspection(name),
    listRow(name),
    new Error('synthetic reattach failure')
  ])
  const saved = []
  await assert.rejects(
    create(fixture.run, name, files, reviewed, async (createdId) => {
      saved.push(createdId)
    }),
    category('uncertain')
  )
  assert.deepEqual(saved, [id])
  assert.equal(fixture.calls.at(-1).args[1], 'run')
  assert.equal(fixture.calls.length, 8)
})

test('create rejects reviewed-plan drift and occupied name before mutation', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-create-check'
  const reviewed = planText(name, 'needed', 'Permission: /private/approved\n')
  const drift = scripted([
    planText(name, 'needed', 'Permission: /private/changed\n'),
    planText(name, 'needed', 'Permission: /private/changed\n')
  ])
  await assert.rejects(create(drift.run, name, files, reviewed), category('plan_mismatch'))
  assert.equal(drift.calls.length, 2)

  const occupied = scripted([reviewed, reviewed, listRow(name), inspection(name), listRow(name)])
  await assert.rejects(create(occupied.run, name, files, reviewed), category('name_conflict'))
  assert.equal(occupied.calls.length, 5)
})

test('create never looks up an ambiguous name after create command failure', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-create-uncertain'
  const reviewed = planText(name, 'needed')
  const fixture = scripted([reviewed, reviewed, '[]', new Error('raw command failure')])
  await assert.rejects(create(fixture.run, name, files, reviewed), category('uncertain'))
  assert.equal(fixture.calls.length, 4)
})

test('restart starts only the exact stopped ID and verifies detached running state', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-restart'
  const st = {
    instanceId: 'synthetic-instance',
    owner: 'mission',
    sandboxName: name,
    sandboxId: id,
    serverPort: 39817,
    projectRoot: '/synthetic/mission',
    runtimeId: 'runtime-synthetic',
    installationId: 'installation-synthetic',
    environmentId: 'environment-synthetic',
    workspaceSelector: 'workspace-synthetic',
    git: { url: '', commit: '' }
  }
  const stopped = [
    listRow(name, id, 'stopped'),
    inspection(name, id, 'stopped'),
    listRow(name, id, 'stopped')
  ]
  const running = [
    listRow(name, id, 'running', true),
    inspection(name, id, 'running', true),
    listRow(name, id, 'running', true)
  ]
  const text = planText(name)
  const fixture = scripted([...stopped, text, text, 'started', ...running])
  assert.deepEqual(await restart(fixture.run, st, files), {
    id,
    name,
    state: 'running',
    sessions: 0,
    detached: true
  })
  const runCall = fixture.calls.find((call) => call.args.includes('run'))
  assert.deepEqual(runCall.args, ['--no-input', 'run', '--detach', '--name', name])
  assert.equal(runCall.args.includes('--force'), false)

  const wrongID = scripted(stopped)
  await assert.rejects(
    restart(wrongID.run, { ...st, sandboxId: 'different-id' }, files),
    category('identity_conflict')
  )
  assert.equal(wrongID.calls.length, 3)
})

test('suspend stops only the exact running ID with zero sessions and verifies stopped state', async () => {
  const name = 'mission-suspend'
  const st = { sandboxName: name, sandboxId: id }
  const fixture = scripted([
    listRow(name),
    inspection(name),
    listRow(name),
    'stopped',
    listRow(name, id, 'stopped'),
    inspection(name, id, 'stopped'),
    listRow(name, id, 'stopped')
  ])

  assert.deepEqual(await suspend(fixture.run, st), {
    id,
    name,
    state: 'stopped',
    sessions: 0,
    detached: false
  })
  assert.deepEqual(fixture.calls[3].args, ['--no-input', 'stop', name])
  assert.equal(fixture.remaining(), 0)
})

test('suspend rejects identity or session conflicts before native stop', async () => {
  const name = 'mission-suspend-check'
  const foreignId = '123e4567-e89b-12d3-a456-426614174001'
  const wrongId = scripted([
    listRow(name, foreignId),
    inspection(name, foreignId),
    listRow(name, foreignId)
  ])
  await assert.rejects(
    suspend(wrongId.run, { sandboxName: name, sandboxId: id }),
    category('identity_conflict')
  )
  assert.equal(wrongId.calls.length, 3)

  const activeInfo = JSON.parse(inspection(name))
  activeInfo.sessions = 1
  const active = scripted([listRow(name), JSON.stringify(activeInfo), listRow(name)])
  await assert.rejects(
    suspend(active.run, { sandboxName: name, sandboxId: id }),
    category('state_conflict')
  )
  assert.equal(active.calls.length, 3)
})

test('suspend leaves an already stopped exact sandbox unchanged', async () => {
  const name = 'mission-suspend-idempotent'
  const fixture = scripted([
    listRow(name, id, 'stopped'),
    inspection(name, id, 'stopped'),
    listRow(name, id, 'stopped')
  ])
  assert.deepEqual(await suspend(fixture.run, { sandboxName: name, sandboxId: id }), {
    id,
    name,
    state: 'stopped',
    sessions: 0,
    detached: false
  })
  assert.equal(fixture.calls.length, 3)
})

test('remove requires explicit valid files and exact stopped identity, then verifies absence', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-remove'
  const st = { sandboxName: name, sandboxId: id }
  const fixture = scripted([
    listRow(name, id, 'stopped'),
    inspection(name, id, 'stopped'),
    listRow(name, id, 'stopped'),
    'removed',
    '[]'
  ])

  assert.equal(await remove(fixture.run, st, files), true)
  assert.deepEqual(fixture.calls[3].args, [
    '--no-input',
    'env',
    'rm',
    '--force',
    '--skip-host-commands',
    '--name',
    name,
    ...files
  ])
  assert.deepEqual(fixture.calls[4].args, ['--no-input', 'ls', '--json'])
  assert.equal(fixture.remaining(), 0)
})

test('remove rejects missing files, foreign IDs, running state, and active sessions before deletion', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-remove-check'

  const missingFiles = scripted([])
  await assert.rejects(remove(missingFiles.run, { sandboxName: name, sandboxId: id }, []), category('invalid_input'))
  assert.equal(missingFiles.calls.length, 0)

  const foreignId = '123e4567-e89b-12d3-a456-426614174001'
  const foreign = scripted([
    listRow(name, foreignId, 'stopped'),
    inspection(name, foreignId, 'stopped'),
    listRow(name, foreignId, 'stopped')
  ])
  await assert.rejects(
    remove(foreign.run, { sandboxName: name, sandboxId: id }, files),
    category('identity_conflict')
  )
  assert.equal(foreign.calls.length, 3)

  for (const [state, sessions] of [['running', 0], ['stopped', 1]]) {
    const detail = JSON.parse(inspection(name, id, state))
    detail.sessions = sessions
    const blocked = scripted([
      listRow(name, id, state),
      JSON.stringify(detail),
      listRow(name, id, state)
    ])
    await assert.rejects(
      remove(blocked.run, { sandboxName: name, sandboxId: id }, files),
      category('state_conflict')
    )
    assert.equal(blocked.calls.length, 3)
  }
})

test('remove reports uncertainty when exact name remains after native removal', async (t) => {
  const files = await nativeFile(t)
  const name = 'mission-remove-uncertain'
  const fixture = scripted([
    listRow(name, id, 'stopped'),
    inspection(name, id, 'stopped'),
    listRow(name, id, 'stopped'),
    'removed',
    listRow(name, id, 'stopped'),
    inspection(name, id, 'stopped'),
    listRow(name, id, 'stopped')
  ])
  await assert.rejects(remove(fixture.run, { sandboxName: name, sandboxId: id }, files), category('uncertain'))
  assert.equal(fixture.calls[3].args[2], 'rm')
  assert.equal(fixture.remaining(), 0)
})
