import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { assertIdle, connect, unlink, verifyMission } from '../../src/transport.mjs'

const pairing = 'orca://pair?code=synthetic'
const serverPort = 39817
const runtimeStatus = (runtimeId) =>
  JSON.stringify({
    ok: true,
    result: { runtime: { state: 'ready', reachable: true, runtimeId } }
  })

async function listener(port = 0) {
  const server = net.createServer((socket) => socket.end())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port }, resolve)
  })
  return { server, port: server.address().port }
}

async function close(server) {
  if (server?.listening) await new Promise((resolve) => server.close(resolve))
}

async function freePort() {
  const opened = await listener()
  const port = opened.port
  await close(opened.server)
  return port
}

function recipeState(overrides = {}) {
  return {
    instanceId: 'instance-recipe-1',
    owner: 'recipe',
    sandboxName: 'recipe-test',
    sandboxId: 'sandbox-recipe-1',
    serverPort,
    projectRoot: '/work/project',
    runtimeId: '',
    installationId: '',
    git: { url: 'https://example.test/project.git', commit: 'a'.repeat(40) },
    ...overrides
  }
}

function missionState(overrides = {}) {
  return {
    instanceId: 'instance-mission-1',
    owner: 'mission',
    sandboxName: 'mission-test',
    sandboxId: 'sandbox-mission-1',
    serverPort,
    projectRoot: '/work/mission',
    runtimeId: '',
    installationId: '',
    environmentId: '',
    workspaceSelector: '',
    ...overrides
  }
}

function automatedRecipeState(overrides = {}) {
  return recipeState({
    automated: true,
    environmentId: '',
    workspaceSelector: '',
    ...overrides
  })
}

const portRow = (hostPort, guestPort = serverPort) => ({
  hostIP: '127.0.0.1',
  hostPort,
  sandboxPort: guestPort,
  protocol: 'tcp4',
  active: true
})

function environment({
  runtimeId = 'runtime-1',
  installationId = 'installation-1',
  hostPort,
  name = 'mission-test'
} = {}) {
  return {
    id: 'environment-1',
    name,
    runtimeId,
    installationId,
    endpoints: [{ kind: 'websocket', endpoint: `ws://127.0.0.1:${hostPort}` }]
  }
}

test('Recipe connect starts a detached server and returns verified ephemeral pairing', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const calls = []
  let helperChecks = 0
  const run = async (tool, args, options) => {
    calls.push({ tool, args, options })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') return '{}'
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start') {
      if (args[5] === 'status' && helperChecks++ === 0) throw new Error('synthetic unavailable detail')
      if (args[5] === 'status') return runtimeStatus('runtime-1')
      if (args[5] === 'start')
        return JSON.stringify({ schemaVersion: 1, projectRoot: '/work/project', pairingCode: pairing })
      if (args[5] === 'identity') return 'installation-1\n'
    }
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--pairing-code')
      return runtimeStatus('runtime-1')
    throw new Error('unexpected synthetic command detail')
  }

  const result = await connect(run, recipeState(), { initial: true, restarted: false })
  assert.deepEqual(result, { runtimeId: 'runtime-1', installationId: 'installation-1', pairingCode: pairing })
  assert.equal(
    calls.some((call) => call.args.includes('environment') && call.args.includes('add')),
    false
  )
  const execStatus = calls.findIndex(
    (call) => call.tool === 'sbx' && call.args[1] === 'exec' && call.args[5] === 'status'
  )
  const execStart = calls.findIndex(
    (call) => call.tool === 'sbx' && call.args[1] === 'exec' && call.args[5] === 'start'
  )
  assert.ok(execStatus >= 0 && execStart > execStatus)
  assert.equal(calls[execStart].args.at(-2), '/work/project')
})

test('Recipe connect defaults omitted options to a verified existing runtime', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const run = async (tool, args) => {
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') return '{}'
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'status') {
      return runtimeStatus('runtime-1')
    }
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'identity') {
      return 'installation-1\n'
    }
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'pair') {
      return JSON.stringify({ result: { pairingCode: pairing } })
    }
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--pairing-code')
      return runtimeStatus('runtime-1')
    throw new Error('unexpected synthetic command')
  }

  const result = await connect(run, recipeState({ runtimeId: 'runtime-1', installationId: 'installation-1' }))

  assert.deepEqual(result, { runtimeId: 'runtime-1', installationId: 'installation-1', pairingCode: pairing })
})

