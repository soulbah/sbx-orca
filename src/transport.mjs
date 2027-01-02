import net from 'node:net'

const helperPath = '/opt/orca-server/bin/orca-server-start'
const maxOutput = 1 << 20
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const pairingPattern = /^orca:\/\/pair\?[^\s\u0000-\u001f]*$/
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function fail(category) {
  throw new Error(category)
}

function validId(value) {
  return typeof value === 'string' && idPattern.test(value)
}

function validPairingCode(value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= 16384 && pairingPattern.test(value)
}

function validRoot(root) {
  if (
    typeof root !== 'string' ||
    !root.startsWith('/') ||
    root === '/' ||
    Buffer.byteLength(root, 'utf8') > 1024
  )
    return false
  if (root.includes('\0') || root.includes('\r') || root.includes('\n')) return false
  return (
    root === root.replace(/\/+/g, '/').replace(/\/$/, '') &&
    root.split('/').every((part) => part !== '.' && part !== '..')
  )
}

function validWorkspaceSelector(value) {
  return (
    typeof value === 'string' &&
    value.startsWith('id:') &&
    value.length <= 4096 &&
    !/[\u0000-\u001f]/.test(value)
  )
}

function automatedRecipe(st) {
  return st?.owner === 'recipe' && st.automated === true
}

function savedEnvironmentOwner(st) {
  return st?.owner === 'mission' || automatedRecipe(st)
}

function validate(run, st, options) {
  if (
    typeof run !== 'function' ||
    !st ||
    typeof st !== 'object' ||
    !validId(st.instanceId) ||
    !['mission', 'recipe'].includes(st.owner) ||
    !validId(st.sandboxName) ||
    st.sandboxName === 'local' ||
    !validId(st.sandboxId) ||
    !validRoot(st.projectRoot) ||
    !Number.isInteger(st.serverPort) ||
    st.serverPort < 1024 ||
    st.serverPort > 65535 ||
    (st.automated !== undefined && typeof st.automated !== 'boolean') ||
    typeof options?.initial !== 'boolean' ||
    typeof options?.restarted !== 'boolean' ||
    (options.initial && options.restarted)
  )
    fail('invalid_request')

  if (options.initial) {
    if (st.runtimeId || st.installationId || st.environmentId || st.workspaceSelector) fail('invalid_request')
  } else if (!validId(st.runtimeId) || !validId(st.installationId)) {
    fail('invalid_request')
  }

  if (st.owner === 'mission' || automatedRecipe(st)) {
    if (options.initial) {
      if (st.environmentId || st.workspaceSelector) fail('invalid_request')
    } else if (
      !validId(st.environmentId) ||
      st.environmentId === 'local' ||
      !validWorkspaceSelector(st.workspaceSelector)
    ) {
      fail('invalid_request')
    }
  } else if (st.owner === 'recipe' && (st.environmentId || st.workspaceSelector)) {
    fail('invalid_request')
  }
  if (st.owner === 'recipe') {
    const url = st.git?.url
    const commit = st.git?.commit
    if (typeof url !== 'string' || Buffer.byteLength(url, 'utf8') > 4096) fail('invalid_request')
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      fail('invalid_request')
    }
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !parsed.pathname ||
      typeof commit !== 'string' ||
      !commitPattern.test(commit)
    ) {
      fail('invalid_request')
    }
  }
}

async function command(run, tool, args, timeout, category = 'command_failed') {
  let output
  try {
    output = await run(tool, args, { input: '', timeout })
  } catch {
    fail(category)
  }
  if (typeof output !== 'string' || Buffer.byteLength(output, 'utf8') > maxOutput) fail('malformed_output')
  return output
}

function json(text) {
  try {
    return JSON.parse(text)
  } catch {
    fail('malformed_output')
  }
}

function runtimeFrom(text, expectedRuntimeId) {
  const response = json(text)
  const runtime = response?.result?.runtime
  if (
    response?.ok !== true ||
    runtime?.state !== 'ready' ||
    runtime?.reachable !== true ||
    !validId(runtime.runtimeId)
  ) {
    fail('runtime_unready')
  }
  if (expectedRuntimeId && runtime.runtimeId !== expectedRuntimeId) fail('identity_mismatch')
  return runtime.runtimeId
}

