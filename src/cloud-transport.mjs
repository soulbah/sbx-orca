import { spawn } from 'node:child_process'
import net from 'node:net'
import * as orca from './transport.mjs'

const validCloudId = (id) => typeof id === 'string' && /^sbx_[a-zA-Z0-9_-]{1,124}$/.test(id)

// Docker's sbx_cloud alias must already be configured. Never edit SSH config,
// accept a new host key, reuse a multiplexed connection or publish a cloud port.
export function openChannel(id) {
  if (!validCloudId(id)) throw Error('identity_conflict')
  return spawn('/usr/bin/ssh', [
    '-T', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-W', '127.0.0.1:39817', '-l', id, 'sbx_cloud'
  ], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: process.env.HOME, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C' }
  })
}

export function privateTransport({ inventory, open = openChannel }) {
  const tunnels = new Map()
  let disposed = false

  function validate(st) {
    if (disposed || !['mission', 'recipe'].includes(st?.owner) || st.automated || st.serverPort !== 39817 ||
        !validCloudId(st.sandboxId))
      throw Error('invalid_request')
  }

  async function checkRunning(st) {
    const row = await inventory(st.sandboxName, st.sandboxId)
    if (row?.id !== st.sandboxId || row.name !== st.sandboxName ||
        row.state !== 'running' || row.detached !== true) throw Error('identity_conflict')
  }

  function disconnect(st) {
    const tunnel = tunnels.get(st.sandboxId)
    if (!tunnel || (st.instanceId && tunnel.instanceId !== st.instanceId)) return
    tunnels.delete(st.sandboxId)
    tunnel.server.close()
    for (const socket of tunnel.sockets) socket.destroy()
  }

  async function bind(st, hostPort = 0) {
    validate(st)
    const id = st.sandboxId
    const existing = tunnels.get(id)
    if (existing) {
      if (!hostPort || existing.instanceId !== st.instanceId || existing.server.address()?.port !== hostPort)
        throw Error('port_conflict')
      return { hostPort }
    }
    if (tunnels.size >= 32 || (hostPort && hostPort < 1024)) throw Error('port_unavailable')
    const sockets = new Set()
    const server = net.createServer((socket) => {
      if (sockets.size >= 16) return socket.destroy()
      sockets.add(socket)
      let channel
      const end = () => {
        socket.destroy()
        if (channel && channel.exitCode === null && channel.signalCode === null) channel.kill('SIGKILL')
      }
      // Incoming client traffic cannot extend the wait for the first remote byte.
      const deadline = setTimeout(end, 15000)
      socket.once('error', end)
      socket.once('close', () => {
        clearTimeout(deadline)
        sockets.delete(socket)
        end()
      })
      // A listener probe should not start a remote session.
      socket.once('readable', async () => {
        if (socket.destroyed || !socket.readableLength) return socket.destroy()
        try {
          await checkRunning(st)
          if (socket.destroyed || tunnels.get(id)?.server !== server) return end()
          channel = open(id)
          channel.once('error', end)
          channel.once('close', () => socket.end())
          channel.stdin.once('error', end)
          channel.stdout.once('error', end)
          channel.stdout.once('data', () => clearTimeout(deadline))
          channel.stdout.pipe(socket)
          socket.pipe(channel.stdin)
        } catch {
          end()
        }
      })
    })
    tunnels.set(id, { server, sockets, instanceId: st.instanceId })
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: '127.0.0.1', port: hostPort, exclusive: true }, resolve)
      })
      if (disposed || tunnels.get(id)?.server !== server) throw Error('closed')
      server.on('error', () => disconnect(st))
      return { hostPort: server.address().port }
    } catch {
      if (tunnels.get(id)?.server === server) disconnect(st)
      throw Error('port_unavailable')
    }
  }

  const ports = {
    bind,
    verify(st, hostPort) {
      validate(st)
      const tunnel = tunnels.get(st.sandboxId)
      if (!tunnel || tunnel.instanceId !== st.instanceId || tunnel.server.address()?.port !== hostPort)
        throw Error('port_unavailable')
    }
  }

  function channelRun(run, st) {
    return async (tool, args, settings) => {
      if (tool === 'orca') return run(tool, args, settings)
      if (tool !== 'sbx' || args[1] !== 'exec' || args[3] !== st.sandboxName ||
          !['/opt/orca-server/bin/orca-server-start', 'git'].includes(args[4])) throw Error('invalid_request')
      await checkRunning(st)
      validate(st)
      return run('sbx', ['--cloud', '--no-input', 'exec', st.sandboxId, ...args.slice(4)], settings)
    }
  }

  const paired = (st) => ({ ...st, privateWorkspace: st.owner === 'recipe' })
  return {
    pairsWorkspace: true,
    async connect(run, st, options) {
      validate(st)
      try {
        return await orca.connect(channelRun(run, st), paired(st), options, ports)
      } catch (error) {
        disconnect(st)
        throw error
      }
    },
    verifyMission: (run, st) => orca.verifyMission(channelRun(run, st), paired(st), ports),
    assertIdle: (run, st) => orca.assertIdle(channelRun(run, st), paired(st), ports),
    async unlink(run, st) {
      validate(st)
      await orca.unlink(run, paired(st), async () => {
        if (await inventory(st.sandboxName, st.sandboxId) !== null) throw Error('sandbox_present')
      })
      disconnect(st)
    },
    disconnect,
    close() {
      disposed = true
      for (const sandboxId of tunnels.keys()) disconnect({ sandboxId })
    }
  }
}
