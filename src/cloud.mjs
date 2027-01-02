import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Engine } from './engine.mjs'
import { privateTransport } from './cloud-transport.mjs'
import { cloudProfile, hash } from './host.mjs'
import { Store } from './store.mjs'
import { cloudPlan } from './sbx.mjs'
import { prepareRoot, gitContext } from './workspace.mjs'

const cloudId = (id) => typeof id === 'string' && /^sbx_[a-zA-Z0-9_-]{1,124}$/.test(id)
const prefix = ['--cloud', '--no-input']

// Inventory is an adapter contract, not an assumption about the CLI's JSON shape.
// A missing row is evidence of absence only in a complete account inventory.
function indexInventory(snapshot) {
  if (snapshot?.complete !== true || !Array.isArray(snapshot.rows) || snapshot.rows.length > 10000)
    throw Error('inventory_unavailable')
  const byId = new Map()
  const byName = new Map()
  for (const row of snapshot.rows) {
    if (!cloudId(row?.id) || typeof row.name !== 'string' || !row.name || row.name.length > 256)
      throw Error('inventory_unavailable')
    byId.set(row.id, byId.has(row.id) ? null : row)
    byName.set(row.name, byName.has(row.name) ? null : row)
  }
  return (name, id) => {
    const row = byName.get(name)
    if (row === undefined && !byId.has(id)) return null
    if (!row || (id && row.id !== id) || byId.get(row.id) !== row) throw Error('identity_conflict')
    if (row.state === 'expired') throw Error('cloud_expired')
    if (!['starting', 'running', 'stopping', 'stopped', 'deleting'].includes(row.state) ||
        !Number.isSafeInteger(row.sessions) || row.sessions < 0 || typeof row.detached !== 'boolean')
      throw Error('state_conflict')
    return { name, id: row.id, state: row.state, detached: row.detached, sessions: row.sessions }
  }
}

