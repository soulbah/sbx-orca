import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'

const manifest = JSON.parse(await readFile('orca-plugin.json', 'utf8'))

test('source distribution has one worker, native panel, VM recipe and MIT license', async () => {
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.execution, 'trusted-worker')
  assert.equal(manifest.license, 'MIT')
  assert.match(await readFile('LICENSE', 'utf8'), /MIT License/)
  const { panels, vmRecipes, statusBarItems } = manifest.contributes
  assert.equal(panels.length, 1)
  assert.equal(vmRecipes.length, 1)
  assert.ok(statusBarItems.length)
  for (const entry of [manifest.main, panels[0].entry, vmRecipes[0].path])
    assert.ok((await lstat(entry)).isFile())
  const recipe = JSON.parse(await readFile(vmRecipes[0].path, 'utf8'))
  for (const action of ['create', 'resume', 'suspend', 'destroy']) {
    assert.ok(recipe[action].endsWith('http://localhost/' + action))
    assert.ok(recipe[action].includes('--unix-socket'))
    assert.doesNotMatch(recipe[action], /plugins\/local\.|bin\/sbx-orca|ELECTRON_RUN_AS_NODE/)
  }
})

test('release uses UTC calendar version with a real date and positive revision', () => {
  const parts = /^([1-9]\d{3})\.(1[0-2]|[1-9])(0[1-9]|[12]\d|3[01])\.([1-9]\d*)$/.exec(manifest.version)
  assert.ok(parts)
  const [, y, m, d] = parts.map(Number)
  assert.equal(new Date(Date.UTC(y, m - 1, d)).getUTCDate(), d)
})

test('catalog source tree contains no symlinks, compiled code or archives', async () => {
  async function check(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['.git', '.orca', 'node_modules', 'dist', '__pycache__', '.DS_Store'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      assert.ok(!entry.isSymbolicLink(), path)
      if (entry.isDirectory()) await check(path)
      else {
        assert.ok(entry.isFile(), path)
        const bytes = await readFile(path)
        assert.ok(!bytes.includes(0), path)
        new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      }
    }
  }
  await check('.')
})
