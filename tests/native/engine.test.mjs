import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { Engine, sandboxLabel } from '../../src/engine.mjs'
import { listen } from '../../src/bridge.mjs'
import { hash, profile, privateDir } from '../../src/host.mjs'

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
  await assert.rejects(invoke('destroy', JSON.stringify({ instanceId: 'a-b' })))
  await invoke('suspend', JSON.stringify({ instanceId: 'a-b' }))
  assert.equal(calls[2].action, 'suspend')
})

test('independent configurations survive default changes and stopped data needs explicit validation', async (t) => {
  const { engine, dir, state } = await setup(t)
  const one = join(dir, 'one.yaml'),
    two = join(dir, 'two.yaml')
  await writeFile(one, 'agent: shell')
  await writeFile(two, 'agent: shell\nenv:\n  LANG: C')
  const native = new Map()
  engine.sbx.inspect = async (_, name) => native.get(name) ?? null
  engine.sbx.create = async (_, name, files, plan, created) => {
    const id = 'id-' + name
    native.set(name, { id, name, state: 'running', sessions: 0, detached: true, source: files[0] })
    await created(id)
    return id
  }
  engine.sbx.suspend = async (_, st) => {
    native.get(st.sandboxName).state = 'stopped'
  }
  engine.sbx.restart = async (_, st, files) => {
    const row = native.get(st.sandboxName)
    assert.equal(files[0], row.source)
    row.state = 'running'
  }
  engine.sbx.remove = async (_, st) => {
    native.delete(st.sandboxName)
  }
  engine.transport.assertIdle = async () => {}
  engine.transport.unlink = async () => {}
  const request = (id, action, options = {}) =>
    engine.execute({ instanceId: id, owner: 'mission', action, ...options }, [two])
  const a = await request('first', 'ensure', { files: [one] })
  const b = await request('second', 'ensure')
  assert.deepEqual(a.files, [one])
  assert.deepEqual(b.files, [two])
  await assert.rejects(request('first', 'ensure', { files: [two] }), /identity_conflict/)
  const confirmed = { workValidated: true, confirmSandboxId: a.sandboxId }
  await assert.rejects(request('first', 'delete', confirmed), /retention_blocked/)
  native.get(a.sandboxName).sessions = 1
  await assert.rejects(request('first', 'suspend'), /active_sessions/)
  native.get(a.sandboxName).sessions = 0
  await request('first', 'suspend')
  await request('first', 'resume')
  await request('first', 'suspend')
  await assert.rejects(request('first', 'delete', { confirmSandboxId: a.sandboxId }), /retention_blocked/)
  await assert.rejects(
    request('first', 'delete', { ...confirmed, confirmSandboxId: b.sandboxId }),
    /retention_blocked/
  )
  assert.equal((await request('first', 'delete', confirmed)).phase, 'deleted')
  assert.equal((await request('first', 'delete', confirmed)).phase, 'deleted')
  assert.equal((await request('second', 'status')).phase, 'ready')
  assert.equal(native.size, 1)
  assert.equal(state.reviews, 2)
})

test('automatic creation needs an approved configuration and an exact plan', async (t) => {
  const { engine, state } = await setup(t)
  const request = { instanceId: 'test', owner: 'mission', bot: true, action: 'ensure' }
  await assert.rejects(engine.execute(request, []), /approval_required/)
  request.permitted = () => true
  request.approve = () => undefined
  await assert.rejects(engine.execute(request, []), /approval_required/)
  assert.equal(state.creates, 0)
  request.approve = () => 'a'.repeat(64)
  assert.equal((await engine.execute(request, [])).phase, 'ready')
  assert.equal(state.reviews, 0)
  request.permitted = () => false
  await assert.rejects(engine.execute(request, []), /approval_required/)
})

for (const owner of ['mission', 'recipe']) {
  test(`automatic ${owner} reuse and resume reject native plan drift before mutation`, async (t) => {
    const { engine, state } = await setup(t, owner)
    const grant = 'a'.repeat(64)
    let currentGrant = grant
    let unavailable = false
    engine.planFingerprint = async () => {
      if (unavailable) throw Error('unsupported_plan')
      return { profileHash: state.records.get('test').profileHash, approvalHash: currentGrant }
    }
    let connects = 0
    const connect = engine.transport.connect
    engine.transport.connect = async (...args) => {
      connects++
      return connect(...args)
    }
    const request = {
      instanceId: 'test',
      owner,
      bot: true,
      action: 'ensure',
      permitted: () => true,
      approve: () => grant
    }
    await engine.execute(request, [])
    await engine.execute(request, [])
    assert.equal(connects, 2)
    currentGrant = 'b'.repeat(64)
    await assert.rejects(engine.execute(request, []), /approval_required/)
    state.native.state = 'stopped'
    await assert.rejects(engine.execute({ ...request, action: 'resume' }, []), /approval_required/)
    assert.equal(state.restarts, 0)
    assert.equal(connects, 2)
    unavailable = true
    await assert.rejects(engine.execute({ ...request, action: 'resume' }, []), /unsupported_plan/)
    assert.equal(state.records.get('test').phase, 'ready')
    unavailable = false
    currentGrant = grant
    await engine.execute({ ...request, action: 'resume' }, [])
    assert.equal(state.restarts, 1)
  })
}

test('names identify the mode and project without leaking the origin or colliding after normalization', () => {
  const origin = { url: 'https://example.org/team/Hello-World.git/' }
  assert.match(sandboxLabel('opaque-id', origin), /^git-hello-world-[a-f0-9]{8}$/)
  assert.match(sandboxLabel('Mission_Audit_17'), /^mission-audit-17-[a-f0-9]{8}$/)
  assert.notEqual(sandboxLabel('A_B'), sandboxLabel('a-b'))
  assert.notEqual(sandboxLabel('one', origin), sandboxLabel('two', origin))
  assert.match(sandboxLabel('x', { url: 'https://example.org/---.git' }), /^git-[a-f0-9]{8}$/)
  assert.equal(sandboxLabel('x'.repeat(128)).length, 32)
})

test('reuse verifies existing names without renaming or adopting a different resource', async (t) => {
  const { execute, state } = await setup(t)
  await execute()
  const record = state.records.get('example')
  const old = 'sbxo-' + hash('example').slice(0, 32)
  record.sandboxName = state.native.name = old
  assert.equal((await execute()).sandboxName, old)
  state.records.get('example').sandboxName = state.native.name = 'mission-different-01234567'
  await assert.rejects(execute(), /identity_conflict/)
})