function installationFrom(text) {
  const value = text.trim()
  if (!validId(value) || /[\r\n]/.test(value)) fail('identity_mismatch')
  return value
}

function jsonObjects(text) {
  const found = []
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue
    let depth = 0
    let quoted = false
    let escaped = false
    for (let end = start; end < text.length; end++) {
      const char = text[end]
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
        continue
      }
      if (char === '"') quoted = true
      else if (char === '{') depth++
      else if (char === '}' && --depth === 0) {
        try {
          found.push(JSON.parse(text.slice(start, end + 1)))
        } catch {}
        start = end
        break
      }
    }
  }
  return found
}

function pairingCode(text, root) {
  const codes = new Set()
  for (const object of jsonObjects(text)) {
    if (Object.hasOwn(object, 'ok') && object.ok !== true) continue
    if (root && (object.schemaVersion !== 1 || object.projectRoot !== root)) continue
    const result = object.result && typeof object.result === 'object' ? object.result : {}
    for (const value of [
      object.pairingCode,
      object.pairingUrl,
      object.accessLink,
      result.pairingCode,
      result.pairingUrl,
      result.accessLink
    ]) {
      if (validPairingCode(value)) codes.add(value)
    }
  }
  if (codes.size !== 1) fail('pairing_failed')
  return [...codes][0]
}

function rowsFrom(value, depth = 0) {
  if (depth > 4) fail('malformed_output')
  if (Array.isArray(value)) return value
  if (!value || typeof value !== 'object') fail('malformed_output')
  if (Array.isArray(value.ports)) return value.ports
  if (value.result !== undefined) return rowsFrom(value.result, depth + 1)
  fail('malformed_output')
}

function alias(obj, keys) {
  const values = keys.filter((key) => Object.hasOwn(obj, key)).map((key) => obj[key])
  if (values.length > 1 && values.some((value) => JSON.stringify(value) !== JSON.stringify(values[0])))
    fail('malformed_output')
  return values[0]
}

function portNumber(value, required) {
  if (value === undefined || value === null || value === '' || String(value).toLowerCase() === 'none') {
    if (required) fail('malformed_output')
    return null
  }
  if (typeof value !== 'number' && typeof value !== 'string') fail('malformed_output')
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(number) || number < 1 || number > 65535) fail('malformed_output')
  return number
}

function decodePort(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail('malformed_output')
  const sandboxPort = portNumber(
    alias(row, ['sandboxPort', 'sandbox_port', 'SandboxPort', 'containerPort', 'container_port']),
    true
  )
  let protocol = alias(row, ['protocol', 'Protocol'])
  const rawHost = alias(row, ['hostIP', 'hostIp', 'host_ip', 'HostIP'])
  const rawPort = alias(row, ['hostPort', 'host_port', 'HostPort'])
  if (rawHost != null && typeof rawHost !== 'string') fail('malformed_output')
  const hostIP =
    rawHost === null || rawHost === undefined || rawHost === '' || String(rawHost).toLowerCase() === 'none'
      ? null
      : rawHost
  const hostPort = portNumber(rawPort, false)
  if ((hostIP === null) !== (hostPort === null) || typeof protocol !== 'string') fail('malformed_output')
  const activeValue = alias(row, ['active', 'isActive', 'is_active', 'Active'])
  let active
  if (activeValue === undefined) active = hostIP !== null
  else if (activeValue === true || activeValue === 'active') active = true
  else if (activeValue === false || activeValue === 'inactive') active = false
  else fail('malformed_output')
  if (active && hostIP === null) fail('malformed_output')
  if (protocol === 'tcp' && hostIP && net.isIP(hostIP) === 4) protocol = 'tcp4'
  return { sandboxPort, protocol, hostIP, hostPort, active }
}

function decodePorts(text) {
  const rows = rowsFrom(json(text))
  if (rows.length > 256) fail('malformed_output')
  return rows.map(decodePort)
}

async function portRows(run, st) {
  const text = await command(run, 'sbx', ['--no-input', 'port', 'ls', st.sandboxName, '--json'], 30000)
  return decodePorts(text)
}

