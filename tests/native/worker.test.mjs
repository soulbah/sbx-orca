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
