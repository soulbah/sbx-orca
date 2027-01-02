import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath, stat, lstat, readFile, mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const search = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
export const hash = (data) => createHash('sha256').update(data).digest('hex')

async function binary(tool) {
  if (!['git', 'orca', 'sbx'].includes(tool)) throw Error('invalid_tool')
  for (const root of search) {
    const path = join(root, tool)
    const info = await stat(path).catch(() => null)
    if (info?.isFile() && info.mode & 0o111 && !(info.mode & 0o022)) return path
  }
  throw Error(tool + '_unavailable')
}

export async function run(tool, args, { input = '', timeout = 120000 } = {}) {
  if (
    !Array.isArray(args) ||
    args.length > 128 ||
    args.some((a) => typeof a !== 'string' || a.includes('\0') || Buffer.byteLength(a) > 32768) ||
    typeof input !== 'string' ||
    Buffer.byteLength(input) > 1048576 ||
    !Number.isSafeInteger(timeout) ||
    timeout <= 0
  )
    throw Error('invalid_arguments')
  const cmd = await binary(tool)
  const { HOME, TMPDIR, ORCA_USER_DATA_PATH } = process.env
  const env = { HOME, TMPDIR, PATH: search.join(':'), LANG: 'C', GIT_TERMINAL_PROMPT: '0' }
  if (tool === 'git')
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_OPTIONAL_LOCKS: '0'
    })
  if (tool === 'orca' && ORCA_USER_DATA_PATH) env.ORCA_USER_DATA_PATH = ORCA_USER_DATA_PATH
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd: HOME,
        env,
        timeout: Math.min(timeout, 480000),
        killSignal: 'SIGKILL',
        maxBuffer: 1048576,
        encoding: 'utf8'
      },
      (error, out, stderr) => {
        if (!error) return resolve(out)
        if (
          tool === 'sbx' &&
          args[0] === '--cloud' &&
          stderr.includes('Cloud sandboxes require a Docker Agentic Platform subscription')
        ) return reject(Error('cloud_access_required'))
        reject(Error(tool + '_failed'))
      }
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export async function privateDir(dir, readOnly = false) {
  if (!readOnly) await mkdir(dir, { mode: 0o700, recursive: true })
  const info = await lstat(dir)
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw Error('unsafe_directory')
  return dir
}

const kitNames = ['orca-server.yaml', 'orca-server.dockerfile', 'orca-server-start']
const root = fileURLToPath(new URL('../kits/orca-server/', import.meta.url))

async function pin(path) {
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    /[\r\n\0]/.test(path) ||
    (await realpath(path)) !== path
  )
    throw Error('invalid_path')
  const info = await lstat(path)
  if (!info.isFile() || info.size > 1048576 || info.mode & 0o022) throw Error('unsafe_file')
  return hash(await readFile(path))
}

// Keep the kit path stable across catalog updates when its contents match.
// SBX stores paths in the environment, so an install hash is not a suitable path.
export function cloudProfile(dir, paths, readOnly = false) {
  return profile(dir, paths, readOnly, true)
}

export async function profile(dir, paths, readOnly = false, cloud = false) {
  dir = await realpath(dir)
  if (!Array.isArray(paths) || paths.length > 31 || new Set(paths).size !== paths.length)
    throw Error('invalid_files')
  const hashes = await Promise.all(paths.map(pin))
  const kit = await Promise.all(kitNames.map((name) => readFile(join(root, name))))
  // Keep the installed local kit byte-for-byte stable across plugin updates.
  if (cloud) {
    const index = kitNames.indexOf('orca-server-start')
    const script = kit[index].toString('utf8')
    const parts = script.split('--bind 0.0.0.0')
    if (parts.length !== 2) throw Error('unsupported_kit')
    kit[index] = Buffer.from(parts.join('--bind 127.0.0.1'))
  }
  const kitHash = hash(kit.map(hash).join(''))
  const assets = await privateDir(join(dir, kitHash), readOnly)
  const target = await privateDir(join(assets, 'orca-server'), readOnly)
  const yaml = join(assets, paths.length ? 'server.yaml' : 'shell.yaml')
  const first = paths.length
    ? ''
    : 'schemaVersion: "1"\nagent: shell\nentrypoint: ["/bin/sh", "-c"]\ncmd: ["while :; do sleep 3600; done"]\n'
  const overlay = first + 'kits:\n  - ' + JSON.stringify(target) + '\n'
  for (const [file, content] of [
    ...kitNames.map((name, i) => [join(target, name), kit[i]]),
    [yaml, overlay]
  ]) {
    try {
      if (!readOnly) await writeFile(file, content, { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    if ((await pin(file)) !== hash(content)) throw Error('modified_kit')
  }
  return { files: [...paths, yaml], profileHash: hash(JSON.stringify([paths, hashes, kitHash, overlay])) }
}