function mappingFor(rows, guestPort) {
  const active = rows.filter((row) => row.sandboxPort === guestPort && row.active)
  if (active.length !== 1) fail('port_unavailable')
  const mapping = active[0]
  if (mapping.protocol !== 'tcp4' || mapping.hostIP !== '127.0.0.1' || !mapping.hostPort)
    fail('port_unavailable')
  return mapping
}

function guestMappings(rows, guestPort) {
  const relevant = rows.filter((row) => row.sandboxPort === guestPort)
  const active = relevant.filter((row) => row.active)
  if (active.length > 1 || active.some((row) => row.protocol !== 'tcp4' || row.hostIP !== '127.0.0.1'))
    fail('port_unavailable')
  return active[0] ?? null
}

async function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.close(() => resolve(true))
    })
  })
}

async function verifyListener(port) {
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const timer = setTimeout(() => socket.destroy(new Error('timeout')), 1000)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve()
    })
    socket.once('error', () => {
      clearTimeout(timer)
      reject(new Error('unreachable'))
    })
  }).catch(() => fail('port_unavailable'))
}

async function publishDynamic(run, st) {
  await command(
    run,
    'sbx',
    ['--no-input', 'port', 'publish', st.sandboxName, `${st.serverPort}/tcp4`, '--json'],
    30000,
    'port_publish_uncertain'
  )
  const mapping = mappingFor(await portRows(run, st), st.serverPort)
  await verifyListener(mapping.hostPort)
  return mapping
}

async function restoreSavedPort(run, st, hostPort, restarted) {
  const current = guestMappings(await portRows(run, st), st.serverPort)
  if (current?.hostPort === hostPort) {
    await verifyListener(hostPort)
    return current
  }
  if (!restarted) fail('port_unavailable')
  if (!(await isPortFree(hostPort))) fail('port_unavailable')
  if (current) {
    await command(
      run,
      'sbx',
      [
        '--no-input',
        'port',
        'unpublish',
        st.sandboxName,
        `127.0.0.1:${current.hostPort}:${st.serverPort}/tcp4`,
        '--json'
      ],
      30000,
      'port_restore_uncertain'
    )
    if (guestMappings(await portRows(run, st), st.serverPort)) fail('port_restore_uncertain')
  }
  try {
    await command(
      run,
      'sbx',
      [
        '--no-input',
        'port',
        'publish',
        st.sandboxName,
        `127.0.0.1:${hostPort}:${st.serverPort}/tcp4`,
        '--json'
      ],
      30000,
      'port_restore_uncertain'
    )
    const restored = mappingFor(await portRows(run, st), st.serverPort)
    if (restored.hostPort !== hostPort) fail('port_restore_uncertain')
    await verifyListener(hostPort)
    return restored
  } catch {
    if (current) {
      try {
        await command(
          run,
          'sbx',
          [
            '--no-input',
            'port',
            'publish',
            st.sandboxName,
            `127.0.0.1:${current.hostPort}:${st.serverPort}/tcp4`,
            '--json'
          ],
          30000,
          'port_restore_uncertain'
        )
      } catch {}
    }
    fail('port_restore_uncertain')
  }
}

async function helper(run, st, args, timeout = 30000) {
  return command(
    run,
    'sbx',
    ['--no-input', 'exec', '--no-progress', st.sandboxName, helperPath, ...args],
    timeout
  )
}

async function localRuntime(run, st) {
  return runtimeFrom(await helper(run, st, ['status']), '')
}

async function localInstallation(run, st) {
  return installationFrom(await helper(run, st, ['identity']))
}

async function startServer(run, st, mode, mapping) {
  const address = `127.0.0.1:${mapping.hostPort}`
  return helper(run, st, ['start', mode, String(st.serverPort), st.projectRoot, address], 120000)
}

async function newPairing(run, st, mapping) {
  return pairingCode(await helper(run, st, ['pair', `127.0.0.1:${mapping.hostPort}`]), '')
}

async function verifyPairing(run, code, runtimeId) {
  const text = await command(
    run,
    'orca',
    ['status', '--pairing-code', code, '--json'],
    30000,
    'pairing_failed'
  )
  try {
    runtimeFrom(text, runtimeId)
  } catch {
    fail('pairing_failed')
  }
}

