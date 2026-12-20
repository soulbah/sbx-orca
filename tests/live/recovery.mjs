// Explicit, read-only integration probe for two already-running, approved fixtures.
import { isDeepStrictEqual } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { lstatSync, readFileSync } from 'node:fs'
import { Engine } from '../../src/engine.mjs'
import { inspectRecord } from '../../src/store.mjs'
import { permits } from '../../src/approval.mjs'
import { run } from '../../src/host.mjs'
import { plan, inspect } from '../../src/sbx.mjs'
import { prepareRoot } from '../../src/workspace.mjs'
import { verifyMission } from '../../src/transport.mjs'

const dir = join(homedir(), '.sbx-orca')
const data = process.env.ORCA_USER_DATA_PATH || join(homedir(), 'Library/Application Support/Orca')
const storage = join(data, 'plugins-data/soulbah.sbx-orca/storage.json')

function check(condition, message) {
  if (!condition) throw Error(message)
}

function permitted(paths, digest, grant) {
  const stat = lstatSync(storage)
  check(
    stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size <= 1048576,
    'unsafe_storage'
  )
  const { approvals } = JSON.parse(readFileSync(storage, 'utf8'))
  return Boolean(digest && grant && Array.isArray(approvals) && permits(approvals, paths, digest, grant))
}

async function verify(owner, instanceId) {
  const read = () => inspectRecord(join(dir, 'instances'), instanceId)
  const record = await read()
  check(
    record?.owner === owner &&
      record.phase === 'ready' &&
      record.automated &&
      record.approvalHash &&
      Array.isArray(record.files),
    'expected_ready_fixture'
  )
  check(permitted(record.files, record.profileHash, record.approvalHash), 'approval_required')
  let plans = 0
  let verified = 0
  const unchanged = async () => check(isDeepStrictEqual(record, await read()), 'state_changed')
  const engine = new Engine({
    dir,
    run,
    store: {
      withLock: async (fn) => {
        await unchanged()
        return fn()
      },
      read,
      write: async (next) => check(isDeepStrictEqual(next, record), 'write_blocked')
    },
    sbx: {
      inspect: async (...args) => {
        const observed = await inspect(...args)
        check(observed?.state === 'running' && observed.id === record.sandboxId, 'unexpected_sandbox')
        return observed
      },
      plan: async (...args) => {
        plans++
        return plan(...args)
      }
    },
    workspace: {
      prepareRoot: async (runner, st, initial) => {
        check(!initial, 'creation_blocked')
        return prepareRoot(runner, st, false)
      }
    },
    transport: {
      connect: async (runner, st) => {
        const evidence = await verifyMission(runner, st)
        verified++
        return evidence
      }
    }
  })
  for (const action of ['ensure', 'resume']) {
    check(permitted(record.files, record.profileHash, record.approvalHash), 'approval_required')
    const result = await engine.execute(
      {
        owner,
        instanceId,
        action,
        bot: true,
        permitted
      },
      []
    )
    await unchanged()
    check(permitted(record.files, record.profileHash, record.approvalHash), 'approval_required')
    check(isDeepStrictEqual(result, record) && plans === 1 && verified === 1, 'incomplete_verification')
    plans = verified = 0
    console.log(
      owner === 'recipe' ? 'Workspace' : 'Mission',
      action,
      'matched plan, grant and remote identity'
    )
  }
}

for (const [mode, id] of [
  ['mission', process.argv[2]],
  ['recipe', process.argv[3]]
]) {
  try {
    await verify(mode, id)
  } catch (error) {
    console.error(mode, /^[a-z_]{1,60}$/.test(error.message) ? error.message : 'verification_failed')
    process.exitCode = 1
  }
}
