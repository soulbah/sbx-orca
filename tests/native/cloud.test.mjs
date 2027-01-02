import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { cloudInstances } from '../../src/cloud.mjs'
import { hash } from '../../src/host.mjs'
import { startWorker, deactivate } from '../../src/worker.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { Store } from '../../src/store.mjs'

const hints = { url: 'https://example.org/demo.git', commit: 'a'.repeat(40) }
const id = 'sbx_example123'
const instanceId = 'example'
const confirmation = { confirmSandboxId: id, workValidated: true }

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cloud-test-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = { calls: [], reviews: [], approved: true, complete: true, waits: 0 }
  const opts = {
    account: 'example-account',
    dir,
    async inventory() {
      const rows = state.row ? [{ ...state.row }] : []
      if (state.duplicate) rows.push({ ...state.row })
      return { account: state.account ?? opts.account, complete: state.complete, rows }
    },
    async review(_, plan) {
      state.reviews.push(plan)
      return state.approved
    },
    async sleep() {
      state.waits++
      if (state.stuck) return
      if (state.row.state === 'deleting') state.row = null
      else state.row.state = state.row.state === 'stopping' ? 'stopped' : 'running'
    },
    async run(tool, args) {
      assert.equal(tool, 'sbx')
      assert.deepEqual(args.slice(0, 2), ['--cloud', '--no-input'])
      state.calls.push(args)
      const name = args[args.indexOf('--name') + 1]
      if (args[2] === 'env') {
        assert.ok(args.includes('--skip-host-commands'))
        if (args[3] === 'plan') {
          const extra = state.drift && state.reviews.length ? 'changed' : ''
          return `ENVIRONMENT\n  Name:  ${name}\n\nSANDBOX\n  + ${name}\n${extra}\n  ○ not approved yet — applying 2 changes\n`
        }
        assert.equal(args[3], 'create')
        assert.deepEqual(args.slice(8, 14), ['--type', state.size ?? 'small', '--ttl', state.ttl ?? '30m', '--on-timeout', 'stop'])
        state.row = { name, id, sessions: 0, detached: true, state: 'starting' }
        return state.receipt ?? id
      }
      if (args[2] === 'exec' && args[3] === '--env') {
        assert.deepEqual(args.slice(4, 7), ['GIT_TERMINAL_PROMPT=0', id, 'git'])
        if (args.includes('--show-toplevel')) return '/home/agent/.sbx-orca/orca-project'
        if (args.includes('--get-all')) return hints.url
        if (args.includes('--verify')) return state.head ?? hints.commit
        if (args.includes('--abbrev-ref')) return 'HEAD'
        return ''
      }
      assert.equal(args[args[2] === 'rm' ? 4 : 3], id)
      if (args[2] === 'stop') state.row.state = 'stopping'
      else if (args[2] === 'rm') state.row.state = 'deleting'
      else {
        assert.equal(args[2], 'exec')
        if (args[4] === 'true') state.row.state = 'starting'
        else {
          assert.equal(state.row.state, 'running')
          if (args[4] === 'printenv') return '/home/agent\n'
          assert.equal(args[4], 'sh')
        }
      }
      return ''
    },
    transport: {
      pairsWorkspace: true,
      async connect(_, st) {
        assert.equal(st.sandboxId, id)
        if (state.disconnect) throw Error('pairing_failed')
        return {
          runtimeId: 'runtime', installationId: 'installation', environmentId: 'environment',
          workspaceSelector: 'id:123e4567-e89b-12d3-a456-426614174000::' + st.projectRoot
        }
      },
      async verifyMission() {},
      async assertIdle() { if (state.active) throw Error('active_work') },
      async unlink() { state.unlinked = true }
    }
  }
  // Reopen the real store for every request, including recovery after failure.
  const execute = (action, data) => cloudInstances(opts)({ action, instanceId, ...data })
  const store = new Store(join(dir, 'cloud-' + hash(opts.account)))
  const read = () => store.withLock(() => store.read(instanceId))
  return { state, execute, read, dir, opts }
}

