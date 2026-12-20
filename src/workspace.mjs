import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SANDBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/

const verifyRemoteRoot = `set -eu
h=$1
d=$h/.sbx-orca
r=$d/$2
[ -d "$h" ] || exit 1
[ ! -L "$h" ] || exit 1
[ "$(realpath -e -- "$h")" = "$h" ] || exit 1
if [ "$3" = initial ] && [ ! -e "$d" ]; then mkdir -m 700 -- "$d"; fi
[ -d "$d" ] || exit 1
[ ! -L "$d" ] || exit 1
[ "$(realpath -e -- "$d")" = "$d" ] || exit 1
[ "$(stat -c %u -- "$d")" = "$(id -u)" ] || exit 1
[ "$(stat -c %a -- "$d")" = 700 ] || exit 1
if [ "$3" = initial ]; then mkdir -m 700 -- "$r"; fi
[ -d "$r" ] || exit 1
[ ! -L "$r" ] || exit 1
[ "$(realpath -e -- "$r")" = "$r" ] || exit 1
[ "$(stat -c %u -- "$r")" = "$(id -u)" ] || exit 1
[ "$(stat -c %a -- "$r")" = 700 ] || exit 1
`

function category(code) {
  return new Error(code)
}

function validateURL(value) {
  if (
    typeof value !== 'string' ||
    Buffer.byteLength(value, 'utf8') === 0 ||
    Buffer.byteLength(value, 'utf8') > 4096 ||
    value !== value.trim() ||
    /[\u0000-\u0020\u007f\\]/u.test(value) ||
    value.includes('?') ||
    value.includes('#')
  ) {
    throw category('invalid_git_context')
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw category('invalid_git_context')
  }
  const authorityStart = value.indexOf('://') + 3
  const authorityTail = authorityStart >= 3 ? value.slice(authorityStart) : ''
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    !authorityTail.includes('/')
  ) {
    throw category('invalid_git_context')
  }
  return value
}

function validateCommit(value) {
  if (typeof value !== 'string' || !COMMIT.test(value)) throw category('invalid_git_context')
  return value
}

function byteLength(value) {
  return Buffer.byteLength(value, 'utf8')
}

function oneLineOutput(value) {
  if (typeof value !== 'string') throw category('invalid_git_context')
  const output = value.endsWith('\n') ? value.slice(0, -1) : value
  if (!output || /[\u0000\r\n]/u.test(output)) throw category('invalid_git_context')
  return output
}

async function localGit(runCommand, root, ...gitArgs) {
  let output
  try {
    output = await runCommand('git', ['--no-optional-locks', '-C', root, ...gitArgs], { timeout: 10_000 })
  } catch {
    throw category('git_context_unavailable')
  }
  return oneLineOutput(output)
}

async function ownedDirectory(candidate) {
  try {
    const info = await stat(candidate)
    return info.isDirectory() && typeof process.getuid === 'function' && info.uid === process.getuid()
  } catch {
    return false
  }
}

async function checkoutContext(runCommand, checkoutPath, urlHint, commitHint) {
  if (
    typeof checkoutPath !== 'string' ||
    !path.isAbsolute(checkoutPath) ||
    byteLength(checkoutPath) > 4096 ||
    /[\u0000\r\n]/u.test(checkoutPath)
  ) {
    throw category('invalid_git_context')
  }
  let root
  try {
    root = await realpath(checkoutPath)
  } catch {
    throw category('git_context_unavailable')
  }
  if (!path.isAbsolute(root) || !(await ownedDirectory(root))) throw category('git_context_unavailable')

  const top = await localGit(runCommand, root, 'rev-parse', '--show-toplevel')
  if (top !== root) throw category('git_context_unavailable')

  let gitDirectory = await localGit(runCommand, root, 'rev-parse', '--absolute-git-dir')
  let commonDirectory = await localGit(runCommand, root, 'rev-parse', '--git-common-dir')
  if (!path.isAbsolute(commonDirectory)) commonDirectory = path.resolve(root, commonDirectory)
  try {
    gitDirectory = await realpath(gitDirectory)
    commonDirectory = await realpath(commonDirectory)
  } catch {
    throw category('git_context_unavailable')
  }
  if (!(await ownedDirectory(gitDirectory)) || !(await ownedDirectory(commonDirectory)))
    throw category('git_context_unavailable')

  const head = await localGit(runCommand, root, 'rev-parse', '--verify', 'HEAD')
  if (
    !COMMIT.test(head) ||
    (await localGit(runCommand, root, 'rev-parse', '--verify', 'HEAD^{commit}')) !== head ||
    (commitHint && commitHint !== head)
  ) {
    throw category('invalid_git_context')
  }
  const origin = validateURL(
    await localGit(runCommand, root, 'config', '--local', '--no-includes', '--get-all', 'remote.origin.url')
  )
  if (urlHint && urlHint !== origin) throw category('invalid_git_context')
  return { url: origin, commit: head }
}

