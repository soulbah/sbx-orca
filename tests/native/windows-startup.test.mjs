import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import activate from '../../src/worker.mjs'

test('Windows startup shows the platform requirement without initializing the worker', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'sbx-windows-'))
  const previousHome = process.env.USERPROFILE
  t.after(async () => {
    if (previousHome === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousHome
    await rm(home, { recursive: true, force: true })
  })
  process.env.USERPROFILE = home

  const handlers = new Map()
  await activate({
    panels: { handle: (name, handler) => handlers.set(name, handler) }
  })

  const expected = { files: [], instances: [], jobs: [], approvals: [], error: 'unsupported_platform' }
  assert.deepEqual(await handlers.get('snapshot')(), expected)
  assert.deepEqual(await handlers.get('action')({ action: 'ensure' }), expected)
  assert.deepEqual(await readdir(home), [])
})