test('Recipe rejects runtime rotation without restart proof', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const calls = []
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') return '{}'
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'status')
      return runtimeStatus('runtime-new')
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'identity')
      return 'installation-1'
    throw new Error('unexpected synthetic command')
  }
  await assert.rejects(
    connect(run, recipeState({ runtimeId: 'runtime-old', installationId: 'installation-1' }), {
      initial: false,
      restarted: false
    }),
    (error) => error.message === 'identity_mismatch'
  )
  assert.equal(
    calls.some((call) => call.args[5] === 'pair'),
    false
  )
})

test('Recipe verified restart allows runtime rotation with the same installation', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const calls = []
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') return '{}'
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'status')
      return runtimeStatus('runtime-new')
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'identity')
      return 'installation-1'
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'pair')
      return JSON.stringify({ pairingCode: pairing })
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--pairing-code')
      return runtimeStatus('runtime-new')
    throw new Error('unexpected synthetic command')
  }
  const result = await connect(
    run,
    recipeState({ runtimeId: 'runtime-old', installationId: 'installation-1' }),
    { initial: false, restarted: true }
  )
  assert.deepEqual(result, {
    runtimeId: 'runtime-new',
    installationId: 'installation-1',
    pairingCode: pairing
  })
})

async function initialMission(t, savedRows = (env) => [env]) {
  const host = await listener()
  t.after(() => close(host.server))
  const calls = []
  let started = false
  let folderAdded = false
  let environmentAdded = false
  let reads = 0
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') return '{}'
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start') {
      if (args[5] === 'status' && !started) throw new Error('not ready')
      if (args[5] === 'status') return runtimeStatus('runtime-1')
      if (args[5] === 'start') {
        started = true
        return JSON.stringify({ pairingCode: pairing })
      }
      if (args[5] === 'identity') return 'helper-installation-1\n'
    }
    if (tool === 'orca' && args[0] === 'status') return runtimeStatus('runtime-1')
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { environments: environmentAdded ? savedRows(environment({ hostPort: host.port }), ++reads) : [] } })
    }
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'add') {
      environmentAdded = true
      return JSON.stringify({
        ok: true,
        result: { environment: { id: 'environment-1', name: 'mission-test', runtimeId: null } }
      })
    }
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { repos: folderAdded ? [{ id: 'repo-1', path: '/work/mission', kind: 'folder' }] : [] }
      })
    }
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'add') {
      folderAdded = true
      return JSON.stringify({ ok: true })
    }
    if (tool === 'orca' && args[0] === 'worktree' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          truncated: false,
          worktrees: [
            {
              id: 'repo-1::/work/mission',
              repoId: 'repo-1',
              path: '/work/mission'
            }
          ]
        }
      })
    }
    throw new Error('unexpected synthetic command')
  }

  return { calls, pair: () => connect(run, missionState(), { initial: true, restarted: false }) }
}

test('Mission initial pair verifies environment and registers exact folder', async (t) => {
  const { calls, pair } = await initialMission(t)
  const result = await pair()
  assert.deepEqual(result, {
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/mission'
  })
  assert.equal(Object.hasOwn(result, 'pairingCode'), false)
  assert.equal(
    calls.filter((call) => call.tool === 'orca' && call.args[0] === 'environment' && call.args[1] === 'add')
      .length,
    1
  )
  assert.equal(
    calls.filter((call) => call.tool === 'orca' && call.args[0] === 'repo' && call.args[1] === 'add').length,
    1
  )
})

test('Mission waits for a late installation ID without repeating registration', async (t) => {
  const { calls, pair } = await initialMission(t, (env, read) => {
    if (read <= 6) return [{ ...env, installationId: null }]
    return [env]
  })
  const result = await pair()
  assert.equal(result.installationId, 'installation-1')
  const commands = calls.filter(({ tool }) => tool === 'orca').map(({ args }) => args.slice(0, 2).join(' '))
  assert.equal(commands.filter((command) => command === 'environment add').length, 1)
  assert.equal(commands.filter((command) => command === 'repo add').length, 1)
  const beforeWorkspace = commands.slice(commands.indexOf('environment add'), commands.indexOf('repo list'))
  assert.equal(beforeWorkspace.filter((command) => command === 'environment list').length, 7)
})