function envList(text) {
  const response = json(text)
  if (
    response?.ok !== true ||
    !Array.isArray(response?.result?.environments) ||
    response.result.truncated === true ||
    response.result.environments.length > 1024
  ) {
    fail('malformed_output')
  }
  return response.result.environments
}

async function listEnvironments(run, timeout = 30000) {
  return envList(await command(run, 'orca', ['environment', 'list', '--json'], timeout))
}

function environmentEndpoint(env) {
  const endpoints = Array.isArray(env.endpoints) ? env.endpoints : []
  const websocket = endpoints.filter((item) => item?.kind === 'websocket')
  if (websocket.length !== 1 || typeof websocket[0].endpoint !== 'string') fail('environment_mismatch')
  const match = /^ws:\/\/127\.0\.0\.1:([0-9]{1,5})$/.exec(websocket[0].endpoint)
  if (!match) fail('environment_mismatch')
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('environment_mismatch')
  return port
}

function relatedEnvironments(list, st) {
  return list.filter(
    (env) =>
      env?.id === st.environmentId ||
      env?.name === st.sandboxName ||
      env?.runtimeId === st.runtimeId ||
      env?.installationId === st.installationId
  )
}
function exactEnvironment(list, st, allowRotation) {
  const collisions = relatedEnvironments(list, st)
  if (collisions.length !== 1) fail('environment_mismatch')
  const env = collisions[0]
  if (
    env.id !== st.environmentId ||
    env.name !== st.sandboxName ||
    !validId(env.installationId) ||
    env.installationId !== st.installationId ||
    !validId(env.runtimeId) ||
    (!allowRotation && env.runtimeId !== st.runtimeId)
  ) {
    fail('environment_mismatch')
  }
  return env
}

async function remoteRuntime(run, environmentId, runtimeId = '') {
  const text = await command(run, 'orca', ['status', '--environment', environmentId, '--json'], 30000)
  return runtimeFrom(text, runtimeId)
}

function parseAddedEnvironment(text, name, runtimeId, existingIDs) {
  const response = json(text)
  const result = response?.result
  const env = result?.environment
  if (
    response?.ok !== true ||
    !validId(env?.id) ||
    env.name !== name ||
    (env.runtimeId != null && env.runtimeId !== runtimeId) ||
    existingIDs.has(env.id) ||
    (result.updatedExisting !== undefined && result.updatedExisting !== false) ||
    (env.installationId != null && !validId(env.installationId))
  )
    fail('environment_conflict')
  return env
}

async function pairMission(run, st, code, runtimeId) {
  await verifyPairing(run, code, runtimeId)
  const before = await listEnvironments(run)
  for (const env of before) {
    if (
      !validId(env?.id) ||
      typeof env?.name !== 'string' ||
      !env.name ||
      !validId(env.runtimeId) ||
      (env.installationId != null && !validId(env.installationId))
    )
      fail('environment_conflict')
    if (env.name === st.sandboxName || env.runtimeId === runtimeId) fail('environment_conflict')
  }
  const added = parseAddedEnvironment(
    await command(
      run,
      'orca',
      ['environment', 'add', '--name', st.sandboxName, '--pairing-code', code, '--json'],
      60000,
      'environment_conflict'
    ),
    st.sandboxName,
    runtimeId,
    new Set(before.map((env) => env.id))
  )
  const observedRuntime = await waitRemoteRuntime(run, added.id, runtimeId)
  const saved = await waitSavedEnvironment(
    run,
    added.id,
    st.sandboxName,
    observedRuntime,
    added.installationId ?? ''
  )
  if (!validId(saved.installationId)) fail('environment_mismatch')
  return { environmentId: added.id, installationId: saved.installationId }
}

async function waitRemoteRuntime(run, environmentId, runtimeId) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await remoteRuntime(run, environmentId, runtimeId)
    } catch (error) {
      if (error?.message === 'identity_mismatch') fail('identity_mismatch')
    }
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 250))
  }
  fail('runtime_unready')
}

