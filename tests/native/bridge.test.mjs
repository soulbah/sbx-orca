import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listen } from '../../src/bridge.mjs'

const validInput = { action: 'status', mode: 'mission', instanceId: 'mission-1' }

async function setup(t, { execute = async () => ({}), bot } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sbx-bridge-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const close = await listen(dir, execute, bot)
  t.after(close)
  return join(dir, 'recipe.sock')
}

function post(socketPath, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path,
        method: 'POST',
        headers: {
          host: 'localhost',
          'content-type': path === '/v1/instances' ? 'application/json' : 'application/octet-stream',
          ...headers
        }
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json
          try {
            json = JSON.parse(text)
          } catch {
            reject(Error('invalid bridge response'))
            return
          }
          resolve({ status: response.statusCode, json })
        })
      }
    )
    request.on('error', reject)
    request.end(body)
  })
}

function recipeBody(instanceId, payload, hints = ['', '', '']) {
  return [instanceId, ...hints, payload].join('\0')
}

test('POST /v1/instances validates input and returns callback public JSON', async (t) => {
  let calls = 0
  let received
  const socketPath = await setup(t, {
    bot: async (input, signal) => {
      calls++
      received = { input, signal }
      return { instances: [{ instanceId: input.instanceId, phase: 'ready' }] }
    }
  })
  const input = { action: 'resume', mode: 'workspace', instanceId: 'work-1' }
  const response = await post(socketPath, '/v1/instances', JSON.stringify(input))
  assert.equal(response.status, 200)
  assert.deepEqual(response.json, { instances: [{ instanceId: 'work-1', phase: 'ready' }] })
  assert.deepEqual(received.input, input)
  assert.equal(received.signal.aborted, false)
  assert.equal(calls, 1)
})

test('POST /v1/instances rejects malformed, duplicate, oversized and unknown fields safely', async (t) => {
  let calls = 0
  const socketPath = await setup(t, { bot: async () => (calls++, {}) })
  const invalid = [
    '{',
    '{"action":"status","mode":"mission","instanceId":"mission-1","extra":true}',
    '{"action":"status","mode":"mission","instanceId":"mission-1","instanceId":"other"}',
    JSON.stringify({ ...validInput, files: ['/one', '/one'] }),
    JSON.stringify({ ...validInput, files: new Array(32).fill('/fixture') }),
    JSON.stringify({ ...validInput, files: 'not-an-array' }),
    JSON.stringify({ ...validInput, git: { url: 'https://example.org/repo.git', commit: 'bad' } }),
    JSON.stringify({ ...validInput, confirmSandboxId: 'sandbox-1' })
  ]
  for (const body of invalid) {
    const response = await post(socketPath, '/v1/instances', body)
    assert.equal(response.status, 400)
    assert.deepEqual(response.json, { category: 'invalid_request' })
  }
  const valid = await post(
    socketPath,
    '/v1/instances',
    JSON.stringify({
      action: 'ensure',
      mode: 'workspace',
      instanceId: 'workspace-1',
      files: ['/synthetic/work.sbx'],
      git: { url: 'https://example.org/repo.git', commit: 'a'.repeat(40) }
    })
  )
  assert.equal(valid.status, 200)
  assert.deepEqual(valid.json, {})
  const oversized = await post(socketPath, '/v1/instances', ' '.repeat(65537))
  assert.equal(oversized.status, 413)
  assert.deepEqual(oversized.json, { category: 'request_too_large' })
  assert.equal(calls, 1)
})