test('Mission rejects a conflicting runtime while installation is pending', async (t) => {
  const { calls, pair } = await initialMission(t, (env, read) => {
    if (read === 1) return [{ ...env, installationId: null }]
    return [{ ...env, runtimeId: 'other-runtime' }]
  })
  await assert.rejects(pair(), /environment_mismatch/)
  assert.equal(calls.filter(({ args }) => args[0] === 'environment' && args[1] === 'list').length, 3)
  assert.ok(!calls.some(({ args }) => args[0] === 'repo'))
})

test('Mission rejects an installation change between partial and complete records', async (t) => {
  const { calls, pair } = await initialMission(t, (env, read) => {
    if (read === 1) return [{ ...env, runtimeId: null, installationId: 'earlier-installation' }]
    return [env]
  })
  await assert.rejects(pair(), /environment_mismatch/)
  assert.ok(!calls.some(({ args }) => args[0] === 'repo'))
})

test('Mission stops waiting at the registration deadline without creating a folder', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { calls, pair } = await initialMission(t, (env) => {
    now += 10000
    return [{ ...env, installationId: null }]
  })
  await assert.rejects(pair(), /environment_mismatch/)
  assert.equal(calls.filter(({ args }) => args[0] === 'environment' && args[1] === 'list').length, 2)
  assert.ok(!calls.some(({ args }) => args[0] === 'repo'))
})

test('Mission verified restart restores saved loopback port and keeps saved bindings', async (t) => {
  const current = await listener()
  const savedPort = await freePort()
  let restored
  t.after(async () => {
    await close(current.server)
    await close(restored)
  })
  const calls = []
  let mapping = portRow(current.port)
  let runtimeId = 'runtime-old'
  let helperStarted = false
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls')
      return JSON.stringify(mapping ? [mapping] : [])
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'unpublish') {
      assert.equal(args[3], 'mission-test')
      assert.equal(args[4], `127.0.0.1:${current.port}:${serverPort}/tcp4`)
      mapping = null
      await close(current.server)
      return '{}'
    }
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') {
      assert.equal(args[4], `127.0.0.1:${savedPort}:${serverPort}/tcp4`)
      restored = (await listener(savedPort)).server
      mapping = portRow(savedPort)
      return '{}'
    }
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start') {
      if (args[5] === 'status' && !helperStarted) throw new Error('stopped after restart')
      if (args[5] === 'status') return runtimeStatus('runtime-new')
      if (args[5] === 'start') {
        helperStarted = true
        return '{}'
      }
      if (args[5] === 'identity') return 'helper-installation-1\n'
    }
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          environments: [
            environment({
              runtimeId,
              hostPort: savedPort
            })
          ]
        }
      })
    }
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--environment') {
      runtimeId = 'runtime-new'
      return runtimeStatus('runtime-new')
    }
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { repos: [{ id: 'repo-1', path: '/work/mission', kind: 'folder' }] }
      })
    }
    if (tool === 'orca' && args[0] === 'worktree' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          truncated: false,
          worktrees: [
            {
              id: 'repo-1::/work/mission',
              repoId: 'repo-1',
              path: '/work/mission'
            }
          ]
        }
      })
    }
    throw new Error('unexpected synthetic command')
  }
  const state = missionState({
    runtimeId: 'runtime-old',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/mission'
  })

  const result = await connect(run, state, { initial: false, restarted: true })
  assert.deepEqual(result, {
    runtimeId: 'runtime-new',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: state.workspaceSelector
  })
  assert.equal(
    calls.some((call) => call.tool === 'orca' && call.args[0] === 'environment' && call.args[1] === 'add'),
    false
  )
  assert.equal(
    calls.some((call) => call.tool === 'orca' && call.args[0] === 'repo' && call.args[1] === 'add'),
    false
  )
  assert.ok(calls.some((call) => call.tool === 'sbx' && call.args[2] === 'unpublish'))
  assert.ok(
    calls.some(
      (call) =>
        call.tool === 'sbx' &&
        call.args[2] === 'publish' &&
        call.args[4] === `127.0.0.1:${savedPort}:${serverPort}/tcp4`
    )
  )

  const readStart = calls.length
  const verified = await verifyMission(run, { ...state, ...result })
  assert.deepEqual(verified, result)
  assert.equal(
    calls
      .slice(readStart)
      .some((call) => call.args[2] === 'publish' || call.args[2] === 'unpublish' || call.args[1] === 'exec'),
    false
  )
  let additions = 0
  const missingRegistration = async (tool, args) => {
    if (tool === 'orca' && args[0] === 'repo') {
      if (args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: [] } })
      if (args[1] === 'add') additions++
    }
    return run(tool, args)
  }
  await assert.rejects(connect(missingRegistration, { ...state, ...result }), /workspace_incomplete/)
  assert.equal(additions, 0)
  for (const command of ['repo', 'worktree']) {
    const failedLookup = async (tool, args) => {
      if (tool === 'orca' && args[0] === command && args[1] === 'list') throw Error('private failure')
      return run(tool, args)
    }
    await assert.rejects(verifyMission(failedLookup, { ...state, ...result }), /workspace_incomplete/)
  }
})