// No live worker registration until cloud receipts, inventory and private transport
// have been verified. Never share the local instance directory or automation grants.
export function cloudInstances({ dir, account, run, inventory: list, transport, review, sleep = wait }) {
  if (typeof account !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(account))
    throw Error('cloud_account_required')
  const store = new Store(join(dir, 'cloud-' + hash(account)))
  let closed = false
  async function inventory() {
    if (closed) throw Error('cancelled')
    let snapshot
    try {
      snapshot = await list()
    } catch {
      throw Error('inventory_unavailable')
    }
    if (closed) throw Error('cancelled')
    if (snapshot?.account !== account) throw Error('identity_conflict')
    return indexInventory(snapshot)
  }
  const observe = async (name, id) => (await inventory())(name, id)
  const inspect = (_, name, id) => observe(name, id)

  transport ??= privateTransport({ inventory: observe })

  async function command(args, signal) {
    if (closed || signal?.aborted) throw Error('cancelled')
    try {
      return await run('sbx', [...prefix, ...args])
    } catch {
      throw Error('uncertain')
    }
  }

  async function confirm(name, id, target) {
    for (let i = 0; i < 12; i++) {
      const row = await observe(name, id)
      if (target === 'deleted' && !row) return
      if (row?.state === target && (target === 'running' ? row.detached : row.sessions === 0)) return
      if (i < 11) await sleep(1000)
    }
    throw Error('uncertain')
  }

  async function requireIdle(st, state) {
    if (!cloudId(st.sandboxId)) throw Error('identity_conflict')
    const row = await observe(st.sandboxName, st.sandboxId)
    if (row?.state !== state || row.sessions !== 0 || (state === 'running' && !row.detached))
      throw Error('state_conflict')
  }

  async function consent(id, plan, signal) {
    if (await review(id, plan, signal) !== true) throw Error('approval_required')
  }

  function adapter(size, ttl, owner, signal) {
    return {
      inspect,
      // Orca environment names share a namespace across local and cloud accounts.
      label(instanceId, git) {
        const scope = JSON.stringify([account, instanceId])
        return (git ? 'cloud-git-' : 'cloud-mission-') + hash(scope).slice(0, 16)
      },
      async plan(_, name, files) {
        const plan = await cloudPlan(run, name, files)
        const mode = owner === 'recipe' ? 'Workspace' : 'Mission'
        return `Docker Cloud ${mode} • ${size} • ${ttl} • stop on timeout\nCloud charges may apply.\n\n` + plan
      },
      async create(_, name, files, approved, record, checkProfile) {
        if (await this.plan(run, name, files) !== approved) throw Error('plan_mismatch')
        if (await inspect(run, name)) throw Error('name_occupied')
        await checkProfile()
        const output = await command([
          'env', 'create', '--force', '--skip-host-commands', '--name', name,
          '--type', size, '--ttl', ttl, '--on-timeout', 'stop', ...files
        ], signal)
        // Never infer ownership from a name after an ambiguous response.
        if (typeof output !== 'string' || output.length > 129) throw Error('uncertain')
        const id = output.endsWith('\n') ? output.slice(0, -1) : output
        if (!cloudId(id)) throw Error('uncertain')
        await record(id)
        await confirm(name, id, 'running')
        return id
      },
      async suspend(_, st) {
        await requireIdle(st, 'running')
        transport.disconnect?.(st)
        await command(['stop', st.sandboxId], signal)
        await confirm(st.sandboxName, st.sandboxId, 'stopped')
      },
      async reviewResume(st, signal) {
        await consent(st.instanceId, `Resume Docker Cloud sandbox ${st.sandboxId}?\nCloud charges may apply. Check the remaining lifetime in Docker.`, signal)
      },
      async restart(_, st) {
        await requireIdle(st, 'stopped')
        // Cloud exec starts an existing ID. A named run can create a replacement.
        await command(['exec', st.sandboxId, 'true'], signal)
        await confirm(st.sandboxName, st.sandboxId, 'running')
      },
      async remove(_, st) {
        await requireIdle(st, 'stopped')
        await command(['rm', '--force', st.sandboxId], signal)
        await confirm(st.sandboxName, st.sandboxId, 'deleted')
      }
    }
  }

  const workspace = {
    gitContext,
    prepareRoot(_, st, initial) {
      if (!cloudId(st.sandboxId)) throw Error('identity_conflict')
      const checkedRun = async (...args) => {
        const row = await observe(st.sandboxName, st.sandboxId)
        if (row?.state !== 'running' || !row.detached) throw Error('stopped')
        return run(...args)
      }
      return prepareRoot(checkedRun, st, initial, [...prefix, 'exec', st.sandboxId])
    }
  }
  const execute = async (request, files = [], signal) => {
    if (closed) throw Error('cancelled')
    const { instanceId, action, confirmSandboxId, workValidated, bot, owner = 'mission',
      size = 'small', ttl = '30m', hints } = request
    if (bot || !['mission', 'recipe'].includes(owner) ||
        !['small', 'medium', 'large'].includes(size) || !['30m', '1h', '2h'].includes(ttl) ||
        !['ensure', 'reconnect', 'status', 'resume', 'suspend', 'delete'].includes(action)) throw Error('invalid_request')
    if (owner === 'recipe' && action === 'ensure' && (!hints?.url || !hints.commit || hints.path))
      throw Error('invalid_request')
    // A reconnect must never fall through to creation after a record disappears.
    let expectedSandboxId
    if (action === 'reconnect') {
      const record = await store.withLock(() => store.read(instanceId))
      if (record?.phase !== 'ready' || !cloudId(record.sandboxId)) throw Error('recovery_required')
      expectedSandboxId = record.sandboxId
    }
    const engine = new Engine({
      dir, store, run, sbx: adapter(size, ttl, owner, signal), workspace, transport, buildProfile: cloudProfile,
      review: consent
    })
    return engine.execute({
      instanceId, action: action === 'reconnect' ? 'ensure' : action, expectedSandboxId, owner, panel: true, confirmSandboxId, workValidated,
      hints: hints && { url: hints.url, commit: hints.commit }
    }, files, signal)
  }
  execute.list = () => store.withLock(() => store.list())
  // Only reconcile records owned by this plugin. A name match alone never
  // authorizes adoption, cleanup or recreation.
  execute.audit = async () => {
    const records = await execute.list()
    const lookup = await inventory()
    for (const record of records) {
      if (record.phase === 'deleted') continue
      try {
        const row = lookup(record.sandboxName, record.sandboxId)
        if (!row) record.cloudState = 'missing'
        else if (!record.sandboxId || !['ready', 'suspended'].includes(record.phase)) record.cloudState = 'orphan'
        else record.cloudState = row.state
      } catch (error) {
        if (error.message === 'cloud_expired') record.cloudState = 'expired'
        else if (error.message === 'identity_conflict') record.cloudState = 'conflict'
        else throw error
      }
      if (record.sandboxId && record.cloudState !== 'running') transport.disconnect?.(record)
    }
    return records
  }
  execute.close = () => {
    closed = true
    transport.close?.()
  }
  return execute
}
