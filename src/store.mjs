import { constants } from 'node:fs'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { open, mkdir, lstat, realpath, readdir, opendir, rename, unlink, rmdir, rm } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { join, posix, resolve, isAbsolute } from 'node:path'

const DEFAULT_LOCK_TIMEOUT_MS = 5000
const LOCK_POLL_MS = 20
const LOCK_INIT_GRACE_MS = 250
const MAX_RECORD_BYTES = 512 * 1024
const MAX_LIST_ENTRIES = 10000
const MAX_DIRECTORY_ENTRIES = MAX_LIST_ENTRIES + 16
const MAX_FILES = 31
const MAX_FIELD_STRING_LENGTH = 4096
const MAX_FILE_PATH_LENGTH = 4096

const INSTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SANDBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/
const SHA256 = /^[0-9a-f]{64}$/
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const PHASES = new Set([
  'creating',
  'connecting',
  'restarting',
  'awaiting_consent',
  'created',
  'suspending',
  'deleting',
  'deleted',
  'provisioning',
  'ready',
  'suspended',
  'degraded',
  'retiring',
  'retired'
])
const REQUIRED_FIELDS = ['instanceId', 'owner', 'phase', 'profileHash', 'sandboxName', 'serverPort']
const OPTIONAL_STRING_FIELDS = [
  'sandboxId',
  'projectRoot',
  'runtimeId',
  'installationId',
  'environmentId',
  'workspaceSelector'
]
const ALLOWED_FIELDS = new Set([
  ...REQUIRED_FIELDS,
  ...OPTIONAL_STRING_FIELDS,
  'files',
  'automated',
  'approvalHash',
  'git'
])

const storeError = (code, message) => Object.assign(new Error(message), { code })

function modeIsPrivate(stats, expected) {
  return stats.uid === process.getuid() && (stats.mode & 0o077) === 0 && (stats.mode & 0o700) === expected
}

function assertPrivateDirectorySync(dir) {
  try {
    const stats = lstatSync(dir)
    if (
      stats.isSymbolicLink() ||
      !stats.isDirectory() ||
      !modeIsPrivate(stats, 0o700) ||
      realpathSync(dir) !== dir
    ) {
      throw storeError('ERR_STORE_UNSAFE_PATH', 'unsafe state directory')
    }
  } catch (error) {
    if (error?.code === 'ERR_STORE_UNSAFE_PATH') throw error
    throw storeError('ERR_STORE_UNSAFE_PATH', 'unsafe state directory')
  }
}

async function assertPrivateDirectory(dir) {
  try {
    const stats = await lstat(dir)
    if (
      stats.isSymbolicLink() ||
      !stats.isDirectory() ||
      !modeIsPrivate(stats, 0o700) ||
      (await realpath(dir)) !== dir
    ) {
      throw storeError('ERR_STORE_UNSAFE_PATH', 'unsafe state directory')
    }
  } catch (error) {
    if (error?.code === 'ERR_STORE_UNSAFE_PATH') throw error
    throw storeError('ERR_STORE_UNSAFE_PATH', 'unsafe state directory')
  }
}

function validateAbsolutePath(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_FILE_PATH_LENGTH &&
    posix.isAbsolute(value) &&
    value !== '/' &&
    posix.normalize(value) === value &&
    !/[\0\r\n]/.test(value)
  )
}

function validateFiles(value) {
  if (
    !Array.isArray(value) ||
    value.length > MAX_FILES ||
    Reflect.ownKeys(value).length !== value.length + 1
  ) {
    return false
  }
  const seen = new Set()
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false
    const path = value[index]
    if (
      typeof path !== 'string' ||
      path.length > MAX_FILE_PATH_LENGTH ||
      !validateAbsolutePath(path) ||
      seen.has(path)
    ) {
      return false
    }
    seen.add(path)
  }
  return true
}