test('Mission installation mismatch fails before port or environment mutation', async () => {
  const calls = []
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { environments: [environment({ hostPort: 49160, installationId: 'foreign-install' })] }
      })
    }
    throw new Error('unexpected synthetic command')
  }
  const state = missionState({
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/mission'
  })
  await assert.rejects(
    connect(run, state, { initial: false, restarted: true }),
    (error) => error.message === 'environment_mismatch'
  )
  assert.equal(
    calls.some((call) => call.tool === 'sbx'),
    false
  )
})

test('Automated Recipe pairs through Orca and autodetects the exact Git workspace', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const calls = []
  let helperChecks = 0
  let environmentAdded = false
  let repoAdded = false
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') return '{}'
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start') {
      if (args[5] === 'status' && helperChecks++ === 0) throw new Error('synthetic unavailable detail')
      if (args[5] === 'status') return runtimeStatus('runtime-1')
      if (args[5] === 'start')
        return JSON.stringify({ schemaVersion: 1, projectRoot: '/work/project', pairingCode: pairing })
      if (args[5] === 'identity') return 'helper-1\n'
    }
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--pairing-code')
      return runtimeStatus('runtime-1')
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--environment')
      return runtimeStatus('runtime-1')
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          environments: environmentAdded ? [environment({ hostPort: host.port, name: 'recipe-test' })] : []
        }
      })
    }
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'add') {
      environmentAdded = true
      return JSON.stringify({
        ok: true,
        result: {
          environment: {
            id: 'environment-1',
            name: 'recipe-test',
            runtimeId: 'runtime-1',
            installationId: 'installation-1'
          }
        }
      })
    }
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { repos: repoAdded ? [{ id: 'repo-1', path: '/work/project', kind: 'git' }] : [] }
      })
    }
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'add') {
      repoAdded = true
      return JSON.stringify({ ok: true })
    }
    if (tool === 'orca' && args[0] === 'worktree' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          truncated: false,
          worktrees: [{ id: 'repo-1::/work/project', repoId: 'repo-1', path: '/work/project' }]
        }
      })
    }
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--show-toplevel') return '/work/project\n'
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--verify' && args[9] === 'HEAD')
      return `${'a'.repeat(40)}\n`
    throw new Error('unexpected synthetic command')
  }

  const result = await connect(run, automatedRecipeState(), { initial: true, restarted: false })
  assert.deepEqual(result, {
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/project'
  })
  const repoAdd = calls.find(
    (call) => call.tool === 'orca' && call.args[0] === 'repo' && call.args[1] === 'add'
  )
  assert.ok(repoAdd)
  assert.equal(repoAdd.args.includes('--kind'), false)
  assert.equal(Object.hasOwn(result, 'pairingCode'), false)
})