async function waitSavedEnvironment(run, environmentId, name, runtimeId, installationId) {
  // Orca can report a ready runtime before it persists the installation ID.
  // Only retry the read. The registration may already have taken effect.
  const deadline = performance.now() + 10000
  let expectedInstallation = installationId
  for (let attempt = 0; ; attempt++) {
    if (attempt) {
      const delay = attempt <= 6 ? 250 : 1000
      if (performance.now() + delay >= deadline) break
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    const remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) break
    let list
    try {
      list = await listEnvironments(run, remaining)
    } catch (error) {
      if (error?.message !== 'command_failed') fail('environment_mismatch')
      continue
    }
    const matches = list.filter(
      (env) => env?.id === environmentId || env?.name === name || env?.runtimeId === runtimeId
    )
    if (matches.length > 1 || matches.some((env) => env.id !== environmentId || env.name !== name))
      fail('environment_conflict')
    if (matches.length === 1) {
      const env = matches[0]
      if (env.runtimeId != null && env.runtimeId !== runtimeId) fail('environment_mismatch')
      if (env.installationId != null) {
        if (!validId(env.installationId) || (expectedInstallation && env.installationId !== expectedInstallation))
          fail('environment_mismatch')
        expectedInstallation = env.installationId
      }
      if (validId(env.runtimeId) && validId(env.installationId)) return env
    }
  }
  fail('environment_mismatch')
}

async function findWorkspace(run, st) {
  const response = json(
    await command(
      run,
      'orca',
      ['repo', 'list', '--environment', st.environmentId, '--json'],
      30000,
      'workspace_incomplete'
    )
  )
  const repos = response?.result?.repos
  if (
    response?.ok !== true ||
    response?.result?.truncated === true ||
    !Array.isArray(repos) ||
    repos.length > 4096
  ) {
    fail('workspace_incomplete')
  }
  const atRoot = repos.filter((repo) => repo?.path === st.projectRoot)
  const expectedKind = st.owner === 'mission' ? 'folder' : 'git'
  if (atRoot.length > 1 || atRoot.some((repo) => repo.kind !== expectedKind || !validId(repo.id)))
    fail('workspace_incomplete')
  if (atRoot.length === 1) return atRoot[0].id
  return ''
}

async function readWorktree(run, st, repoId) {
  const response = json(
    await command(
      run,
      'orca',
      ['worktree', 'list', '--repo', `id:${repoId}`, '--environment', st.environmentId, '--json'],
      30000,
      'workspace_incomplete'
    )
  )
  const result = response?.result
  if (
    response?.ok !== true ||
    result?.truncated !== false ||
    !Array.isArray(result.worktrees) ||
    result.worktrees.length > 4096
  ) {
    fail('workspace_incomplete')
  }
  const matches = result.worktrees.filter((item) => item?.repoId === repoId && item?.path === st.projectRoot)
  if (matches.length !== 1 || matches[0].id !== `${repoId}::${st.projectRoot}`) fail('workspace_incomplete')
  return `id:${matches[0].id}`
}

async function ensureWorkspace(run, st) {
  let repoId = await findWorkspace(run, st)
  if (!repoId) {
    // Orca may assign a new repo ID on add. Never replace a saved binding.
    if (st.workspaceSelector) fail('workspace_incomplete')
    const args = [
      'repo',
      'add',
      '--environment',
      st.environmentId,
      '--path',
      st.projectRoot,
      ...(st.owner === 'mission' ? ['--kind', 'folder'] : []),
      '--json'
    ]
    const result = json(await command(run, 'orca', args, 60000, 'workspace_incomplete'))
    if (result?.ok !== true) fail('workspace_incomplete')
    repoId = await findWorkspace(run, st)
    if (!repoId) fail('workspace_incomplete')
  }
  const selector = await readWorktree(run, st, repoId)
  if (st.workspaceSelector && selector !== st.workspaceSelector) fail('workspace_incomplete')
  return selector
}

async function verifyGitWorktree(run, st) {
  const root = await command(
    run,
    'sbx',
    [
      '--no-input',
      'exec',
      '--no-progress',
      st.sandboxName,
      'git',
      '-C',
      st.projectRoot,
      'rev-parse',
      '--show-toplevel'
    ],
    30000,
    'workspace_incomplete'
  )
  const head = await command(
    run,
    'sbx',
    [
      '--no-input',
      'exec',
      '--no-progress',
      st.sandboxName,
      'git',
      '-C',
      st.projectRoot,
      'rev-parse',
      '--verify',
      'HEAD'
    ],
    30000,
    'workspace_incomplete'
  )
  if (root.trim() !== st.projectRoot || head.trim() !== st.git.commit) fail('workspace_incomplete')
}

