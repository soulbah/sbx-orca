import http from 'node:http'
import net from 'node:net'
import { lstat, unlink, chmod } from 'node:fs/promises'
import { once } from 'node:events'
import { isAbsolute, join } from 'node:path'

const MAX_REQUEST_BYTES = 65536
const MAX_RESPONSE_BYTES = 1048576
const MAX_PATH_BYTES = 4096
const INSTANCE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const NATIVE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export const validId = (id) => typeof id === 'string' && INSTANCE_ID.test(id)

function bridgeError(category, statusCode) {
  const error = new Error(category)
  error.bridgeCategory = category
  error.statusCode = statusCode
  return error
}

function hasDuplicateKeys(source) {
  let at = 0
  const space = () => {
    while (/\s/.test(source[at] ?? '')) at++
  }
  const string = () => {
    const start = at++
    while (at < source.length) {
      if (source[at] === '\\') at += 2
      else if (source[at++] === '"') break
    }
    return JSON.parse(source.slice(start, at))
  }
  const value = () => {
    space()
    if (source[at] === '{') {
      at++
      space()
      const keys = new Set()
      if (source[at] === '}') {
        at++
        return false
      }
      while (at < source.length) {
        space()
        const key = string()
        if (keys.has(key)) return true
        keys.add(key)
        space()
        at++
        if (value()) return true
        space()
        if (source[at] === '}') {
          at++
          return false
        }
        at++
      }
      return false
    }
    if (source[at] === '[') {
      at++
      space()
      if (source[at] === ']') {
        at++
        return false
      }
      while (at < source.length) {
        if (value()) return true
        space()
        if (source[at] === ']') {
          at++
          return false
        }
        at++
      }
      return false
    }
    if (source[at] === '"') {
      string()
      return false
    }
    while (at < source.length && !/[\s,\]}]/.test(source[at])) at++
    return false
  }
  return value()
}

async function readBody(req) {
  const chunks = []
  let size = 0
  let tooLarge = false
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES) tooLarge = true
    else if (!tooLarge) chunks.push(chunk)
  }
  if (tooLarge) throw bridgeError('request_too_large', 413)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    throw bridgeError('invalid_request', 400)
  }
}

