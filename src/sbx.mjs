import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { identityLines } from './approval.mjs'

const MAX_FILE = 1 << 20
const MAX_OUTPUT = 1 << 20
const MAX_ROWS = 10000
const MAX_DEPTH = 64
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const CATEGORIES = new Set([
  'approval_required',
  'command_failed',
  'cloud_access_required',
  'host_commands',
  'identity_conflict',
  'invalid_input',
  'name_conflict',
  'not_found',
  'plan_mismatch',
  'state_conflict',
  'uncertain',
  'unsafe_state',
  'unsupported'
])

function fail(category) {
  throw new Error(category)
}

function safeError(error, fallback = 'command_failed') {
  if (error instanceof Error && CATEGORIES.has(error.message)) return error
  return new Error(fallback)
}

function validName(name) {
  if (typeof name !== 'string' || !NAME.test(name)) fail('invalid_input')
}

async function orderedFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 32) fail('invalid_input')
  const result = []
  const seen = new Set()
  for (const file of files) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') || file.length > 4096) {
      fail('invalid_input')
    }
    let resolved
    let info
    try {
      resolved = await realpath(file)
      info = await lstat(resolved)
    } catch {
      fail('invalid_input')
    }
    if (!info.isFile() || info.size > MAX_FILE || seen.has(resolved)) fail('invalid_input')
    seen.add(resolved)
    result.push(resolved)
  }
  return result
}

function parseStrictJSON(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_OUTPUT) fail('command_failed')
  let at = 0
  const whitespace = () => {
    while (at < text.length && /[\t\n\r ]/.test(text[at])) at++
  }
  const parseString = () => {
    const start = at
    if (text[at] !== '"') fail('command_failed')
    at++
    while (at < text.length) {
      const code = text.charCodeAt(at)
      if (code === 34) {
        at++
        try {
          return JSON.parse(text.slice(start, at))
        } catch {
          fail('command_failed')
        }
      }
      if (code < 32) fail('command_failed')
      if (code === 92) {
        at++
        if (at >= text.length) fail('command_failed')
        if (text[at] === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at + 1, at + 5))) fail('command_failed')
          at += 5
        } else {
          if (!'"\\/bfnrt'.includes(text[at])) fail('command_failed')
          at++
        }
      } else {
        at++
      }
    }
    fail('command_failed')
  }
  const value = (depth) => {
    if (depth > MAX_DEPTH) fail('unsupported')
    whitespace()
    const current = text[at]
    if (current === '"') return parseString()
    if (current === '{') {
      at++
      whitespace()
      const object = Object.create(null)
      const keys = new Set()
      if (text[at] === '}') {
        at++
        return object
      }
      while (at < text.length) {
        whitespace()
        const key = parseString()
        if (keys.has(key)) fail('command_failed')
        keys.add(key)
        whitespace()
        if (text[at++] !== ':') fail('command_failed')
        object[key] = value(depth + 1)
        whitespace()
        if (text[at] === '}') {
          at++
          return object
        }
        if (text[at++] !== ',') fail('command_failed')
      }
      fail('command_failed')
    }
    if (current === '[') {
      at++
      whitespace()
      const array = []
      if (text[at] === ']') {
        at++
        return array
      }
      while (at < text.length) {
        array.push(value(depth + 1))
        whitespace()
        if (text[at] === ']') {
          at++
          return array
        }
        if (text[at++] !== ',') fail('command_failed')
      }
      fail('command_failed')
    }
    const start = at
    while (at < text.length && !/[\t\n\r ,\]}]/.test(text[at])) at++
    if (start === at) fail('command_failed')
    const token = text.slice(start, at)
    if (!/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/.test(token)) {
      fail('command_failed')
    }
    try {
      return JSON.parse(token)
    } catch {
      fail('command_failed')
    }
  }

  const parsed = value(0)
  whitespace()
  if (at !== text.length) fail('command_failed')
  return parsed
}

async function invoke(runCommand, args) {
  if (typeof runCommand !== 'function') fail('invalid_input')
  try {
    const output = await runCommand('sbx', args, { timeout: 120000 })
    if (typeof output !== 'string' || Buffer.byteLength(output, 'utf8') > MAX_OUTPUT) fail('command_failed')
    return output
  } catch (error) {
    throw safeError(error)
  }
}

function stateOf(value) {
  if (typeof value !== 'string') fail('unsupported')
  const normalized = value.trim().toLowerCase()
  if (normalized !== 'running' && normalized !== 'stopped') fail('unsupported')
  return normalized
}