function validateWorkspaceSelector(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\0\r\n]/.test(value)) return false
  if (value === '') return true
  if (!value.startsWith('id:')) return false
  const separator = value.indexOf('::', 3)
  if (separator < 0) return false
  const repositoryId = value.slice(3, separator)
  const root = value.slice(separator + 2)
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(repositoryId) && validateAbsolutePath(root)
}

function validateGit(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  )
    return false
  const keys = Reflect.ownKeys(value)
  if (keys.length !== 2 || !keys.includes('url') || !keys.includes('commit')) return false
  const { url, commit } = value
  if (
    typeof url !== 'string' ||
    url.length > 4096 ||
    /[\0\r\n?#]/.test(url) ||
    typeof commit !== 'string' ||
    !COMMIT.test(commit)
  )
    return false
  try {
    const parsed = new URL(url)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname !== '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      parsed.href.startsWith('https://')
    )
  } catch {
    return false
  }
}

function normalizeRecord(record) {
  if (
    !record ||
    typeof record !== 'object' ||
    Array.isArray(record) ||
    (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null)
  ) {
    throw storeError('ERR_STORE_RECORD', 'invalid store record')
  }
  const keys = Reflect.ownKeys(record)
  if (
    keys.some((key) => typeof key !== 'string' || !ALLOWED_FIELDS.has(key)) ||
    REQUIRED_FIELDS.some((key) => !Object.hasOwn(record, key))
  ) {
    throw storeError('ERR_STORE_RECORD', 'invalid store record')
  }

  if (
    typeof record.instanceId !== 'string' ||
    !INSTANCE_ID.test(record.instanceId) ||
    !['mission', 'recipe'].includes(record.owner) ||
    typeof record.phase !== 'string' ||
    !PHASES.has(record.phase) ||
    typeof record.profileHash !== 'string' ||
    !SHA256.test(record.profileHash) ||
    typeof record.sandboxName !== 'string' ||
    !SANDBOX_NAME.test(record.sandboxName) ||
    !Number.isInteger(record.serverPort) ||
    record.serverPort < 1 ||
    record.serverPort > 65535
  ) {
    throw storeError('ERR_STORE_RECORD', 'invalid store record')
  }

  const result = {
    instanceId: record.instanceId,
    owner: record.owner,
    phase: record.phase,
    profileHash: record.profileHash,
    sandboxName: record.sandboxName,
    serverPort: record.serverPort
  }
  for (const field of OPTIONAL_STRING_FIELDS) {
    if (!Object.hasOwn(record, field)) continue
    const value = record[field]
    if (
      typeof value !== 'string' ||
      value.length > MAX_FIELD_STRING_LENGTH ||
      /[\0\r\n]/.test(value)
    ) {
      throw storeError('ERR_STORE_RECORD', 'invalid store record')
    }
    if (
      field === 'sandboxId' ||
      field === 'runtimeId' ||
      field === 'installationId' ||
      field === 'environmentId'
    ) {
      if (value !== '' && !NATIVE_ID.test(value)) throw storeError('ERR_STORE_RECORD', 'invalid store record')
    }
    if (field === 'projectRoot' && value !== '' && !validateAbsolutePath(value)) {
      throw storeError('ERR_STORE_RECORD', 'invalid store record')
    }
    if (field === 'workspaceSelector' && !validateWorkspaceSelector(value)) {
      throw storeError('ERR_STORE_RECORD', 'invalid store record')
    }
    result[field] = value
  }
  if (Object.hasOwn(record, 'files')) {
    if (!validateFiles(record.files)) throw storeError('ERR_STORE_RECORD', 'invalid store record')
    result.files = [...record.files]
  }
  if (Object.hasOwn(record, 'automated')) {
    if (typeof record.automated !== 'boolean') throw storeError('ERR_STORE_RECORD', 'invalid store record')
    result.automated = record.automated
  }
  if (Object.hasOwn(record, 'approvalHash')) {
    if (typeof record.approvalHash !== 'string' || !SHA256.test(record.approvalHash)) {
      throw storeError('ERR_STORE_RECORD', 'invalid store record')
    }
    result.approvalHash = record.approvalHash
  }
  if (Object.hasOwn(record, 'git')) {
    if (!validateGit(record.git)) throw storeError('ERR_STORE_RECORD', 'invalid store record')
    result.git = { url: record.git.url, commit: record.git.commit }
  }
  const encoded = Buffer.from(`${JSON.stringify(result)}\n`, 'utf8')
  if (encoded.length > MAX_RECORD_BYTES) throw storeError('ERR_STORE_RECORD', 'invalid store record')
  return { record: result, encoded }
}

