import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gitContext, prepareRoot } from '../../src/workspace.mjs'

const root = '/home/agent/.sbx-orca/orca-project'
const home = '/home/agent'
const url = 'https://example.test/org/repo.git'
const head = 'a'.repeat(40)

function nativeRun({
  remoteHome = home,
  remoteHead = head,
  remoteURL = url,
  remoteTop = root,
  localRoot
} = {}) {
  const calls = []
  const run = async (tool, args, options = {}) => {
    calls.push({ tool, args, options })
    if (tool === 'sbx') {
      if (args.includes('printenv')) return `${remoteHome}\n`
      if (args.includes('sh')) return ''
      const gitIndex = args.indexOf('git')
      if (gitIndex < 0) throw Error('unexpected_command')
      const gitArgs = args.slice(gitIndex + 1)
      if (gitArgs.includes('clone') || gitArgs.includes('fetch') || gitArgs.includes('checkout')) return ''
      if (gitArgs.includes('--show-toplevel')) return `${remoteTop}\n`
      if (gitArgs.includes('--get-all')) return `${remoteURL}\n`
      if (gitArgs.includes('--abbrev-ref')) return 'HEAD\n'
      if (gitArgs.includes('--verify')) return `${remoteHead}\n`
    }
    if (tool === 'git') {
      if (args.includes('--show-toplevel')) return `${localRoot ?? args[2]}\n`
      if (args.includes('--absolute-git-dir')) return `${args[2]}/.git\n`
      if (args.includes('--git-common-dir')) return '.git\n'
      if (args.includes('--get-all')) return `${remoteURL}\n`
      if (args.includes('--abbrev-ref')) return 'HEAD\n'
      if (args.includes('--verify')) return `${remoteHead}\n`
    }
    throw Error('unexpected_command')
  }
  return { run, calls }
}

test('gitContext accepts validated complete Orca hints without checkout access', async () => {
  const result = await gitContext(
    async () => {
      throw Error('must_not_run')
    },
    { url, commit: head, path: 'relative-unused' }
  )
  assert.deepEqual(result, { url, commit: head })
})

test('gitContext rejects unsafe origins and mutable or malformed commits', async () => {
  for (const unsafe of [
    'file:///tmp/repo',
    'ssh://example.test/repo.git',
    'https://user:secret@example.test/repo.git',
    'https://example.test/repo.git?token=x',
    'https://example.test/repo.git#fragment',
    'https://example.test',
    'https://example.test/repo.git\narg'
  ]) {
    await assert.rejects(
      gitContext(async () => '', { url: unsafe, commit: head }),
      /invalid_git_context/
    )
  }
  await assert.rejects(
    gitContext(async () => '', { url, commit: 'main' }),
    /invalid_git_context/
  )
})

test('gitContext resolves only missing hints from an owned canonical checkout', async (t) => {
  const checkout = await mkdtemp(path.join(os.tmpdir(), 'sbx-orca-native-git-'))
  t.after(() => rm(checkout, { recursive: true, force: true }))
  await mkdir(path.join(checkout, '.git'), { mode: 0o700 })
  const { run, calls } = nativeRun({ localRoot: await realpath(checkout) })
  assert.deepEqual(await gitContext(run, { path: checkout }), { url, commit: head })
  assert.equal(calls.filter((call) => call.tool === 'git').length, 6)
  assert(calls.every((call) => call.options.timeout === 10_000))
})

test('gitContext rejects supplied hints that disagree with checkout', async (t) => {
  const checkout = await mkdtemp(path.join(os.tmpdir(), 'sbx-orca-native-git-'))
  t.after(() => rm(checkout, { recursive: true, force: true }))
  await mkdir(path.join(checkout, '.git'), { mode: 0o700 })
  const { run } = nativeRun({ localRoot: await realpath(checkout) })
  await assert.rejects(gitContext(run, { commit: 'b'.repeat(40), path: checkout }), /invalid_git_context/)
  await assert.rejects(
    gitContext(run, { url: 'https://example.test/other.git', path: checkout }),
    /invalid_git_context/
  )
})

test('prepareRoot verifies mission root and performs no Git work', async () => {
  const { run, calls } = nativeRun()
  const st = {
    owner: 'mission',
    sandboxName: 'sbxo-test',
    projectRoot: '',
    git: { url: 'unsafe', commit: 'main' }
  }
  assert.equal(await prepareRoot(run, st, true), '/home/agent/.sbx-orca/mission')
  assert.equal(calls.length, 2)
  assert.equal(
    calls.some((call) => call.args.includes('git')),
    false
  )
  assert(calls[1].args.includes('initial'))
})