export async function gitContext(runCommand, hints = {}) {
  if (typeof runCommand !== 'function' || !hints || typeof hints !== 'object' || Array.isArray(hints)) {
    throw category('invalid_git_context')
  }
  const { url, commit, path: checkoutPath } = hints
  if (url !== undefined && url !== '' && typeof url !== 'string') throw category('invalid_git_context')
  if (commit !== undefined && commit !== '' && typeof commit !== 'string')
    throw category('invalid_git_context')
  const urlHint = url === undefined || url === '' ? '' : validateURL(url)
  const commitHint = commit === undefined || commit === '' ? '' : validateCommit(commit)
  if (urlHint && commitHint) return { url: urlHint, commit: commitHint }
  return await checkoutContext(runCommand, checkoutPath, urlHint, commitHint)
}

function validateRootState(runCommand, st, initial) {
  if (
    typeof runCommand !== 'function' ||
    !st ||
    typeof st !== 'object' ||
    Array.isArray(st) ||
    typeof initial !== 'boolean'
  ) {
    throw category('invalid_state')
  }
  if (
    (st.owner !== 'mission' && st.owner !== 'recipe') ||
    typeof st.sandboxName !== 'string' ||
    !SANDBOX_NAME.test(st.sandboxName)
  ) {
    throw category('invalid_state')
  }
  if (
    st.projectRoot !== undefined &&
    st.projectRoot !== '' &&
    (typeof st.projectRoot !== 'string' ||
      !path.posix.isAbsolute(st.projectRoot) ||
      path.posix.normalize(st.projectRoot) !== st.projectRoot ||
      st.projectRoot === '/' ||
      byteLength(st.projectRoot) > 1024 ||
      /[\u0000\r\n]/u.test(st.projectRoot))
  ) {
    throw category('invalid_state')
  }
}

async function remoteRoot(runCommand, st, initial, expectedRoot) {
  let homeOutput
  try {
    homeOutput = await runCommand(
      'sbx',
      ['--no-input', 'exec', '--no-progress', st.sandboxName, 'printenv', 'HOME'],
      { timeout: 30_000 }
    )
  } catch {
    throw category('remote_root_unverified')
  }
  if (typeof homeOutput !== 'string') throw category('remote_root_unverified')
  const home = homeOutput.endsWith('\n') ? homeOutput.slice(0, -1) : homeOutput
  if (
    byteLength(home) > 960 ||
    !path.posix.isAbsolute(home) ||
    home === '/' ||
    path.posix.normalize(home) !== home ||
    /[\u0000\r\n]/u.test(home)
  ) {
    throw category('remote_root_unverified')
  }
  const child = st.owner === 'recipe' ? 'orca-project' : 'mission'
  const root = path.posix.join(home, '.sbx-orca', child)
  if (expectedRoot && expectedRoot !== root) throw category('remote_root_mismatch')
  try {
    await runCommand(
      'sbx',
      [
        '--no-input',
        'exec',
        '--no-progress',
        st.sandboxName,
        'sh',
        '-c',
        verifyRemoteRoot,
        'sbx-orca',
        home,
        child,
        initial ? 'initial' : 'existing'
      ],
      { timeout: 30_000 }
    )
  } catch {
    throw category('remote_root_unverified')
  }
  return root
}

function savedGitContext(st) {
  try {
    return { url: validateURL(st.git?.url), commit: validateCommit(st.git?.commit) }
  } catch {
    throw category('invalid_git_context')
  }
}

async function prepareGitRoot(runCommand, st, root, context, initial) {
  const execGit = async (...gitArgs) => {
    try {
      return await runCommand(
        'sbx',
        [
          '--no-input',
          'exec',
          '--no-progress',
          '--env',
          'GIT_TERMINAL_PROMPT=0',
          st.sandboxName,
          'git',
          ...gitArgs
        ],
        { timeout: 120_000 }
      )
    } catch {
      throw category(initial ? 'workspace_git_setup_failed' : 'workspace_git_unverified')
    }
  }

  if (initial) {
    await execGit('clone', '--no-checkout', '--', context.url, root)
    await execGit('-C', root, 'fetch', '--no-tags', 'origin', context.commit)
    await execGit('-C', root, 'checkout', '--detach', context.commit)
  }

  const checks = [
    [['-C', root, 'rev-parse', '--show-toplevel'], root],
    [['-C', root, 'config', '--local', '--no-includes', '--get-all', 'remote.origin.url'], context.url],
    [['-C', root, 'rev-parse', '--verify', 'HEAD'], context.commit],
    [['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], 'HEAD']
  ]
  for (const [args, expected] of checks) {
    const output = await execGit(...args)
    if (typeof output !== 'string' || output.trim() !== expected) throw category('workspace_git_unverified')
  }
}

export async function prepareRoot(runCommand, st, initial) {
  validateRootState(runCommand, st, initial)
  const context = st.owner === 'recipe' ? savedGitContext(st) : undefined
  const expectedRoot = st.projectRoot || ''
  const root = await remoteRoot(runCommand, st, initial, expectedRoot)
  if (st.owner === 'recipe') await prepareGitRoot(runCommand, st, root, context, initial)
  return root
}