test('cloud Mission preserves identity across delayed transitions and stays separate from local state', async (t) => {
  const { state, execute, dir } = await fixture(t)
  assert.equal((await execute('ensure')).phase, 'ready')
  assert.match(state.reviews[0], /Cloud charges/)
  assert.equal((await execute('ensure')).sandboxId, id)
  assert.equal(state.reviews.length, 1)
  const local = new Store(join(dir, 'instances'))
  assert.ok(!(await local.withLock(() => local.read(instanceId))))
  state.active = true
  await assert.rejects(execute('suspend'), /active_work/)
  state.active = false
  assert.equal((await execute('suspend')).phase, 'suspended')
  const count = state.calls.length
  await execute('status')
  await assert.rejects(execute('ensure'), /stopped/)
  assert.equal(state.calls.length, count)
  assert.equal((await execute('resume')).sandboxId, id)
  await execute('suspend')
  await assert.rejects(execute('delete', { ...confirmation, workValidated: false }), /retention_blocked/)
  assert.equal((await execute('delete', confirmation)).phase, 'deleted')
  assert.equal(state.unlinked, true)
  assert.equal(state.waits, 5)
})

test('cloud creation needs explicit consent, complete inventory and unchanged plan', async (t) => {
  const { state, execute } = await fixture(t)
  state.complete = false
  await assert.rejects(execute('ensure'), /inventory_unavailable/)
  state.complete = true
  state.approved = undefined
  await assert.rejects(execute('ensure'), /approval_required/)
  state.approved = true
  state.drift = true
  state.reviews = []
  await assert.rejects(execute('ensure'), /plan_mismatch/)
  assert.ok(state.calls.every((args) => args[3] === 'plan'))
})

test('a cloud name cannot replace an absent, ambiguous or different ID', async (t) => {
  const { state, execute } = await fixture(t)
  await execute('ensure')
  await execute('suspend')
  const count = state.calls.length
  state.duplicate = true
  await assert.rejects(execute('resume'), /identity_conflict/)
  state.duplicate = false
  state.row.id = 'sbx_other'
  await assert.rejects(execute('delete', confirmation), /identity_conflict/)
  state.row = null
  await assert.rejects(execute('resume'), /identity_conflict/)
  assert.equal(state.calls.length, count)
})

for (const scenario of ['receipt', 'stuck', 'disconnect']) {
  test('cloud creation journals uncertainty and prevents retries: ' + scenario, async (t) => {
    const { state, execute, read } = await fixture(t)
    state[scenario] = scenario === 'receipt' ? 'unexpected output' : true
    await assert.rejects(execute('ensure'), /uncertain|pairing_failed/)
    const record = await read()
    assert.equal(record.phase, 'degraded')
    assert.equal(record.sandboxId, scenario === 'receipt' ? undefined : id)
    await assert.rejects(execute('ensure'), /recovery_required/)
    assert.equal(state.calls.filter((args) => args[3] === 'create').length, 1)
  })
}

test('cloud checks reject a changed account, bots and incomplete Git requests before dispatch', async (t) => {
  const { state, execute } = await fixture(t)
  await assert.rejects(execute('ensure', { bot: true }), /invalid_request/)
  await assert.rejects(execute('ensure', { owner: 'recipe' }), /invalid_request/)
  state.account = 'other-account'
  await assert.rejects(execute('ensure'), /identity_conflict/)
  assert.equal(state.calls.length, 0)
})

test('pending deletion retains the record until both ID and name are absent', async (t) => {
  const { state, execute, read } = await fixture(t)
  await execute('ensure')
  await execute('suspend')
  state.stuck = true
  await assert.rejects(execute('delete', confirmation), /uncertain/)
  assert.equal((await read()).phase, 'deleting')
  state.row.name = 'renamed'
  await assert.rejects(execute('delete', confirmation), /identity_conflict/)
  state.row = null
  state.complete = false
  await assert.rejects(execute('delete', confirmation), /inventory_unavailable/)
  assert.equal(state.unlinked, undefined)
  state.complete = true
  assert.equal((await execute('delete', confirmation)).phase, 'deleted')
  assert.equal(state.calls.filter((args) => args[2] === 'rm').length, 1)
})

test('cloud Git Workspace clones once, checks pinned HEAD on resume and retains its binding', async (t) => {
  const { state, execute, read } = await fixture(t)
  const workspace = (action, data) => execute(action, { owner: 'recipe', ...data })
  await assert.rejects(workspace('ensure', { hints: { ...hints, url: 'https://user@example.org/demo' } }), /invalid_git_context/)
  assert.equal(state.calls.length, 0)
  const created = await workspace('ensure', { hints })
  assert.equal(created.phase, 'ready')
  assert.deepEqual(created.git, hints)
  assert.ok(state.reviews[0].includes(hints.commit))
  assert.ok(state.reviews[0].includes(hints.url))
  assert.equal(created.automated, false)
  assert.equal((await workspace('ensure', { hints })).workspaceSelector, created.workspaceSelector)
  await workspace('suspend')
  state.approved = false
  await assert.rejects(workspace('resume'), /approval_required/)
  assert.equal((await read()).phase, 'suspended')
  assert.equal(state.row.state, 'stopped')
  state.approved = true
  assert.equal((await workspace('resume')).sandboxId, id)
  assert.equal(state.calls.filter((args) => args.includes('clone')).length, 1)
  await workspace('suspend')
  state.head = 'b'.repeat(40)
  await assert.rejects(workspace('resume'), /workspace_git_unverified/)
  assert.equal((await read()).phase, 'degraded')
})