async function listByName(runCommand, name) {
  const output = await invoke(runCommand, ['--no-input', 'ls', '--json'])
  const rows = parseStrictJSON(output)
  if (!Array.isArray(rows)) fail('command_failed')
  if (rows.length > MAX_ROWS) fail('unsupported')
  let found = null
  for (const row of rows) {
    if (
      row === null ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      typeof row.name !== 'string' ||
      row.name.length === 0
    )
      fail('unsupported')
    if (row.name !== name) continue
    if (
      typeof row.id !== 'string' ||
      !ID.test(row.id) ||
      typeof row.status !== 'string' ||
      row.status.length === 0
    ) {
      fail('unsupported')
    }
    const detached = Object.hasOwn(row, 'detached') ? row.detached : false
    if (typeof detached !== 'boolean') fail('unsupported')
    const current = { id: row.id, name: row.name, state: stateOf(row.status), detached }
    if (found !== null) fail('identity_conflict')
    found = current
  }
  return found
}

function inspectionFrom(value, expectedName) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('command_failed')
  if (
    typeof value.name !== 'string' ||
    typeof value.id !== 'string' ||
    !ID.test(value.id) ||
    typeof value.working_dir !== 'string' ||
    !Array.isArray(value.host_mounts) ||
    !Array.isArray(value.runtime_mounts) ||
    !Number.isSafeInteger(value.sessions) ||
    value.sessions < 0
  ) {
    fail('unsupported')
  }
  if (Object.hasOwn(value, 'mount_policy_denied') && value.mount_policy_denied === true) fail('unsafe_state')
  if (
    Object.hasOwn(value, 'mount_policy_denied') &&
    value.mount_policy_denied !== null &&
    typeof value.mount_policy_denied !== 'boolean'
  )
    fail('unsupported')
  const detached = Object.hasOwn(value, 'detached') ? value.detached : false
  if (typeof detached !== 'boolean') fail('unsupported')
  if (value.name !== expectedName) fail('identity_conflict')
  return {
    id: value.id,
    name: value.name,
    state: stateOf(value.state),
    sessions: value.sessions,
    detached
  }
}

export async function inspect(runCommand, name) {
  validName(name)
  const before = await listByName(runCommand, name)
  if (before === null) return null
  const output = await invoke(runCommand, ['--no-input', 'inspect', name, '--json'])
  const inspection = inspectionFrom(parseStrictJSON(output), name)
  if (
    before.id !== inspection.id ||
    before.state !== inspection.state ||
    before.detached !== inspection.detached
  ) {
    fail('identity_conflict')
  }
  const after = await listByName(runCommand, name)
  if (
    after === null ||
    after.id !== inspection.id ||
    after.state !== inspection.state ||
    after.detached !== inspection.detached
  ) {
    fail('identity_conflict')
  }
  return inspection
}

function splitApprovalStatus(planText) {
  if (
    typeof planText !== 'string' ||
    planText.length === 0 ||
    Buffer.byteLength(planText, 'utf8') > MAX_OUTPUT
  ) {
    fail('unsupported')
  }
  const trailingNewline = planText.endsWith('\n')
  const lines = planText.split('\n')
  if (trailingNewline) lines.pop()
  if (lines.length === 0) fail('unsupported')
  const last = lines.length - 1
  const line = lines[last]
  const markers = [
    ['  ✓ already approved — applying ', true],
    ['  ○ not approved yet — applying ', false]
  ]
  const marker = markers.find(([prefix]) => line.startsWith(prefix))
  if (marker === undefined || line.slice(marker[0].length).length === 0) fail('unsupported')
  lines[last] = `  — applying ${line.slice(marker[0].length)}`
  return { canonical: `${lines.join('\n')}${trailingNewline ? '\n' : ''}`, approved: marker[1] }
}

async function planOutput(runCommand, name, files) {
  const full = await invoke(runCommand, ['--no-input', 'env', 'plan', '--name', name, ...files])
  const skipped = await invoke(runCommand, [
    '--no-input',
    'env',
    'plan',
    '--skip-host-commands',
    '--name',
    name,
    ...files
  ])
  const normalizedFull = splitApprovalStatus(full)
  const normalizedSkipped = splitApprovalStatus(skipped)
  if (normalizedFull.canonical !== normalizedSkipped.canonical) fail('host_commands')
  return full
}

export async function plan(runCommand, name, files) {
  validName(name)
  const paths = await orderedFiles(files)
  return planOutput(runCommand, name, paths)
}