test('delete requires validation and callback must match exact sandbox identity', async (t) => {
  let calls = 0
  const socketPath = await setup(t, {
    bot: async (input) => {
      calls++
      if (input.confirmSandboxId !== 'sandbox-1') throw Error('retention_blocked')
      return { instanceId: input.instanceId, deleted: true }
    }
  })
  const unconfirmed = await post(
    socketPath,
    '/v1/instances',
    JSON.stringify({ ...validInput, action: 'delete' })
  )
  assert.equal(unconfirmed.status, 409)
  assert.deepEqual(unconfirmed.json, { category: 'retention_blocked' })
  assert.equal(calls, 0)

  const mismatch = await post(
    socketPath,
    '/v1/instances',
    JSON.stringify({ ...validInput, action: 'delete', workValidated: true, confirmSandboxId: 'sandbox-2' })
  )
  assert.equal(mismatch.status, 409)
  assert.deepEqual(mismatch.json, { category: 'retention_blocked' })

  const confirmed = await post(
    socketPath,
    '/v1/instances',
    JSON.stringify({ ...validInput, action: 'delete', workValidated: true, confirmSandboxId: 'sandbox-1' })
  )
  assert.equal(confirmed.status, 200)
  assert.deepEqual(confirmed.json, { instanceId: 'mission-1', deleted: true })
  assert.equal(calls, 2)
})

test('native recipe suspends through execute and requires confirmation for destroy', async (t) => {
  const calls = []
  const socketPath = await setup(t, {
    execute: async (request) => {
      calls.push(request)
      return { sandboxId: 'sandbox-1', projectRoot: '/remote', pairingCode: 'pairing-test' }
    }
  })
  const suspend = await post(
    socketPath,
    '/suspend',
    recipeBody(
      'recipe-1',
      JSON.stringify({
        instanceId: 'recipe-1',
        recipeResult: { userData: { sandboxId: 'sandbox-1' }, pairingCode: 'private' }
      })
    )
  )
  assert.equal(suspend.status, 200)
  assert.deepEqual(suspend.json, { schemaVersion: 1, userData: { sandboxId: 'sandbox-1' } })
  assert.equal(calls[0].action, 'suspend')
  assert.equal(calls[0].expectedSandboxId, 'sandbox-1')
  assert.ok(!JSON.stringify(calls).includes('private'))

  const resume = await post(socketPath, '/resume', recipeBody('recipe-1', '{"instanceId":"recipe-1"}'))
  assert.equal(resume.status, 200)
  assert.equal(calls[1].action, 'resume')
  assert.deepEqual(calls[1].hints, { url: '', commit: '', path: '' })

  const blocked = await post(socketPath, '/destroy', recipeBody('recipe-1', '{"instanceId":"recipe-1"}'))
  assert.equal(blocked.status, 409)
  assert.deepEqual(blocked.json, { category: 'retention_blocked' })
  assert.equal(calls.length, 2)

  const confirmed = await post(
    socketPath,
    '/destroy',
    recipeBody('recipe-1', '{"instanceId":"recipe-1","workValidated":true,"confirmSandboxId":"sandbox-1"}')
  )
  assert.equal(confirmed.status, 200)
  assert.deepEqual(confirmed.json, { schemaVersion: 1, userData: { sandboxId: 'sandbox-1' } })
  assert.equal(calls[2].action, 'delete')
  assert.equal(calls[2].confirmSandboxId, 'sandbox-1')
  assert.equal(calls[2].workValidated, true)
})

test('callback failures never expose raw errors', async (t) => {
  const socketPath = await setup(t, {
    bot: async () => {
      throw Error('private command output')
    }
  })
  const response = await post(socketPath, '/v1/instances', JSON.stringify(validInput))
  assert.equal(response.status, 500)
  assert.deepEqual(response.json, { category: 'operation_failed' })
  assert.equal(JSON.stringify(response.json).includes('private command output'), false)
})

test('missing workspace registration returns an actionable, sanitized conflict', async (t) => {
  const socketPath = await setup(t, {
    bot: async () => {
      throw Error('workspace_incomplete')
    }
  })
  const response = await post(socketPath, '/v1/instances', JSON.stringify(validInput))
  assert.equal(response.status, 409)
  assert.deepEqual(response.json, { category: 'workspace_incomplete' })
})
