import http from 'node:http'
import net from 'node:net'
import { lstat, unlink, chmod } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'

export const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)

async function decode(req) {
  if (
    req.method !== 'POST' ||
    !/^\/(create|resume|suspend|destroy)$/.test(req.url) ||
    req.headers.host !== 'localhost' ||
    req.headers.origin ||
    req.headers['content-type'] !== 'application/octet-stream'
  )
    throw Error()
  const buffers = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > 65536) throw Error()
    buffers.push(chunk)
  }
  const fields = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)).split('\0')
  const [instanceId, url, commit, path, payload] = fields
  const action = req.url.slice(1)
  if (fields.length !== 5 || !validId(instanceId)) throw Error()
  if (action === 'create') {
    if (payload) throw Error()
  } else {
    const obj = JSON.parse(payload)
    if (obj?.instanceId !== instanceId || (payload.match(/"instanceId"\s*:/g) || []).length !== 1)
      throw Error()
    if (action !== 'resume') throw Error('retention_blocked')
  }
  return { owner: 'recipe', action, instanceId, hints: { url, commit, path } }
}

// A VM Recipe has no plugin.request. Orca keeps the status bar worker alive.
// Only the local account can reach this socket. Never listen on TCP.
export async function listen(dir, execute) {
  const path = join(dir, 'recipe.sock')
  if (Buffer.byteLength(path) >= 104) throw Error('socket_path_too_long')
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    try {
      const request = await decode(req)
      if (res.destroyed) return
      const { sandboxId, projectRoot, pairingCode } = await execute(request, controller.signal)
      if (!validId(sandboxId) || !projectRoot?.startsWith('/') || !pairingCode || pairingCode.length > 16384)
        throw Error()
      res.end(JSON.stringify({ schemaVersion: 1, pairingCode, projectRoot, userData: { sandboxId } }))
    } catch (error) {
      res.statusCode = 409
      res.end(
        JSON.stringify({
          category: error.message === 'retention_blocked' ? 'retention_blocked' : 'recipe_failed'
        })
      )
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