function recordFilename(instanceId) {
  const digest = createHash('sha256').update(instanceId).digest('hex')
  return `state-${digest}.json`
}

async function syncDirectory(dir) {
  let handle
  try {
    handle = await open(dir, constants.O_RDONLY | constants.O_NOFOLLOW)
    await handle.sync()
  } catch {
    throw storeError('ERR_STORE_IO', 'store operation failed')
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function checkedFileStats(file, code = 'ERR_STORE_UNSAFE_FILE') {
  let stats
  try {
    stats = await lstat(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw storeError(code, 'unsafe store file')
  }
  if (stats.isSymbolicLink() || !stats.isFile() || !modeIsPrivate(stats, 0o600)) {
    throw storeError(code, 'unsafe store file')
  }
  return stats
}

async function readJsonFile(file, maxBytes, missingAllowed = false) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stats = await handle.stat()
    if (!stats.isFile() || !modeIsPrivate(stats, 0o600) || stats.size > maxBytes) {
      throw storeError('ERR_STORE_CORRUPT', 'invalid store file')
    }
    const bytes = Buffer.alloc(maxBytes + 1)
    let bytesRead = 0
    while (bytesRead < bytes.length) {
      const readResult = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead)
      if (readResult.bytesRead === 0) break
      bytesRead += readResult.bytesRead
    }
    if (bytesRead > maxBytes) throw storeError('ERR_STORE_CORRUPT', 'invalid store file')
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead))
    } catch {
      throw storeError('ERR_STORE_CORRUPT', 'invalid store file')
    }
    try {
      return { value: JSON.parse(text), text }
    } catch {
      throw storeError('ERR_STORE_CORRUPT', 'invalid store file')
    }
  } catch (error) {
    if (error?.code === 'ENOENT' && missingAllowed) return null
    if (error?.code?.startsWith('ERR_STORE_')) throw error
    if (error?.code === 'ELOOP') throw storeError('ERR_STORE_UNSAFE_FILE', 'unsafe store file')
    throw storeError('ERR_STORE_IO', 'store operation failed')
  } finally {
    await handle?.close().catch(() => {})
  }
}

function readLockRecord(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 3 ||
    !Number.isSafeInteger(value.pid) ||
    value.pid < 1 ||
    value.pid > 0x7fffffff ||
    !/^[0-9a-f]{32}$/.test(value.token) ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt < 1
  ) {
    throw storeError('ERR_STORE_LOCK', 'invalid store lock')
  }
  return value
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw storeError('ERR_STORE_LOCK', 'cannot inspect store lock')
  }
}

async function delay(ms) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

async function boundedNames(dir, limit) {
  let directory
  try {
    directory = await opendir(dir)
    const names = []
    for await (const entry of directory) {
      names.push(entry.name)
      if (names.length > limit) throw storeError('ERR_STORE_CORRUPT', 'too many store files')
    }
    return names
  } catch (error) {
    if (error?.code?.startsWith('ERR_STORE_')) throw error
    throw storeError('ERR_STORE_IO', 'store operation failed')
  } finally {
    await directory?.close().catch(() => {})
  }
}

const localLocks = new Map()