async function verifyPort(run, st, hostPort) {
  const mapping = mappingFor(await portRows(run, st), st.serverPort)
  if (mapping.hostPort !== hostPort) fail('port_unavailable')
  await verifyListener(hostPort)
  return mapping
}

export async function verifyMission(run, st) {
  if (!savedEnvironmentOwner(st)) fail('invalid_request')
  validate(run, st, { initial: false, restarted: false })
  const env = exactEnvironment(await listEnvironments(run), st, false)
  const hostPort = environmentEndpoint(env)
  await verifyPort(run, st, hostPort)
  await remoteRuntime(run, st.environmentId, st.runtimeId)
  const repoId = await findWorkspace(run, st)
  if (!repoId || (await readWorktree(run, st, repoId)) !== st.workspaceSelector) fail('workspace_incomplete')
  if (automatedRecipe(st)) await verifyGitWorktree(run, st)
  return {
    runtimeId: st.runtimeId,
    installationId: st.installationId,
    environmentId: st.environmentId,
    workspaceSelector: st.workspaceSelector
  }
}

function nativeRows(text, key) {
  const response = json(text)
  const result = response?.result
  const rows = result?.[key]
  if (
    response?.ok !== true ||
    !result ||
    typeof result !== 'object' ||
    result.truncated !== false ||
    !Array.isArray(rows) ||
    rows.length > 4096
  ) {
    fail('activity_unverified')
  }
  return rows
}

async function activityRows(run, commandName, st, auth) {
  const args = [commandName, 'list', ...auth]
  // Other worktrees can share this server. Check the entire runtime.
  args.push('--json')
  const text = await command(run, 'orca', args, 30000, 'activity_unverified')
  return nativeRows(text, commandName === 'terminal' ? 'terminals' : 'agents')
}

export async function assertIdle(run, st) {
  if (savedEnvironmentOwner(st)) {
    await verifyMission(run, st)
  } else {
    validate(run, st, { initial: false, restarted: false })
    if (st.owner !== 'recipe') fail('invalid_request')
    const mapping = mappingFor(await portRows(run, st), st.serverPort)
    const runtimeId = await localRuntime(run, st)
    const installationId = await localInstallation(run, st)
    if (runtimeId !== st.runtimeId || installationId !== st.installationId) fail('identity_mismatch')
    await verifyPort(run, st, mapping.hostPort)
    await verifyGitWorktree(run, st)
    const code = await newPairing(run, st, mapping)
    await verifyPairing(run, code, runtimeId)
    const auth = ['--pairing-code', code]
    const terminals = await activityRows(run, 'terminal', st, auth)
    const agents = await activityRows(run, 'agent', st, auth)
    if (terminals.length) fail('active_sessions')
    assertNoLiveAgents(agents)
    return true
  }

  const auth = ['--environment', st.environmentId]
  const terminals = await activityRows(run, 'terminal', st, auth)
  const agents = await activityRows(run, 'agent', st, auth)
  if (terminals.length) fail('active_sessions')
  assertNoLiveAgents(agents)
  return true
}

function assertNoLiveAgents(agents) {
  for (const agent of agents) {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) fail('activity_unverified')
    const state = agent.state ?? agent.status
    if (!['working', 'blocked', 'waiting', 'done'].includes(state)) fail('activity_unverified')
    if (Object.hasOwn(agent, 'live') && typeof agent.live !== 'boolean') fail('activity_unverified')
    if (state !== 'done' || agent.live === true) fail('active_sessions')
  }
}

async function verifySandboxAbsent(run, st) {
  const rows = json(await command(run, 'sbx', ['--no-input', 'ls', '--json'], 30000))
  if (!Array.isArray(rows) || rows.length > 10000) fail('sandbox_unverified')
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !validId(row.id) || !validId(row.name)) {
      fail('sandbox_unverified')
    }
    if (row.id === st.sandboxId || row.name === st.sandboxName) fail('sandbox_present')
  }
}