test('prepareRoot creates and verifies recipe checkout at detached pinned commit', async () => {
  const { run, calls } = nativeRun()
  const st = { owner: 'recipe', sandboxName: 'sbxo-test', projectRoot: '', git: { url, commit: head } }
  assert.equal(await prepareRoot(run, st, true), root)
  const gitCalls = calls.filter((call) => call.tool === 'sbx' && call.args.includes('git'))
  assert.deepEqual(
    gitCalls
      .slice(0, 3)
      .map((call) => call.args.slice(call.args.indexOf('git') + 1, call.args.indexOf('git') + 4)),
    [
      ['clone', '--no-checkout', '--'],
      ['-C', root, 'fetch'],
      ['-C', root, 'checkout']
    ]
  )
  assert.equal(gitCalls.length, 7)
  assert(gitCalls.every((call) => call.args.includes('GIT_TERMINAL_PROMPT=0')))
})

test('prepareRoot verifies saved root and commit on reuse', async () => {
  const { run, calls } = nativeRun()
  const st = { owner: 'recipe', sandboxName: 'sbxo-test', projectRoot: root, git: { url, commit: head } }
  assert.equal(await prepareRoot(run, st, false), root)
  assert.equal(calls.filter((call) => call.args.includes('git')).length, 4)
  const mismatch = nativeRun({ remoteHead: 'b'.repeat(40) })
  await assert.rejects(prepareRoot(mismatch.run, st, false), /workspace_git_unverified/)
})

test('prepareRoot rejects saved root mismatch before root creation', async () => {
  const { run, calls } = nativeRun()
  const st = { owner: 'mission', sandboxName: 'sbxo-test', projectRoot: '/home/other/.sbx-orca/mission' }
  await assert.rejects(prepareRoot(run, st, true), /remote_root_mismatch/)
  assert.equal(calls.length, 1)
})

test('prepareRoot rejects unsafe HOME before root verification', async () => {
  for (const remoteHome of ['relative', '/', '/home/../other', '/home/bad\nvalue', '/'.padEnd(962, 'a')]) {
    const { run, calls } = nativeRun({ remoteHome })
    await assert.rejects(
      prepareRoot(run, { owner: 'mission', sandboxName: 'sbxo-test', projectRoot: '' }, true),
      /remote_root_unverified/
    )
    assert.equal(calls.length, 1)
  }
})

test('remote root script exits explicitly on ownership and mode failures', async () => {
  const { run, calls } = nativeRun()
  await prepareRoot(run, { owner: 'mission', sandboxName: 'sbxo-test', projectRoot: '' }, true)
  const script = calls[1].args[calls[1].args.indexOf('-c') + 1]
  assert.match(script, /stat -c %u[^\n]+\|\| exit 1/)
  assert.match(script, /stat -c %a[^\n]+\|\| exit 1/)
})

test('prepareRoot maps native failures to generic categories', async () => {
  const run = async () => {
    throw Error('private command output')
  }
  await assert.rejects(
    prepareRoot(run, { owner: 'mission', sandboxName: 'sbxo-test', projectRoot: '' }, true),
    (error) => error.message === 'remote_root_unverified'
  )
})

test('cloud Git checkout uses the approved commit even when the branch moves', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sbx-cloud-git-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const origin = path.join(dir, 'origin')
  const guest = path.join(dir, 'guest')
  const checkout = path.join(guest, '.sbx-orca', 'orca-project')
  await mkdir(checkout, { recursive: true })
  // Resolve only the synthetic URL to an isolated local repository. No network protocols.
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.file://' + origin + '.insteadOf',
      GIT_CONFIG_VALUE_0: url, GIT_TERMINAL_PROMPT: '0'
    }
  })
  git('init', '-q', origin)
  const commit = (subject) => git('-C', origin, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', subject)
  commit('pinned')
  const pinned = git('-C', origin, 'rev-parse', 'HEAD').trim()
  commit('newer')
  const target = ['--cloud', '--no-input', 'exec', 'sbx_demo']
  const st = { owner: 'recipe', sandboxName: 'git-demo', git: { url, commit: pinned } }
  const run = async (tool, args) => {
    assert.equal(tool, 'sbx')
    assert.deepEqual(args.slice(0, 3), target.slice(0, 3))
    if (args[3] === 'sbx_demo' && args[4] === 'printenv') return guest
    if (args[3] === 'sbx_demo' && args[4] === 'sh') return ''
    assert.deepEqual(args.slice(3, 7), ['--env', 'GIT_TERMINAL_PROMPT=0', 'sbx_demo', 'git'])
    return git(...args.slice(7))
  }
  assert.equal(await prepareRoot(run, st, true, target), checkout)
  assert.equal(git('-C', checkout, 'rev-parse', 'HEAD').trim(), pinned)
  st.projectRoot = checkout
  assert.equal(await prepareRoot(run, st, false, target), checkout)
  git('-C', checkout, 'checkout', '--detach', 'origin/HEAD')
  await assert.rejects(prepareRoot(run, st, false, target), /workspace_git_unverified/)
})