function acquireLocalLock(dir, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    let queue = localLocks.get(dir)
    if (!queue) {
      queue = { held: false, waiters: [] }
      localLocks.set(dir, queue)
    }
    const release = () => {
      const next = queue.waiters.shift()
      if (next) {
        clearTimeout(next.timer)
        next.resolve(release)
      } else {
        queue.held = false
        localLocks.delete(dir)
      }
    }
    if (!queue.held) {
      queue.held = true
      resolvePromise(release)
      return
    }
    const waiter = { resolve: resolvePromise, timer: null }
    waiter.timer = setTimeout(() => {
      const index = queue.waiters.indexOf(waiter)
      if (index >= 0) queue.waiters.splice(index, 1)
      reject(storeError('ERR_STORE_LOCK_TIMEOUT', 'store lock timed out'))
    }, timeoutMs)
    queue.waiters.push(waiter)
  })
}

async function inspectLock(lockPath) {
  let dirStats
  try {
    dirStats = await lstat(lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true }
    throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
  }
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory() || !modeIsPrivate(dirStats, 0o700)) {
    throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
  }
  let entries
  try {
    entries = await readdir(lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true }
    throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
  }
  if (entries.length > 1) throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
  for (const name of entries) {
    if (name !== 'owner.json' && !/^\.owner-[0-9a-f]{32}$/.test(name)) {
      throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
    }
    if (!(await checkedFileStats(join(lockPath, name), 'ERR_STORE_LOCK'))) continue
  }
  const ownerPath = join(lockPath, 'owner.json')
  let ownerStats
  try {
    ownerStats = await checkedFileStats(ownerPath, 'ERR_STORE_LOCK')
  } catch {
    throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
  }
  if (!ownerStats) return { dirStats, missingOwner: true }
  const contents = await readJsonFile(ownerPath, 512, true)
  if (!contents) return { dirStats, missingOwner: true }
  const owner = readLockRecord(contents.value)
  if (contents.text !== `${JSON.stringify(owner)}\n`) throw storeError('ERR_STORE_LOCK', 'invalid store lock')
  return { dirStats, owner }
}