test('Automated Recipe resume restores saved port and bindings without pairing', async (t) => {
  const current = await listener()
  const savedPort = await freePort()
  let restored
  t.after(async () => {
    await close(current.server)
    await close(restored)
  })
  const calls = []
  let mapping = portRow(current.port)
  let runtimeId = 'runtime-old'
  let helperStarted = false
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls')
      return JSON.stringify(mapping ? [mapping] : [])
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'unpublish') {
      assert.equal(args[4], `127.0.0.1:${current.port}:${serverPort}/tcp4`)
      mapping = null
      await close(current.server)
      return '{}'
    }
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'publish') {
      assert.equal(args[4], `127.0.0.1:${savedPort}:${serverPort}/tcp4`)
      restored = (await listener(savedPort)).server
      mapping = portRow(savedPort)
      return '{}'
    }
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start') {
      if (args[5] === 'status' && !helperStarted) throw new Error('stopped after restart')
      if (args[5] === 'status') return runtimeStatus('runtime-new')
      if (args[5] === 'start') {
        helperStarted = true
        return '{}'
      }
      if (args[5] === 'identity') return 'installation-1\n'
    }
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { environments: [environment({ hostPort: savedPort, runtimeId, name: 'recipe-test' })] }
      })
    }
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--environment') {
      runtimeId = 'runtime-new'
      return runtimeStatus('runtime-new')
    }
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { repos: [{ id: 'repo-1', path: '/work/project', kind: 'git' }] }
      })
    }
    if (tool === 'orca' && args[0] === 'worktree' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          truncated: false,
          worktrees: [{ id: 'repo-1::/work/project', repoId: 'repo-1', path: '/work/project' }]
        }
      })
    }
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--show-toplevel') return '/work/project\n'
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--verify' && args[9] === 'HEAD')
      return `${'a'.repeat(40)}\n`
    throw new Error('unexpected synthetic command')
  }
  const state = automatedRecipeState({
    runtimeId: 'runtime-old',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/project'
  })

  const result = await connect(run, state, { initial: false, restarted: true })
  assert.deepEqual(result, {
    runtimeId: 'runtime-new',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: state.workspaceSelector
  })
  assert.ok(calls.some((call) => call.args[2] === 'unpublish'))
  assert.ok(
    calls.some(
      (call) => call.args[2] === 'publish' && call.args[4] === `127.0.0.1:${savedPort}:${serverPort}/tcp4`
    )
  )
  assert.equal(
    calls.some((call) => call.args[1] === 'add' || call.args.includes('--pairing-code')),
    false
  )
})

test('Automated Recipe verification rejects a different Git HEAD', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const state = automatedRecipeState({
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/project'
  })
  const run = async (tool, args) => {
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list')
      return JSON.stringify({
        ok: true,
        result: { environments: [environment({ hostPort: host.port, name: 'recipe-test' })] }
      })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--environment')
      return runtimeStatus('runtime-1')
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'list')
      return JSON.stringify({
        ok: true,
        result: { repos: [{ id: 'repo-1', path: '/work/project', kind: 'git' }] }
      })
    if (tool === 'orca' && args[0] === 'worktree' && args[1] === 'list')
      return JSON.stringify({
        ok: true,
        result: {
          truncated: false,
          worktrees: [{ id: 'repo-1::/work/project', repoId: 'repo-1', path: '/work/project' }]
        }
      })
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--show-toplevel') return '/work/project\n'
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--verify' && args[9] === 'HEAD')
      return `${'b'.repeat(40)}\n`
    throw new Error('unexpected synthetic command')
  }
  await assert.rejects(verifyMission(run, state), (error) => error.message === 'workspace_incomplete')
})

test('assertIdle rejects truncated listings and live agents', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const state = automatedRecipeState({
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/project'
  })
  let terminalResult = { truncated: true, terminals: [] }
  let agentResult = { truncated: false, agents: [] }
  const run = async (tool, args) => {
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list')
      return JSON.stringify({
        ok: true,
        result: { environments: [environment({ hostPort: host.port, name: 'recipe-test' })] }
      })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--environment')
      return runtimeStatus('runtime-1')
    if (tool === 'orca' && args[0] === 'repo' && args[1] === 'list')
      return JSON.stringify({
        ok: true,
        result: { repos: [{ id: 'repo-1', path: '/work/project', kind: 'git' }] }
      })
    if (tool === 'orca' && args[0] === 'worktree' && args[1] === 'list')
      return JSON.stringify({
        ok: true,
        result: {
          truncated: false,
          worktrees: [{ id: 'repo-1::/work/project', repoId: 'repo-1', path: '/work/project' }]
        }
      })
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--show-toplevel') return '/work/project\n'
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--verify' && args[9] === 'HEAD')
      return `${'a'.repeat(40)}\n`
    if (tool === 'orca' && args[0] === 'terminal' && args[1] === 'list')
      return JSON.stringify({ ok: true, result: terminalResult })
    if (tool === 'orca' && args[0] === 'agent' && args[1] === 'list')
      return JSON.stringify({ ok: true, result: agentResult })
    throw new Error('unexpected synthetic command')
  }
  await assert.rejects(assertIdle(run, state), (error) => error.message === 'activity_unverified')
  terminalResult = { truncated: false, terminals: [] }
  agentResult = { truncated: false, agents: [{ state: 'working' }] }
  await assert.rejects(assertIdle(run, state), (error) => error.message === 'active_sessions')
})