test('inventory reports expiration, orphans and conflicts without adoption or side effects', async (t) => {
  const { state, execute, opts, read } = await fixture(t)
  state.receipt = 'unknown receipt'
  await assert.rejects(execute('ensure'), /uncertain/)
  const cloud = cloudInstances(opts)
  const count = state.calls.length
  assert.equal((await cloud.audit())[0].cloudState, 'orphan')
  state.row.state = 'expired'
  assert.equal((await cloud.audit())[0].cloudState, 'expired')
  state.duplicate = true
  assert.equal((await cloud.audit())[0].cloudState, 'conflict')
  state.duplicate = false
  state.row = null
  assert.equal((await cloud.audit())[0].cloudState, 'missing')
  assert.equal((await read()).sandboxId, undefined)
  assert.equal(state.calls.length, count)
})

test('worker routes explicit cloud actions only, binds size and lifetime to billing consent', async (t) => {
  const { dir, opts, state } = await fixture(t)
  const handlers = {}
  const api = {
    panels: { handle(k, fn) { handlers[k] = fn }, post() {} },
    storage: { async get() { return [] } },
    host: { async call() {} }
  }
  const local = async () => assert.fail('cloud fell back to local')
  const request = { cloud: true, files: [], owner: 'mission', instanceId, action: 'ensure', size: 'medium', ttl: '1h' }
  t.after(deactivate)
  await startWorker(api, dir, local)
  assert.equal((await handlers.action(request)).error, 'cloud_disabled')
  deactivate()
  await startWorker(api, dir, local, opts)
  state.size = request.size
  state.ttl = request.ttl
  async function until(phase) {
    for (let i = 0; i < 300; i++) {
      const current = await handlers.snapshot()
      const job = current.jobs[0]
      if (job?.phase === phase && (phase !== 'ready' || current.cloudInstances.length)) return job
      if (job?.phase === 'failed') assert.fail(job.error)
      await wait(10)
    }
    assert.fail('missing ' + phase)
  }
  await handlers.action(request)
  const job = await until('approval')
  assert.equal(job.cloud, true)
  assert.match(job.plan, /medium .*1h .*stop on timeout/)
  const approve = { instanceId, action: 'approve', token: job.token }
  assert.equal((await handlers.action(approve)).error, 'billing_consent_required')
  assert.equal(state.row, undefined)
  await handlers.action({ ...approve, acceptCharges: true })
  await until('ready')
  const snapshot = await handlers.snapshot()
  assert.equal(snapshot.cloudInstances[0].sandboxId, id)
  assert.deepEqual(snapshot.instances, [])
  assert.deepEqual(snapshot.approvals, [])
  assert.equal((await handlers.action({ ...approve, acceptCharges: true })).error, 'expired_approval')
  state.row.state = 'expired'
  assert.equal((await handlers.action({ action: 'cloudAudit' })).cloudInstances[0].cloudState, 'expired')
})

test('reconnect never provisions a replacement or restarts stopped compute', async (t) => {
  const { state, execute } = await fixture(t)
  await assert.rejects(execute('reconnect'), /recovery_required/)
  await execute('ensure')
  assert.equal((await execute('reconnect')).sandboxId, id)
  state.row.state = 'stopped'
  const before = state.calls.length
  await assert.rejects(execute('reconnect'), /stopped/)
  state.row = null
  await assert.rejects(execute('reconnect'), /identity_conflict/)
  assert.equal(state.calls.length, before)
})

test('cloud options are bounded before any provider command', async (t) => {
  const { execute, state } = await fixture(t)
  for (const options of [{ ttl: 'none' }, { size: 'other' }, { size: ['medium'] }])
    await assert.rejects(execute('ensure', options), /invalid_request/)
  assert.equal(state.calls.length, 0)
})

