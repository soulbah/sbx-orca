import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../../src/store.mjs'

const baseDirectory = realpathSync(tmpdir())
const moduleURL = new URL('../../src/store.mjs', import.meta.url).href

async function fixture(t) {
  const root = await mkdtemp(join(baseDirectory, 'sbx-store-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'state')
  return { root, dir, store: new Store(dir) }
}

function record(instanceId = 'instance-1') {
  return {
    instanceId,
    owner: 'mission',
    phase: 'ready',
    profileHash: 'a'.repeat(64),
    sandboxName: 'sbxo-example',
    serverPort: 39817,
    sandboxId: 'sandbox-1',
    projectRoot: '/home/agent/.sbx-orca/mission',
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:123e4567-e89b-12d3-a456-426614174000::/home/agent/.sbx-orca/mission'
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function waitForOutput(child, expected, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('child process timed out')), timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes(expected)) {
        clearTimeout(timer)
        resolve(output)
      }
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      if (!output.includes(expected)) {
        clearTimeout(timer)
        reject(new Error(`child exited before expected output (${code})`))
      }
    })
  })
}

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
}

test('constructor creates an absolute private directory and rejects unsafe paths', async (t) => {
  const { root, dir } = await fixture(t)
  const stats = await lstat(dir)
  assert.equal(stats.mode & 0o777, 0o700)
  assert.throws(() => new Store('relative-state'), { code: 'ERR_STORE_UNSAFE_PATH' })

  const target = join(root, 'target')
  await mkdir(target, { mode: 0o700 })
  const link = join(root, 'state-link')
  await symlink(target, link)
  assert.throws(() => new Store(link), { code: 'ERR_STORE_UNSAFE_PATH' })

  const broad = join(root, 'broad')
  await mkdir(broad, { mode: 0o755 })
  await chmod(broad, 0o755)
  assert.throws(() => new Store(broad), { code: 'ERR_STORE_UNSAFE_PATH' })
})

test('read, write, and list round-trip mission and recipe records under lock', async (t) => {
  const { store } = await fixture(t)
  const mission = record('mission-1')
  const recipe = {
    instanceId: 'recipe-1',
    owner: 'recipe',
    phase: 'ready',
    profileHash: 'b'.repeat(64),
    sandboxName: 'sbxo-recipe',
    serverPort: 39818,
    sandboxId: 'sandbox-2',
    projectRoot: '/home/agent/.sbx-orca/orca-project',
    runtimeId: 'runtime-2',
    installationId: 'installation-2',
    environmentId: 'environment-2',
    workspaceSelector: 'id:123e4567-e89b-12d3-a456-426614174000::/home/agent/.sbx-orca/orca-project',
    git: { url: 'https://example.invalid/repo.git', commit: 'c'.repeat(40) }
  }

  await store.withLock(async () => {
    assert.equal(await store.read(mission.instanceId), null)
    assert.deepEqual(await store.write(mission), mission)
    assert.deepEqual(await store.read(mission.instanceId), mission)
    await store.write(recipe)
    assert.deepEqual(await store.read(recipe.instanceId), recipe)
    assert.deepEqual(await store.list(), [mission, recipe])
    for (const phase of [
      'creating',
      'connecting',
      'restarting',
      'suspending',
      'suspended',
      'deleting',
      'deleted',
      'provisioning',
      'ready',
      'degraded'
    ]) {
      const transitional = { ...mission, instanceId: `phase-${phase}`, phase }
      await store.write(transitional)
      assert.deepEqual(await store.read(transitional.instanceId), transitional)
    }
  })
})

test('optional fields round-trip with bounds while omitted legacy fields stay absent', async (t) => {
  const { store } = await fixture(t)
  const legacy = {
    instanceId: 'legacy-1',
    owner: 'mission',
    phase: 'ready',
    profileHash: 'a'.repeat(64),
    sandboxName: 'sbxo-legacy',
    serverPort: 39817
  }
  const extended = {
    ...record('extended-1'),
    files: Array.from({ length: 31 }, (_, index) => `/${String(index).padStart(2, '0')}${'x'.repeat(4093)}`),
    automated: false,
    approvalHash: 'b'.repeat(64)
  }
  const emptyFiles = { ...record('empty-files'), files: [] }

  await store.withLock(async () => {
    assert.deepEqual(await store.write(legacy), legacy)
    assert.deepEqual(await store.read(legacy.instanceId), legacy)
    assert.deepEqual(await store.write(extended), extended)
    assert.deepEqual(await store.read(extended.instanceId), extended)
    const emptyBindings = { ...record('empty-bindings'), environmentId: '', workspaceSelector: '' }
    assert.deepEqual(await store.write(emptyBindings), emptyBindings)
    assert.deepEqual(await store.read(emptyBindings.instanceId), emptyBindings)
    assert.deepEqual(await store.write(emptyFiles), emptyFiles)
    assert.deepEqual(await store.read(emptyFiles.instanceId), emptyFiles)
  })
})