export async function unlink(run, st) {
  if (!savedEnvironmentOwner(st)) fail('invalid_request')
  validate(run, st, { initial: false, restarted: false })
  await verifySandboxAbsent(run, st)
  const saved = await listEnvironments(run)
  if (!relatedEnvironments(saved, st).length) return true
  exactEnvironment(saved, st, false)
  const removed = json(
    await command(
      run,
      'orca',
      ['environment', 'rm', '--environment', st.environmentId, '--json'],
      60000,
      'environment_mismatch'
    )
  )
  if (removed?.ok !== true) fail('environment_mismatch')
  const remaining = relatedEnvironments(await listEnvironments(run), st)
  if (remaining.length) fail('environment_mismatch')
  return true
}

async function missionBinding(run, st, restarted) {
  const env = exactEnvironment(await listEnvironments(run), st, restarted)
  return { env, hostPort: environmentEndpoint(env) }
}

async function startOrReuse(run, st, mode, initial, restarted, mapping) {
  let runtimeId = ''
  let installationId = ''
  let helperInstallation = ''
  try {
    runtimeId = await localRuntime(run, st)
  } catch {}
  if (runtimeId) {
    if (initial) fail('identity_mismatch')
    helperInstallation = await localInstallation(run, st)
    if (!savedEnvironmentOwner(st)) installationId = helperInstallation
    if (runtimeId !== st.runtimeId && !restarted) fail('identity_mismatch')
    if (!savedEnvironmentOwner(st) && installationId !== st.installationId) fail('identity_mismatch')
  } else {
    let startOutput
    let startFailed = false
    try {
      startOutput = await startServer(run, st, mode, mapping)
    } catch {
      startFailed = true
    }
    if (startFailed && initial) fail('runtime_unready')
    runtimeId = await localRuntime(run, st)
    helperInstallation = await localInstallation(run, st)
    if (!savedEnvironmentOwner(st)) installationId = helperInstallation
    if (!initial && runtimeId !== st.runtimeId && !restarted) fail('identity_mismatch')
    if (!initial && installationId && installationId !== st.installationId) fail('identity_mismatch')
    return { runtimeId, installationId, startOutput }
  }
  return { runtimeId, installationId, startOutput: '' }
}

export async function connect(run, st, options = {}) {
  const initial = options?.initial ?? false
  const restarted = options?.restarted ?? false
  validate(run, st, { initial, restarted })
  let priorBinding
  let mapping
  if (savedEnvironmentOwner(st) && !initial) {
    priorBinding = await missionBinding(run, st, restarted)
    mapping = await restoreSavedPort(run, st, priorBinding.hostPort, restarted)
  } else {
    mapping = await publishDynamic(run, st)
  }

  const started = await startOrReuse(run, st, st.owner, initial, restarted, mapping)
  const runtimeId = started.runtimeId
  let installationId = started.installationId
  let code = ''
  if ((st.owner === 'recipe' && !automatedRecipe(st)) || initial) {
    try {
      const offer = pairingCode(started.startOutput, st.owner === 'recipe' ? st.projectRoot : '')
      code = offer
    } catch {
      code = await newPairing(run, st, mapping)
    }
    await verifyPairing(run, code, runtimeId)
  }

  if (st.owner === 'recipe' && !automatedRecipe(st)) {
    return { runtimeId, installationId, pairingCode: code }
  }

  let environmentId = st.environmentId
  if (initial) {
    const paired = await pairMission(run, st, code, runtimeId)
    environmentId = paired.environmentId
    installationId = paired.installationId
  } else {
    if (!priorBinding || priorBinding.env.installationId !== st.installationId) fail('environment_mismatch')
    await waitRemoteRuntime(run, environmentId, runtimeId)
    await waitSavedEnvironment(run, environmentId, st.sandboxName, runtimeId, st.installationId)
    installationId = st.installationId
  }
  const workspaceSelector = await ensureWorkspace(run, { ...st, environmentId, runtimeId, installationId })
  const evidence = { runtimeId, installationId, environmentId, workspaceSelector }
  await verifyMission(run, { ...st, ...evidence })
  return evidence
}