async function restoreLock(quarantine, lockPath) {
  try {
    await lstat(lockPath)
    throw storeError('ERR_STORE_LOCK', 'store lock changed during recovery')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  try {
    await rename(quarantine, lockPath)
  } catch {
    throw storeError('ERR_STORE_LOCK', 'store lock recovery failed')
  }
}

async function recoverStaleLock(dir, observed) {
  const lockPath = join(dir, '.lock')
  const current = await inspectLock(lockPath)
  if (current.missing) return true
  if (observed.owner && (!current.owner || current.owner.token !== observed.owner.token)) return false
  if (current.owner && processIsAlive(current.owner.pid)) return false
  if (current.missingOwner && Date.now() - current.dirStats.mtimeMs < LOCK_INIT_GRACE_MS) return false

  const quarantine = join(dir, `.lock-stale-${randomBytes(16).toString('hex')}`)
  try {
    await rename(lockPath, quarantine)
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw storeError('ERR_STORE_LOCK', 'store lock recovery failed')
  }
  const moved = await inspectLock(quarantine)
  const sameOwner = observed.owner ? moved.owner?.token === observed.owner.token : moved.missingOwner
  const stillStale = !moved.owner || !processIsAlive(moved.owner.pid)
  if (
    !sameOwner ||
    !stillStale ||
    (moved.missingOwner && Date.now() - moved.dirStats.mtimeMs < LOCK_INIT_GRACE_MS)
  ) {
    await restoreLock(quarantine, lockPath)
    return false
  }
  try {
    await rm(quarantine, { recursive: true, force: false })
    await syncDirectory(dir)
    return true
  } catch {
    throw storeError('ERR_STORE_LOCK', 'store lock recovery failed')
  }
}

async function cleanupOwnLock(lockPath, expectedStats, token, tempPath) {
  if (!expectedStats) return
  try {
    const currentStats = await lstat(lockPath)
    if (
      currentStats.isSymbolicLink() ||
      !currentStats.isDirectory() ||
      currentStats.dev !== expectedStats.dev ||
      currentStats.ino !== expectedStats.ino
    )
      return
    if (tempPath) await unlink(tempPath).catch(() => {})
    const observed = await inspectLock(lockPath)
    if (observed.owner?.token === token) {
      await unlink(join(lockPath, 'owner.json'))
      await rmdir(lockPath)
      return
    }
    if (observed.missingOwner && (await readdir(lockPath)).length === 0) await rmdir(lockPath)
  } catch {
    // Failed lock setup never enters the protected callback. Leave any uncertain
    // artifact for bounded stale-lock recovery rather than deleting by path.
  }
}

async function acquireFileLock(dir, timeoutMs) {
  const lockPath = join(dir, '.lock')
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (Date.now() >= deadline) throw storeError('ERR_STORE_LOCK_TIMEOUT', 'store lock timed out')
    await assertPrivateDirectory(dir)
    try {
      await mkdir(lockPath, { mode: 0o700 })
      const lockStats = await lstat(lockPath)
      if (lockStats.isSymbolicLink() || !lockStats.isDirectory() || !modeIsPrivate(lockStats, 0o700)) {
        throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
      }
      const owner = { pid: process.pid, token: randomBytes(16).toString('hex'), createdAt: Date.now() }
      const tempPath = join(lockPath, `.owner-${owner.token}`)
      const ownerPath = join(lockPath, 'owner.json')
      let handle
      try {
        handle = await open(
          tempPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600
        )
        await handle.writeFile(`${JSON.stringify(owner)}\n`)
        await handle.sync()
        await handle.close()
        handle = null
        const currentStats = await lstat(lockPath)
        if (currentStats.dev !== lockStats.dev || currentStats.ino !== lockStats.ino) {
          throw storeError('ERR_STORE_LOCK', 'store lock changed during acquisition')
        }
        await rename(tempPath, ownerPath)
        await syncDirectory(lockPath)
        const verified = await inspectLock(lockPath)
        if (verified.owner?.token !== owner.token || verified.owner.pid !== process.pid) {
          throw storeError('ERR_STORE_LOCK', 'store lock changed during acquisition')
        }
        return { lockPath, token: owner.token }
      } catch (error) {
        await handle?.close().catch(() => {})
        await cleanupOwnLock(lockPath, lockStats, owner.token, tempPath)
        if (error?.code?.startsWith('ERR_STORE_')) throw error
        throw storeError('ERR_STORE_LOCK', 'store lock acquisition failed')
      }
    } catch (error) {
      if (error?.code !== 'EEXIST')
        throw error?.code?.startsWith('ERR_STORE_')
          ? error
          : storeError('ERR_STORE_LOCK', 'store lock acquisition failed')
      const observed = await inspectLock(lockPath)
      if (observed.missing) continue
      const stale = observed.missingOwner
        ? Date.now() - observed.dirStats.mtimeMs >= LOCK_INIT_GRACE_MS
        : !processIsAlive(observed.owner.pid)
      if (stale) {
        await recoverStaleLock(dir, observed)
        continue
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw storeError('ERR_STORE_LOCK_TIMEOUT', 'store lock timed out')
      await delay(Math.min(LOCK_POLL_MS, remaining))
    }
    if (Date.now() >= deadline) throw storeError('ERR_STORE_LOCK_TIMEOUT', 'store lock timed out')
  }
}

async function releaseFileLock(dir, lock) {
  const current = await inspectLock(lock.lockPath)
  if (current.owner?.token !== lock.token || current.owner.pid !== process.pid) {
    throw storeError('ERR_STORE_LOCK', 'store lock ownership changed')
  }
  try {
    await unlink(join(lock.lockPath, 'owner.json'))
    await rmdir(lock.lockPath)
    await syncDirectory(dir)
  } catch {
    throw storeError('ERR_STORE_LOCK', 'store lock release failed')
  }
}

async function readRecordFile(file, expectedInstanceId = null) {
  const contents = await readJsonFile(file, MAX_RECORD_BYTES, true)
  if (!contents) return null
  let normalized
  try {
    normalized = normalizeRecord(contents.value)
  } catch {
    throw storeError('ERR_STORE_CORRUPT', 'invalid store record')
  }
  const { record, encoded } = normalized
  if (
    !encoded.equals(Buffer.from(contents.text, 'utf8')) ||
    (expectedInstanceId !== null && record.instanceId !== expectedInstanceId)
  ) {
    throw storeError('ERR_STORE_CORRUPT', 'invalid store record')
  }
  return record
}

// A diagnostic snapshot must not acquire a lock or repair stale artifacts.
export async function inspectRecord(dir, instanceId) {
  if (typeof instanceId !== 'string' || !INSTANCE_ID.test(instanceId)) throw Error('invalid_id')
  await assertPrivateDirectory(dir)
  return readRecordFile(join(dir, recordFilename(instanceId)), instanceId)
}

async function cleanupArtifacts(dir) {
  const entries = await boundedNames(dir, MAX_DIRECTORY_ENTRIES)
  for (const name of entries) {
    if (name === '.lock' || /^state-[0-9a-f]{64}\.json$/.test(name)) continue
    const staleLock = /^\.lock-stale-[0-9a-f]{32}$/.test(name)
    const tempRecord = /^\.tmp-[0-9a-f]{32}$/.test(name)
    if (!staleLock && !tempRecord) throw storeError('ERR_STORE_CORRUPT', 'unexpected file in state directory')
    const target = join(dir, name)
    const stats = await lstat(target).catch(() => null)
    if (!stats) continue
    if (stats.isSymbolicLink() || stats.uid !== process.getuid())
      throw storeError('ERR_STORE_UNSAFE_FILE', 'unsafe store file')
    if (staleLock) {
      if (!stats.isDirectory() || (stats.mode & 0o077) !== 0)
        throw storeError('ERR_STORE_LOCK', 'unsafe store lock')
      const observed = await inspectLock(target)
      if (observed.owner && processIsAlive(observed.owner.pid)) {
        const lockPath = join(dir, '.lock')
        try {
          await lstat(lockPath)
          throw storeError('ERR_STORE_LOCK', 'store lock recovery failed')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        await rename(target, lockPath)
        throw storeError('ERR_STORE_LOCK', 'store lock recovery failed')
      }
      if (observed.missingOwner && Date.now() - observed.dirStats.mtimeMs < LOCK_INIT_GRACE_MS) {
        throw storeError('ERR_STORE_LOCK', 'store lock recovery failed')
      }
      await rm(target, { recursive: true, force: false })
      continue
    }
    if (!stats.isFile() || !modeIsPrivate(stats, 0o600))
      throw storeError('ERR_STORE_UNSAFE_FILE', 'unsafe store file')
    await unlink(target)
  }
  await syncDirectory(dir)
}

export class Store {
  #activeLock = null
  #dir

  constructor(dir) {
    if (
      typeof dir !== 'string' ||
      !isAbsolute(dir) ||
      resolve(dir) !== dir ||
      typeof process.getuid !== 'function'
    ) {
      throw storeError('ERR_STORE_UNSAFE_PATH', 'state directory must be absolute')
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const stats = lstatSync(dir)
      if (stats.isSymbolicLink() || !stats.isDirectory())
        throw storeError('ERR_STORE_UNSAFE_PATH', 'unsafe state directory')
      const canonical = realpathSync(dir)
      assertPrivateDirectorySync(canonical)
      this.#dir = canonical
    } catch (error) {
      if (error?.code?.startsWith('ERR_STORE_')) throw error
      throw storeError('ERR_STORE_UNSAFE_PATH', 'cannot create state directory')
    }
  }

  async withLock(fn, { timeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
    if (typeof fn !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
      throw storeError('ERR_STORE_LOCK', 'invalid store lock request')
    }
    const startedAt = Date.now()
    const releaseLocal = await acquireLocalLock(this.#dir, timeoutMs)
    let lock
    let result
    let callbackError
    try {
      const remaining = timeoutMs - (Date.now() - startedAt)
      if (remaining < 1) throw storeError('ERR_STORE_LOCK_TIMEOUT', 'store lock timed out')
      lock = await acquireFileLock(this.#dir, remaining)
      this.#activeLock = lock
      await cleanupArtifacts(this.#dir)
      try {
        result = await fn()
      } catch (error) {
        callbackError = error
      }
      this.#activeLock = null
      try {
        await releaseFileLock(this.#dir, lock)
      } catch (error) {
        if (!callbackError) callbackError = error
      }
      lock = null
    } finally {
      this.#activeLock = null
      if (lock) await releaseFileLock(this.#dir, lock).catch(() => {})
      releaseLocal()
    }
    if (callbackError) throw callbackError
    return result
  }

  #requireLock() {
    if (!this.#activeLock) throw storeError('ERR_STORE_LOCK_REQUIRED', 'store access requires withLock')
  }

  async #assertLock() {
    this.#requireLock()
    await assertPrivateDirectory(this.#dir)
    const current = await inspectLock(this.#activeLock.lockPath)
    if (current.owner?.token !== this.#activeLock.token || current.owner.pid !== process.pid) {
      throw storeError('ERR_STORE_LOCK', 'store lock ownership changed')
    }
  }

  async read(instanceId) {
    this.#requireLock()
    if (typeof instanceId !== 'string' || !INSTANCE_ID.test(instanceId)) {
      throw storeError('ERR_STORE_ID', 'invalid instance identifier')
    }
    await this.#assertLock()
    return readRecordFile(join(this.#dir, recordFilename(instanceId)), instanceId)
  }

  async list() {
    await this.#assertLock()
    const entries = await boundedNames(this.#dir, MAX_DIRECTORY_ENTRIES)
    const files = entries.filter((name) => /^state-[0-9a-f]{64}\.json$/.test(name)).sort()
    if (files.length > MAX_LIST_ENTRIES) throw storeError('ERR_STORE_CORRUPT', 'too many store records')
    const records = []
    for (const name of files) {
      const file = join(this.#dir, name)
      const stats = await checkedFileStats(file)
      if (!stats) continue
      const record = await readRecordFile(file)
      if (!record || recordFilename(record.instanceId) !== name)
        throw storeError('ERR_STORE_CORRUPT', 'invalid store record')
      records.push(record)
    }
    records.sort((left, right) =>
      left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0
    )
    return records
  }

  async write(state) {
    await this.#assertLock()
    const { record, encoded } = normalizeRecord(state)
    const target = join(this.#dir, recordFilename(record.instanceId))
    const existing = await checkedFileStats(target)
    if (existing) {
      if (existing.size > MAX_RECORD_BYTES)
        throw storeError('ERR_STORE_CORRUPT', 'invalid store record')
      await readRecordFile(target, record.instanceId)
    }
    const temp = join(this.#dir, `.tmp-${randomBytes(16).toString('hex')}`)
    let handle
    try {
      handle = await open(
        temp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      )
      await handle.writeFile(encoded)
      await handle.sync()
      await handle.close()
      handle = null
      await this.#assertLock()
      await rename(temp, target)
      const installed = await checkedFileStats(target)
      if (!installed || installed.size !== encoded.length)
        throw storeError('ERR_STORE_CORRUPT', 'invalid store record')
      await syncDirectory(this.#dir)
      return record
    } catch (error) {
      await handle?.close().catch(() => {})
      await unlink(temp).catch(() => {})
      if (error?.code?.startsWith('ERR_STORE_')) throw error
      throw storeError('ERR_STORE_IO', 'store operation failed')
    }
  }
}