test('store access requires lock and rejects invalid identities and records', async (t) => {
  const { store } = await fixture(t)
  await assert.rejects(store.read('instance-1'), { code: 'ERR_STORE_LOCK_REQUIRED' })
  await store.withLock(async () => {
    await assert.rejects(store.read('../outside'), { code: 'ERR_STORE_ID' })
    const invalid = [
      { ...record(), unknown: 'secret' },
      { ...record(), owner: 'other' },
      { ...record(), phase: 'unknown' },
      { ...record(), profileHash: 'not-a-hash' },
      { ...record(), sandboxName: '../sandbox' },
      { ...record(), serverPort: 39817.5 },
      { ...record(), workspaceSelector: 'id:repo-1::/home/../escape' },
      { ...record(), files: 'not-an-array' },
      { ...record(), files: Array.from({ length: 32 }, (_, index) => `/tmp/file-${index}`) },
      { ...record(), files: ['/tmp/duplicate', '/tmp/duplicate'] },
      { ...record(), files: ['relative.yaml'] },
      { ...record(), files: [''] },
      { ...record(), files: [`/${'x'.repeat(4096)}`] },
      { ...record(), automated: 'false' },
      { ...record(), approvalHash: 'not-a-hash' },
      { ...record(), git: { url: 'https://user:password@example.invalid/repo.git', commit: 'd'.repeat(40) } },
      { ...record(), pairingCode: 'synthetic-secret' }
    ]
    for (const value of invalid) await assert.rejects(store.write(value), { code: 'ERR_STORE_RECORD' })
    await assert.rejects(store.write({ ...record(), instanceId: 'bad/id' }), { code: 'ERR_STORE_RECORD' })
  })
})

test('store rejects symlink and malformed record files', async (t) => {
  const { root, store, dir } = await fixture(t)
  const statePath = join(dir, `state-${createHash('sha256').update('instance-1').digest('hex')}.json`)
  const external = join(root, 'external.json')
  await writeFile(external, JSON.stringify(record()) + '\n', { mode: 0o600 })
  await store.withLock(async () => {
    await symlink(external, statePath)
    await assert.rejects(store.read('instance-1'), { code: 'ERR_STORE_UNSAFE_FILE' })
    await rm(statePath)
    await writeFile(statePath, `{"instanceId":"instance-1","instanceId":"instance-1"}\n`, { mode: 0o600 })
    await assert.rejects(store.read('instance-1'), { code: 'ERR_STORE_CORRUPT' })
    await assert.rejects(store.write(record()), { code: 'ERR_STORE_CORRUPT' })
  })
})

test('store refuses a symlink lock path', async (t) => {
  const { root, dir, store } = await fixture(t)
  const target = join(root, 'lock-target')
  await mkdir(target, { mode: 0o700 })
  await symlink(target, join(dir, '.lock'))
  await assert.rejects(
    store.withLock(async () => {}),
    { code: 'ERR_STORE_LOCK' }
  )
})

test('independent Store objects serialize callbacks in one process', async (t) => {
  const { dir, store } = await fixture(t)
  const second = new Store(dir)
  let active = 0
  let maximum = 0
  const run = (instance, duration) =>
    instance.withLock(async () => {
      active++
      maximum = Math.max(maximum, active)
      await wait(duration)
      active--
    })
  await Promise.all([run(store, 60), run(second, 20)])
  assert.equal(maximum, 1)
})

test('lock contention times out within requested bound', async (t) => {
  const { store } = await fixture(t)
  let release
  const held = store.withLock(
    () =>
      new Promise((resolve) => {
        release = resolve
      })
  )
  while (!release) await wait(1)
  const started = Date.now()
  await assert.rejects(
    store.withLock(async () => {}, { timeoutMs: 40 }),
    { code: 'ERR_STORE_LOCK_TIMEOUT' }
  )
  assert.ok(Date.now() - started < 1000)
  release()
  await held
})

test('lock serializes across processes', async (t) => {
  const { dir, store } = await fixture(t)
  let release
  const held = store.withLock(
    () =>
      new Promise((resolve) => {
        release = resolve
      })
  )
  while (!release) await wait(1)
  const source = `import {Store} from ${JSON.stringify(moduleURL)};const s=new Store(${JSON.stringify(dir)});await s.withLock(async()=>{process.stdout.write('entered\\n')})`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const entered = waitForOutput(child, 'entered')
  const exited = waitForExit(child)
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    output += chunk
  })
  await wait(80)
  assert.equal(output, '')
  release()
  await held
  await entered
  assert.deepEqual(await exited, { code: 0, signal: null })
})

test('dead process lock recovers after owner crash', async (t) => {
  const { dir, store } = await fixture(t)
  const source = `import {Store} from ${JSON.stringify(moduleURL)};const s=new Store(${JSON.stringify(dir)});await s.withLock(async()=>{process.stdout.write('locked\\n');await new Promise(()=>{})})`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  await waitForOutput(child, 'locked')
  const exited = waitForExit(child)
  child.kill('SIGKILL')
  assert.deepEqual(await exited, { code: null, signal: 'SIGKILL' })
  let recovered = false
  await store.withLock(async () => {
    recovered = true
  })
  assert.equal(recovered, true)
})
