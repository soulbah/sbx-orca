import http from 'node:http'
import { realpath, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { startWorker, deactivate } from '../../src/worker.mjs'

test('only the current approval can authorize its specific sandbox', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sbx-panel-'))
  t.after(async () => {
    deactivate()
    await rm(dir, { recursive: true, force: true })
  })
  const handlers = {}
  const requests = []
  const api = {
    panels: {
      handle(key, fn) {
        handlers[key] = fn
      },
      post() {}
    },
    storage: {
      async get() {
        return []
      }
    },
    host: { async call() {} }
  }
  await startWorker(api, dir, async (tool, args) => {
    assert.equal(tool, 'sbx')
    if (args[1] === 'ls') return '[]'
    if (args[2] === 'plan') return 'ENVIRONMENT\n  ○ not approved yet — applying asks once\n'
    requests.push(args)
    throw Error('private data')
  })
  async function until(phase) {
    for (let i = 0; i < 200; i++) {
      const snapshot = await handlers.snapshot()
      if (snapshot.jobs[0]?.phase === phase) return snapshot.jobs[0]
      await wait(10)
    }
    assert.fail('missing ' + phase)
  }
  const action = (action, token) => handlers.action({ action, token, instanceId: 'test-1' })
  await action('ensure')
  const first = await until('approval')
  assert.equal((await action('approve', 'bad')).error, 'expired_approval')
  assert.equal((await action('ensure')).error, 'busy')
  await action('cancel', first.token)
  await until('failed')
  assert.equal(requests.length, 0)
  await action('ensure')
  const next = await until('approval')
  assert.notEqual(first.token, next.token)
  assert.equal((await action('approve', first.token)).error, 'expired_approval')
  await action('approve', next.token)
  assert.equal((await action('approve', next.token)).error, 'expired_approval')
  const result = await until('failed')
  assert.equal(requests.length, 1)
  assert.equal(requests[0][2], 'create')
  assert.ok(!JSON.stringify(result).includes('private data'))
  assert.ok(!result.plan && !result.token)
  await wait(40)
})

test('panel grants bind bot requests to reviewed bytes and can be revoked', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sbx-grant-')))
  t.after(async () => {
    deactivate()
    await rm(dir, { recursive: true, force: true })
  })
  const handlers = {},
    storage = new Map()
  const file = join(dir, 'native.yaml')
  await writeFile(file, 'agent: shell')
  let creates = 0,
    drift = ''
  await startWorker(
    {
      panels: {
        handle(k, f) {
          handlers[k] = f
        },
        post() {}
      },
      storage: { get: (k) => storage.get(k), set: (k, v) => storage.set(k, v) },
      host: { async call() {} }
    },
    dir,
    async (tool, args) => {
      assert.equal(tool, 'sbx')
      if (args[1] === 'ls') return '[]'
      const name = args[args.indexOf('--name') + 1]
      if (args[2] === 'plan')
        return `\nENVIRONMENT\n  Name:   ${name}\n\nSANDBOX\n  + ${name}\n${drift}  ○ not approved yet — applying asks once\n`
      if (args[2] === 'create') creates++
      throw Error('synthetic end')
    }
  )
  const request = (mode = 'mission') =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: join(dir, 'recipe.sock'),
          method: 'POST',
          path: '/v1/instances',
          headers: { host: 'localhost', 'content-type': 'application/json' }
        },
        (res) => {
          let data = ''
          res.on('data', (chunk) => (data += chunk))
          res.on('end', () => resolve(JSON.parse(data).category))
        }
      )
      req.on('error', reject)
      req.end(
        JSON.stringify({
          instanceId: 'test-' + creates,
          mode,
          action: 'ensure',
          files: [file],
          ...(mode === 'workspace'
            ? { git: { url: 'https://example.org/repo.git', commit: 'a'.repeat(40) } }
            : {})
        })
      )
    })
  const config = (action) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: join(dir, 'recipe.sock'),
          method: 'POST',
          path: '/v1/configurations',
          headers: { host: 'localhost', 'content-type': 'application/json' }
        },
        (res) => {
          let data = ''
          res.on('data', (chunk) => (data += chunk))
          res.on('end', () => resolve(JSON.parse(data)))
        }
      )
      req.on('error', reject)
      req.end(JSON.stringify({ action, files: [file] }))
    })
  const act = (action, params = {}) => handlers.action({ action, ...params })
  await act('configure', { files: [file] })
  assert.equal(await request(), 'approval_required')
  assert.equal(await request('workspace'), 'approval_required')
  assert.equal((await config('preview')).approved, false)
  assert.equal((await config('authorize')).category, 'invalid_request')
  const { token } = (await act('preview')).preview
  const granted = await act('authorize', { token })
  assert.equal(granted.approvals.length, 1)
  assert.equal((await act('authorize', { token })).error, 'expired_approval')
  assert.equal((await config('check')).approved, true)
  drift = '  + extra\n'
  assert.equal(await request(), 'approval_required')
  assert.equal((await config('check')).approved, false)
  drift = ''
  await writeFile(file, 'agent: changed')
  assert.equal(await request(), 'approval_required')
  await writeFile(file, 'agent: shell')
  assert.equal(creates, 0)
  await request()
  assert.equal(creates, 1)
  await rm(file)
  assert.equal((await config('revoke')).revoked, true)
  assert.equal((await config('revoke')).revoked, false)
  await writeFile(file, 'agent: shell')
  assert.equal(await request(), 'approval_required')
  assert.equal(await request('workspace'), 'approval_required')
  const renewed = await act('preview')
  await act('authorize', { token: renewed.preview.token })
  assert.equal((await config('check')).approved, true)
  await act('revoke', { approvalHash: granted.approvals[0].approvalHash })
  assert.equal((await config('check')).approved, false)
  assert.equal(creates, 1)
})