test('Manual Recipe idle check uses a verified temporary pairing', async (t) => {
  const host = await listener()
  t.after(() => close(host.server))
  const calls = []
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'port' && args[2] === 'ls') return JSON.stringify([portRow(host.port)])
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'status')
      return runtimeStatus('runtime-1')
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'identity')
      return 'installation-1\n'
    if (tool === 'sbx' && args[4] === '/opt/orca-server/bin/orca-server-start' && args[5] === 'pair')
      return JSON.stringify({ pairingCode: pairing })
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--show-toplevel') return '/work/project\n'
    if (tool === 'sbx' && args[4] === 'git' && args[8] === '--verify' && args[9] === 'HEAD')
      return `${'a'.repeat(40)}\n`
    if (tool === 'orca' && args[0] === 'status' && args[1] === '--pairing-code')
      return runtimeStatus('runtime-1')
    if (tool === 'orca' && args[0] === 'terminal' && args[1] === 'list')
      return JSON.stringify({ ok: true, result: { truncated: false, terminals: [] } })
    if (tool === 'orca' && args[0] === 'agent' && args[1] === 'list')
      return JSON.stringify({ ok: true, result: { truncated: false, agents: [{ state: 'done' }] } })
    throw new Error('unexpected synthetic command')
  }
  const state = recipeState({ runtimeId: 'runtime-1', installationId: 'installation-1' })
  assert.equal(await assertIdle(run, state), true)
  assert.ok(calls.some((call) => call.tool === 'orca' && call.args.includes('--pairing-code')))
  assert.ok(calls.some((call) => call.tool === 'orca' && call.args[0] === 'terminal'))
  assert.ok(calls.some((call) => call.tool === 'orca' && call.args[0] === 'agent'))
})

test('unlink removes only saved environment after sandbox absence and verifies removal', async () => {
  const state = automatedRecipeState({
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/project'
  })
  const calls = []
  let environmentPresent = true
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'ls') return '[]'
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          environments: environmentPresent ? [environment({ hostPort: 49160, name: 'recipe-test' })] : []
        }
      })
    }
    if (tool === 'orca' && args[0] === 'environment' && args[1] === 'rm') {
      assert.deepEqual(args, ['environment', 'rm', '--environment', 'environment-1', '--json'])
      environmentPresent = false
      return JSON.stringify({ ok: true })
    }
    throw new Error('unexpected synthetic command')
  }
  assert.equal(await unlink(run, state), true)
  assert.equal(await unlink(run, state), true)
  assert.equal(calls.filter((call) => call.tool === 'orca' && call.args[1] === 'rm').length, 1)
  assert.equal(calls.filter((call) => call.tool === 'orca' && call.args[1] === 'list').length, 3)
})

test('unlink refuses while exact sandbox remains', async () => {
  const state = automatedRecipeState({
    runtimeId: 'runtime-1',
    installationId: 'installation-1',
    environmentId: 'environment-1',
    workspaceSelector: 'id:repo-1::/work/project'
  })
  const calls = []
  const run = async (tool, args) => {
    calls.push({ tool, args })
    if (tool === 'sbx' && args[1] === 'ls')
      return JSON.stringify([{ id: state.sandboxId, name: state.sandboxName, status: 'stopped' }])
    throw new Error('unexpected synthetic command')
  }
  await assert.rejects(unlink(run, state), (error) => error.message === 'sandbox_present')
  assert.equal(
    calls.some((call) => call.tool === 'orca'),
    false
  )
})