function parseJson(source) {
  let value
  try {
    value = JSON.parse(source)
    if (hasDuplicateKeys(source)) throw Error()
  } catch {
    throw bridgeError('invalid_request', 400)
  }
  return value
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function onlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function validateGit(git) {
  if (!isObject(git) || Object.getPrototypeOf(git) !== Object.prototype) return false
  if (!onlyKeys(git, ['url', 'commit']) || typeof git.url !== 'string' || typeof git.commit !== 'string')
    return false
  const url = git.url
  if (
    Buffer.byteLength(url, 'utf8') === 0 ||
    Buffer.byteLength(url, 'utf8') > MAX_PATH_BYTES ||
    url !== url.trim() ||
    /[\u0000-\u0020\u007f\\]/u.test(url) ||
    url.includes('?') ||
    url.includes('#') ||
    !COMMIT.test(git.commit)
  ) {
    return false
  }
  try {
    const parsed = new URL(url)
    const authorityStart = url.indexOf('://') + 3
    const authorityTail = authorityStart >= 3 ? url.slice(authorityStart) : ''
    return (
      parsed.protocol === 'https:' &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      authorityTail.includes('/')
    )
  } catch {
    return false
  }
}

function validateFiles(files) {
  if (!Array.isArray(files) || files.length > 31) throw bridgeError('invalid_request', 400)
  const seen = new Set()
  for (const file of files) {
    if (
      typeof file !== 'string' ||
      !file ||
      Buffer.byteLength(file, 'utf8') > MAX_PATH_BYTES ||
      !isAbsolute(file) ||
      /[\r\n\0]/u.test(file) ||
      seen.has(file)
    ) {
      throw bridgeError('invalid_request', 400)
    }
    seen.add(file)
  }
}

function validateBotInput(input) {
  const allowed = ['action', 'mode', 'instanceId', 'files', 'git', 'confirmSandboxId', 'workValidated']
  if (!isObject(input) || Object.getPrototypeOf(input) !== Object.prototype || !onlyKeys(input, allowed))
    throw bridgeError('invalid_request', 400)
  if (
    !['ensure', 'status', 'resume', 'suspend', 'delete'].includes(input.action) ||
    !['mission', 'workspace'].includes(input.mode) ||
    !validId(input.instanceId)
  ) {
    throw bridgeError('invalid_request', 400)
  }
  if (Object.hasOwn(input, 'files')) validateFiles(input.files)
  if (Object.hasOwn(input, 'git') && (input.mode !== 'workspace' || !validateGit(input.git)))
    throw bridgeError('invalid_request', 400)

  if (input.action === 'delete') {
    if (
      input.workValidated !== true ||
      typeof input.confirmSandboxId !== 'string' ||
      !NATIVE_ID.test(input.confirmSandboxId)
    )
      throw bridgeError('retention_blocked', 409)
  } else if (Object.hasOwn(input, 'workValidated') || Object.hasOwn(input, 'confirmSandboxId')) {
    throw bridgeError('invalid_request', 400)
  }
  return input
}

async function decodeBot(req) {
  if (
    req.method !== 'POST' ||
    req.url !== '/v1/instances' ||
    req.headers.host !== 'localhost' ||
    req.headers.origin ||
    req.headers['content-type'] !== 'application/json'
  ) {
    throw bridgeError('invalid_request', 400)
  }
  return validateBotInput(parseJson(await readBody(req)))
}

async function decodeRecipe(req) {
  if (
    req.method !== 'POST' ||
    !/^\/(create|resume|suspend|destroy)$/.test(req.url) ||
    req.headers.host !== 'localhost' ||
    req.headers.origin ||
    req.headers['content-type'] !== 'application/octet-stream'
  ) {
    throw Error()
  }
  const fields = (await readBody(req)).split('\0')
  let [instanceId, url, commit, path, payload] = fields
  let action = req.url.slice(1)
  if (fields.length !== 5 || !validId(instanceId)) throw Error()
  let confirmation = {}
  if (action === 'create') {
    if (payload) throw Error()
  } else {
    const obj = parseJson(payload)
    if (!isObject(obj) || obj.instanceId !== instanceId) throw Error()
    // Orca includes the previous recipe result and other lifecycle metadata.
    // Forward only the sandbox identity, never pairing data or arbitrary fields.
    if (Object.hasOwn(obj, 'recipeResult')) {
      const expected = obj.recipeResult?.userData?.sandboxId
      if (typeof expected !== 'string' || !NATIVE_ID.test(expected)) throw Error()
      confirmation.expectedSandboxId = expected
    }
    if (action === 'destroy') {
      if (
        obj.workValidated !== true ||
        typeof obj.confirmSandboxId !== 'string' ||
        !NATIVE_ID.test(obj.confirmSandboxId)
      )
        throw bridgeError('retention_blocked', 409)
      action = 'delete'
      confirmation = { ...confirmation, confirmSandboxId: obj.confirmSandboxId, workValidated: true }
    } else if (Object.hasOwn(obj, 'workValidated') || Object.hasOwn(obj, 'confirmSandboxId')) {
      throw Error()
    }
  }
  for (const hint of [url, commit, path]) {
    if (Buffer.byteLength(hint, 'utf8') > MAX_PATH_BYTES || /[\0\r\n]/u.test(hint)) throw Error()
  }
  return {
    owner: 'recipe',
    action,
    instanceId,
    hints: { url, commit, path },
    ...confirmation
  }
}

function recipeResponse(action, result) {
  if (!isObject(result) || typeof result.sandboxId !== 'string' || !NATIVE_ID.test(result.sandboxId))
    throw Error()
  if (action === 'suspend' || action === 'delete') {
    return { schemaVersion: 1, userData: { sandboxId: result.sandboxId } }
  }
  if (
    typeof result.projectRoot !== 'string' ||
    !isAbsolute(result.projectRoot) ||
    Buffer.byteLength(result.projectRoot, 'utf8') > MAX_PATH_BYTES ||
    /[\0\r\n]/u.test(result.projectRoot) ||
    typeof result.pairingCode !== 'string' ||
    !result.pairingCode ||
    Buffer.byteLength(result.pairingCode, 'utf8') > 16384
  ) {
    throw Error()
  }
  return {
    schemaVersion: 1,
    pairingCode: result.pairingCode,
    projectRoot: result.projectRoot,
    userData: { sandboxId: result.sandboxId }
  }
}

function jsonResponse(value) {
  const body = JSON.stringify(value)
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) throw Error()
  return body
}

