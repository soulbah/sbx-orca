import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { Engine } from '../../src/engine.mjs'
import { listen } from '../../src/bridge.mjs'
import { profile, privateDir } from '../../src/host.mjs'

const git = { url: 'https://example.org/a.git', commit: 'a'.repeat(40) }
async function setup(t, owner = 'mission') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sbx-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = { records: new Map(), reviews: 0, creates: 0, restarts: 0 }
  const store = {
    async withLock(callback) {
      return callback()
    },
    async read(id) {
      return structuredClone(state.records.get(id))
    },
    async write(st) {
      state.records.set(st.instanceId, structuredClone(st))
    }
  }
  const engine = new Engine({
    dir,
    store,
    run: () => assert.fail(),
    review: async (id, plan) => {
      state.reviews++
      assert.ok(plan.endsWith('preview'))
    },
    sbx: {
      async inspect() {
        return state.native ?? null
      },
      async plan() {
        return 'preview'
      },
      async create(run, name, files, plan) {
        assert.equal(plan, 'preview')
        state.creates++
        state.native = { name, id: 'sandbox-1', state: 'running', sessions: 0, detached: true }
        return state.native.id
      },
      async restart() {
        state.restarts++
        state.native.state = 'running'
      }
    },
    workspace: {
      async gitContext() {
        return git
      },
      async prepareRoot() {
        return '/remote'
      }
    },
    transport: {
      async connect() {
        return {
          runtimeId: state.runtime || 'runtime',
          installationId: 'server',
          environmentId: 'env',
          workspaceSelector: 'selector',
          pairingCode: 'test-only'
        }
      },
      async verifyMission() {
        state.checked = true
      }
    }
  })
  const execute = (action = 'ensure') => engine.execute({ action, instanceId: 'example', owner }, [])
  return { state, engine, execute, dir }
}

test('Mission prompts once, checks status and requires explicit restart', async (t) => {
  const { state, execute } = await setup(t)
  await execute()
  await execute()
  assert.equal(state.creates, 1)
  assert.equal(state.reviews, 1)
  await execute('status')
  assert.equal(state.checked, true)
  state.native.state = 'stopped'
  await assert.rejects(execute(), /stopped/)
  assert.equal(state.restarts, 0)
  state.runtime = 'new-runtime'
  assert.equal((await execute('resume')).runtimeId, 'new-runtime')
  assert.equal(state.restarts, 1)
  state.native.id = 'different'
  await assert.rejects(execute(), /identity_conflict/)
})

test('interrupted creation is journaled and cannot adopt another sandbox', async (t) => {
  const { engine, execute, state } = await setup(t)
  engine.sbx.create = async () => {
    throw Error('uncertain')
  }
  await assert.rejects(execute(), /uncertain/)
  assert.equal(state.records.get('example').phase, 'degraded')
  await assert.rejects(execute(), /recovery_required/)
  assert.equal(state.reviews, 1)
})

test('Workspace returns transient pairing only and rejects Git drift', async (t) => {
  const { state, execute, engine } = await setup(t, 'recipe')
  assert.equal((await execute('create')).pairingCode, 'test-only')
  assert.ok(!JSON.stringify([...state.records.values()]).includes('test-only'))
  engine.workspace.gitContext = async () => ({ ...git, commit: 'b'.repeat(40) })
  await assert.rejects(execute('create'), /identity_conflict/)
})

test('modified kit and unapproved changes fail before creation', async (t) => {
  const { dir, execute, engine, state } = await setup(t)
  const { files } = await profile(dir, [])
  engine.review = () => writeFile(files.at(-1), 'changed')
  await assert.rejects(execute(), /modified_kit/)
  assert.equal(state.creates, 0)
})

test('real Recipe shell uses private Unix socket, validates lifecycle and rejects concurrent worker', async (t) => {
  const { dir } = await setup(t)
  await privateDir(join(dir, '.sbx-orca'))
  const calls = []
  const close = await listen(join(dir, '.sbx-orca'), async (request) => {
    calls.push(request)
    return { sandboxId: 'sandbox-1', projectRoot: '/remote', pairingCode: 'transient' }
  })
  t.after(close)
  await assert.rejects(
    listen(join(dir, '.sbx-orca'), () => {}),
    /worker_already_active/
  )
  const recipe = JSON.parse(await readFile(new URL('../../recipes/docker-sandbox.json', import.meta.url)))
  function invoke(action, input = '') {
    return new Promise((resolve, reject) => {
      const child = execFile(
        '/bin/sh',
        ['-c', recipe[action]],
        {
          env: {
            HOME: dir,
            ORCA_VM_INSTANCE_ID: 'a-b',
            ORCA_REPO_PATH: '/work path',
            ORCA_REPO_URL: git.url,
            ORCA_REPO_REF_HEAD: git.commit
          }
        },
        (err, out) => (err ? reject(err) : resolve(JSON.parse(out)))
      )
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    })
  }
  assert.deepEqual(await invoke('create'), {
    schemaVersion: 1,
    pairingCode: 'transient',
    projectRoot: '/remote',
    userData: { sandboxId: 'sandbox-1' }
  })
  assert.equal(calls[0].hints.path, '/work path')
  await invoke('resume', '{"instanceId":"a-b"}')
  for (const payload of ['{}', '{"instanceId":"c"}', '{"instanceId":"c","instanceId":"a-b"}'])
    await assert.rejects(invoke('resume', payload))
  for (const action of ['destroy', 'suspend']) await assert.rejects(invoke(action, '{"instanceId":"a-b"}'))
  assert.equal(calls.length, 2)
})
