import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import net from 'node:net'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cloudProfile, profile } from '../../src/host.mjs'
import { privateTransport, openChannel } from '../../src/cloud-transport.mjs'

const state = {
  instanceId: 'mission-1', owner: 'mission', sandboxName: 'mission-demo',
  sandboxId: 'sbx_test', serverPort: 39817, projectRoot: '/work/mission'
}

async function exchange(port) {
  const socket = net.createConnection(port, '127.0.0.1')
  socket.once('end', () => socket.destroy(Error('closed')))
  socket.setTimeout(3000, () => socket.destroy(Error('timeout')))
  try {
    const payload = Buffer.from([0, 1, 255, 13, 10, 0])
    socket.write(payload)
    const [reply] = await once(socket, 'data')
    assert.deepEqual(reply, payload)
  } finally {
    socket.destroy()
  }
}

function setup(t, git = false) {
  const fixture = { calls: [], opened: [], port: 0 }
  const transport = privateTransport({
    async inventory() {
      return { id: state.sandboxId, name: state.sandboxName, state: fixture.stopped ? 'stopped' : 'running', detached: true }
    },
    open(id) {
      fixture.opened.push(id)
      if (fixture.broken) throw Error('private connection detail')
      return spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'])
    }
  })
  t.after(() => transport.close())
  const ok = (result) => JSON.stringify({ ok: true, result })
  let started = false
  let paired = false
  const run = async (tool, args) => {
    fixture.calls.push([tool, ...args])
    if (tool === 'sbx') {
      if (git && args[4] === 'git') {
        assert.deepEqual(args.slice(0, 4), ['--cloud', '--no-input', 'exec', state.sandboxId])
        return args.at(-1) === 'HEAD' ? fixture.head : state.projectRoot
      }
      assert.deepEqual(args.slice(0, 5), [
        '--cloud', '--no-input', 'exec', state.sandboxId, '/opt/orca-server/bin/orca-server-start'
      ])
      if (args[5] === 'start') {
        started = true
        fixture.port = Number(args.at(-1).split(':')[1])
        return JSON.stringify({ schemaVersion: 1, projectRoot: state.projectRoot, pairingCode: 'orca://pair?code=synthetic' })
      }
      if (args[5] === 'identity') return 'installation-1'
      if (args[5] === 'status' && started) return ok({ runtime: { state: 'ready', reachable: true, runtimeId: 'runtime-1' } })
      throw Error('unavailable')
    }
    const environment = {
      id: 'environment-1', name: state.sandboxName, installationId: 'installation-1', runtimeId: 'runtime-1',
      endpoints: [{ kind: 'websocket', endpoint: 'ws://127.0.0.1:' + fixture.port }]
    }
    if (args[0] === 'status') {
      await exchange(fixture.port)
      return ok({ runtime: { state: 'ready', reachable: true, runtimeId: 'runtime-1' } })
    }
    if (args[0] === 'environment' && args[1] === 'list') return ok({ environments: paired ? [environment] : [] })
    if (args[0] === 'environment' && args[1] === 'add') {
      paired = true
      return ok({ environment })
    }
    if (args[0] === 'repo') return ok({ repos: [{ id: 'repo-1', path: state.projectRoot, kind: git ? 'git' : 'folder' }] })
    if (args[0] === 'worktree') return ok({
      truncated: false, worktrees: [{ id: 'repo-1::/work/mission', repoId: 'repo-1', path: state.projectRoot }]
    })
    throw Error('unexpected command')
  }
  return { fixture, transport, run }
}

test('private Mission pairs over loopback, restores its port and never publishes one', async (t) => {
  const { fixture, transport, run } = setup(t)
  const link = await transport.connect(run, state, { initial: true })
  const saved = { ...state, ...link }
  assert.equal(link.environmentId, 'environment-1')
  assert.ok(!link.pairingCode)
  assert.ok(fixture.opened.length > 0 && fixture.opened.every(id => id === state.sandboxId))
  await Promise.all([exchange(fixture.port), exchange(fixture.port)])
  const before = fixture.opened.length
  fixture.stopped = true
  await assert.rejects(exchange(fixture.port), /closed|ECONNRESET/)
  assert.equal(fixture.opened.length, before)
  fixture.stopped = false
  transport.disconnect(saved)
  await assert.rejects(exchange(fixture.port), /ECONNREFUSED/)
  const conflict = net.createServer()
  conflict.listen(fixture.port, '127.0.0.1')
  await once(conflict, 'listening')
  try {
    await assert.rejects(transport.connect(run, saved, { restarted: true }), /port_unavailable/)
  } finally {
    conflict.close()
    await once(conflict, 'close')
  }
  assert.deepEqual(await transport.connect(run, saved, { restarted: true }), link)
  await transport.verifyMission(run, saved)
  assert.ok(!fixture.calls.some(args => args.includes('port')))
  transport.close()
  await assert.rejects(exchange(fixture.port), /ECONNREFUSED/)
})

test('failed channel closes the listener without disclosing connection details', async (t) => {
  const { fixture, transport, run } = setup(t)
  fixture.broken = true
  await assert.rejects(transport.connect(run, state, { initial: true }), /pairing_failed/)
  await assert.rejects(exchange(fixture.port), /ECONNREFUSED/)
  assert.throws(() => openChannel('sbx_invalid@host'), /identity_conflict/)
  await assert.rejects(transport.connect(run, { ...state, serverPort: 80 }), /invalid_request/)
})

test('cloud kit binds inside guest loopback and leaves local kit unchanged', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kit-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const local = await profile(dir, [])
  const cloud = await cloudProfile(dir, [])
  const script = ({ files }) => readFile(join(dirname(files[0]), 'orca-server/orca-server-start'), 'utf8')
  assert.notEqual(local.profileHash, cloud.profileHash)
  assert.match(await script(cloud), /--bind 127\.0\.0\.1 /)
  assert.equal(await script(local), await readFile('kits/orca-server/orca-server-start', 'utf8'))
})

test('private Git transport registers a saved workspace and checks its HEAD over cloud exec', async (t) => {
  const { fixture, transport, run } = setup(t, true)
  fixture.head = 'a'.repeat(40)
  const workspace = { ...state, owner: 'recipe', git: { url: 'https://example.org/demo.git', commit: fixture.head } }
  const link = await transport.connect(run, workspace, { initial: true })
  assert.equal(link.environmentId, 'environment-1')
  assert.equal(link.workspaceSelector, 'id:repo-1::/work/mission')
  assert.ok(!link.pairingCode)
  fixture.head = 'b'.repeat(40)
  await assert.rejects(transport.verifyMission(run, { ...workspace, ...link }), /workspace_incomplete/)
})

test('a failed reconnect closes only the listener owned by that instance', async (t) => {
  const { fixture, transport, run } = setup(t)
  const saved = { ...state, ...await transport.connect(run, state, { initial: true }) }
  transport.disconnect({ ...saved, instanceId: 'other' })
  await exchange(fixture.port)
  fixture.broken = true
  await assert.rejects(transport.connect(run, saved, { restarted: true }))
  await assert.rejects(exchange(fixture.port), /ECONNREFUSED/)
})