async function finishCreate(runCommand, name, onCreated) {
  try {
    const created = await inspect(runCommand, name)
    if (
      created === null ||
      !UUID.test(created.id) ||
      (created.state !== 'running' && created.state !== 'stopped') ||
      created.sessions !== 0
    )
      fail('uncertain')
    if (onCreated !== undefined) await onCreated(created.id)
    await invoke(runCommand, ['--no-input', 'run', '--detach', '--name', name])
    const after = await inspect(runCommand, name)
    if (after === null || after.id !== created.id || after.state !== 'running' || !after.detached)
      fail('uncertain')
    return created.id
  } catch {
    fail('uncertain')
  }
}

export async function create(runCommand, name, files, approvedPlan, onCreated) {
  validName(name)
  if (typeof approvedPlan !== 'string' || Buffer.byteLength(approvedPlan, 'utf8') > MAX_OUTPUT)
    fail('approval_required')
  if (onCreated !== undefined && typeof onCreated !== 'function') fail('invalid_input')
  const paths = await orderedFiles(files)
  const currentText = await planOutput(runCommand, name, paths)
  if (approvedPlan !== currentText) fail('plan_mismatch')
  const before = await inspect(runCommand, name)
  if (before !== null) fail('name_conflict')
  try {
    await invoke(runCommand, [
      '--no-input',
      'env',
      'create',
      '--force',
      '--skip-host-commands',
      '--name',
      name,
      ...paths
    ])
  } catch {
    fail('uncertain')
  }
  return finishCreate(runCommand, name, onCreated)
}

export async function restart(runCommand, st, files) {
  if (st === null || typeof st !== 'object' || Array.isArray(st)) fail('invalid_input')
  validName(st.sandboxName)
  if (typeof st.sandboxId !== 'string' || !ID.test(st.sandboxId)) fail('invalid_input')
  const paths = await orderedFiles(files)
  const before = await inspect(runCommand, st.sandboxName)
  if (before === null) fail('not_found')
  if (before.id !== st.sandboxId) fail('identity_conflict')
  if (before.state === 'running') return before
  if (before.state !== 'stopped' || before.sessions !== 0) fail('state_conflict')
  await planOutput(runCommand, st.sandboxName, paths)
  try {
    await invoke(runCommand, ['--no-input', 'run', '--detach', '--name', st.sandboxName])
  } catch {
    fail('uncertain')
  }
  try {
    const after = await inspect(runCommand, st.sandboxName)
    if (after === null || after.id !== st.sandboxId || after.state !== 'running' || !after.detached)
      fail('uncertain')
    return after
  } catch {
    fail('uncertain')
  }
}

export async function suspend(runCommand, st) {
  if (st === null || typeof st !== 'object' || Array.isArray(st)) fail('invalid_input')
  validName(st.sandboxName)
  if (typeof st.sandboxId !== 'string' || !ID.test(st.sandboxId)) fail('invalid_input')

  const before = await inspect(runCommand, st.sandboxName)
  if (before === null) fail('not_found')
  if (before.id !== st.sandboxId) fail('identity_conflict')
  if (before.sessions !== 0) fail('state_conflict')
  if (before.state === 'stopped') return before
  if (before.state !== 'running') fail('state_conflict')

  try {
    await invoke(runCommand, ['--no-input', 'stop', st.sandboxName])
    const after = await inspect(runCommand, st.sandboxName)
    if (after === null || after.id !== st.sandboxId || after.state !== 'stopped' || after.sessions !== 0) {
      fail('uncertain')
    }
    return after
  } catch {
    fail('uncertain')
  }
}

export async function remove(runCommand, st, files) {
  if (st === null || typeof st !== 'object' || Array.isArray(st)) fail('invalid_input')
  validName(st.sandboxName)
  if (typeof st.sandboxId !== 'string' || !ID.test(st.sandboxId)) fail('invalid_input')
  const paths = await orderedFiles(files)

  const before = await inspect(runCommand, st.sandboxName)
  if (before === null) fail('not_found')
  if (before.id !== st.sandboxId) fail('identity_conflict')
  if (before.state !== 'stopped' || before.sessions !== 0) fail('state_conflict')

  try {
    await invoke(runCommand, [
      '--no-input',
      'env',
      'rm',
      '--force',
      '--skip-host-commands',
      '--name',
      st.sandboxName,
      ...paths
    ])
    if ((await inspect(runCommand, st.sandboxName)) !== null) fail('uncertain')
    return true
  } catch {
    fail('uncertain')
  }
}

export async function cloudPlan(runCommand, name, files) {
  validName(name)
  const paths = await orderedFiles(files)
  const output = await invoke(runCommand, [
    '--cloud', '--no-input', 'env', 'plan', '--skip-host-commands', '--name', name, ...paths
  ])
  identityLines(output, name)
  // A truncated plan can already contain both identity lines.
  splitApprovalStatus(output)
  return output
}