test('worker reopens a Git workspace, cancels paid resume and requires a fresh decision', async (t) => {
  const { dir, opts, state } = await fixture(t)
  const handlers = {}
  const api = {
    panels: { handle(k, fn) { handlers[k] = fn }, post() {} },
    storage: { async get() { return [] } },
    host: { async call() {} }
  }
  const boot = () => startWorker(api, dir, async () => assert.fail('unexpected local command'), opts)
  t.after(deactivate)
  const action = (name, data = {}) => handlers.action({ action: name, cloud: true, instanceId, ...data })
  async function until(expected) {
    for (let n = 0; n < 300; n++) {
      const job = (await handlers.snapshot()).jobs[0]
      if (job?.phase === expected) return job
      if (job?.phase === 'failed') assert.fail(job.error)
      await wait(10)
    }
    assert.fail('missing ' + expected)
  }
  const approve = (token) => handlers.action({ action: 'approve', token, instanceId, acceptCharges: true })
  await boot()
  await action('ensure', { owner: 'recipe', files: [], hints, size: 'small', ttl: '30m' })
  const plan = await until('approval')
  assert.match(plan.plan, /Docker Cloud Workspace/)
  await approve(plan.token)
  await until('ready')
  deactivate()
  await boot()
  await action('reconnect')
  await until('ready')
  await action('suspend')
  await until('ready')
  await action('resume')
  const first = await until('approval')
  assert.match(first.plan, /Resume Docker Cloud sandbox sbx_example123/)
  await handlers.action({ action: 'cancel', instanceId, token: first.token })
  assert.equal((await until('failed')).error, 'cancelled')
  assert.equal(state.row.state, 'stopped')
  await action('resume')
  const next = await until('approval')
  assert.notEqual(next.token, first.token)
  assert.equal((await approve(first.token)).error, 'expired_approval')
  await approve(next.token)
  await until('ready')
  assert.equal(state.calls.filter((args) => args.includes('clone')).length, 1)
  await action('suspend')
  await until('ready')
  await action('delete', confirmation)
  await until('ready')
  assert.equal((await handlers.snapshot()).cloudInstances[0].phase, 'deleted')
})

test('new cloud names isolate the same Mission across accounts', async (t) => {
  const { state, opts, execute } = await fixture(t)
  await execute('ensure')
  const first = state.row.name
  assert.match(first, /^cloud-mission-[a-f0-9]{16}$/)
  state.row = null
  opts.account = 'other-account'
  await execute('ensure')
  assert.notEqual(state.row.name, first)
})

test('inventory cannot associate a single cloud ID with two names', async (t) => {
  const { opts, execute } = await fixture(t)
  await execute('ensure')
  const list = opts.inventory
  opts.inventory = async () => {
    const snapshot = await list()
    snapshot.rows.push({ ...snapshot.rows[0], name: 'renamed' })
    return snapshot
  }
  await assert.rejects(execute('reconnect'), /identity_conflict/)
})

test('closing the backend during approval prevents provisioning', async (t) => {
  const { state, opts } = await fixture(t)
  const backend = cloudInstances({ ...opts, review: async () => {
    backend.close()
    return true
  } })
  await assert.rejects(backend({ instanceId, action: 'ensure' }), /cancelled/)
  assert.ok(state.calls.every((args) => args[3] === 'plan'))
})

test('a configuration change during the second plan blocks creation even with identical output', async (t) => {
  const { state, opts, dir } = await fixture(t)
  const file = join(dir, 'example.yaml')
  await writeFile(file, 'name: example\n', { mode: 0o600 })
  const run = opts.run
  opts.run = async (tool, args) => {
    const result = await run(tool, args)
    if (args[3] === 'plan' && state.reviews.length) await writeFile(file, 'name: changed\n')
    return result
  }
  await assert.rejects(cloudInstances(opts)({ action: 'ensure', instanceId }, [file]), /configuration_changed/)
  assert.equal(state.calls.length, 2)
  assert.ok(state.calls.every((args) => args[3] === 'plan'))
})

test('cancellation during the final plan prevents a chargeable create', async (t) => {
  const { state, opts } = await fixture(t)
  const controller = new AbortController()
  const run = opts.run
  opts.run = async (tool, args) => {
    const result = await run(tool, args)
    if (args[3] === 'plan' && state.reviews.length) controller.abort()
    return result
  }
  await assert.rejects(cloudInstances(opts)({ action: 'ensure', instanceId }, [], controller.signal), /cancelled/)
  assert.equal(state.calls.length, 2)
  assert.ok(state.calls.every((args) => args[3] === 'plan'))
})