function errorResponse(error, botRoute) {
  if (error?.bridgeCategory) {
    return { statusCode: error.statusCode, category: error.bridgeCategory }
  }
  if (
    botRoute &&
    [
      'approval_required',
      'active_sessions',
      'identity_conflict',
      'recovery_required',
      'workspace_incomplete',
      'stopped',
      'unknown_instance',
      'retired_instance',
      'busy',
      'configuration_changed'
    ].includes(error?.message)
  )
    return { statusCode: 409, category: error.message }
  if (error?.message === 'retention_blocked') return { statusCode: 409, category: 'retention_blocked' }
  return botRoute
    ? { statusCode: 500, category: 'operation_failed' }
    : { statusCode: 409, category: 'recipe_failed' }
}

// A VM Recipe has no plugin.request. Orca keeps the status bar worker alive.
// Only the local account can reach this socket. Never listen on TCP.
export async function listen(dir, execute, bot, configurations) {
  const path = join(dir, 'recipe.sock')
  if (Buffer.byteLength(path) >= 104) throw Error('socket_path_too_long')
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableFinished) controller.abort()
    })
    const botRoute =
      typeof req.url === 'string' &&
      (req.url.startsWith('/v1/instances') || req.url.startsWith('/v1/configurations'))
    try {
      if (req.url === '/v1/configurations') {
        if (
          req.method !== 'POST' ||
          req.headers.host !== 'localhost' ||
          req.headers.origin ||
          req.headers['content-type'] !== 'application/json'
        )
          throw bridgeError('invalid_request', 400)
        const input = parseJson(await readBody(req))
        if (
          !isObject(input) ||
          !onlyKeys(input, ['action', 'files']) ||
          !['preview', 'check', 'revoke'].includes(input.action) ||
          !Array.isArray(input.files)
        )
          throw bridgeError('invalid_request', 400)
        validateFiles(input.files)
        if (typeof configurations !== 'function') throw bridgeError('bot_unavailable', 503)
        res.end(jsonResponse(await configurations(input)))
        return
      }
      if (botRoute) {
        const input = await decodeBot(req)
        if (typeof bot !== 'function') throw bridgeError('bot_unavailable', 503)
        const result = await bot(input, controller.signal)
        if (res.destroyed) return
        res.end(jsonResponse(result))
        return
      }
      const request = await decodeRecipe(req)
      if (res.destroyed) return
      const result = await execute(request, controller.signal)
      if (res.destroyed) return
      res.end(jsonResponse(recipeResponse(request.action, result)))
    } catch (error) {
      if (res.destroyed) return
      const failure = errorResponse(error, botRoute)
      res.statusCode = failure.statusCode
      res.end(JSON.stringify({ category: failure.category }))
    }
  })
  server.maxConnections = 12
  const old = await lstat(path).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (old) {
    if (!old.isSocket() || old.uid !== process.getuid()) throw Error('socket_conflict')
    const client = net.createConnection(path)
    try {
      await once(client, 'connect')
      throw Error('worker_already_active')
    } catch (e) {
      if (e.code !== 'ECONNREFUSED') throw e
      const check = await lstat(path)
      if (check.ino !== old.ino) throw Error('socket_conflict')
      await unlink(path)
    } finally {
      client.destroy()
    }
  }
  server.listen(path)
  await once(server, 'listening')
  await chmod(path, 0o600)
  return () => {
    server.close()
    server.closeAllConnections()
  }
}
