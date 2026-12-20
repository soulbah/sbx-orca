import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, lstat } from 'node:fs/promises'
import { join, sep } from 'node:path'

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
  const images = new Map(
    [manifest.cover, ...manifest.screenshots, { path: manifest.icon, alt: "Plugin icon" }].map(({ path, alt }, index) => {
      assert.match(path, /^assets\/[a-z0-9-]+\.png$/)
      assert.ok(alt.trim())
      return [path, index]
    })
  )
  assert.equal(manifest.screenshots.length, 3)
  assert.equal(images.size, 2 + manifest.screenshots.length)
  let total = 0
  async function check(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['.git', '.orca', 'node_modules', 'dist', '__pycache__', '.DS_Store'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      assert.ok(!entry.isSymbolicLink(), path)
      if (entry.isDirectory()) await check(path)
      else {
        assert.ok(entry.isFile(), path)
        const bytes = await readFile(path)
        const key = path.split(sep).join('/')
        if (images.has(key)) {
          const cover = images.get(key) === 0
          const icon = key === manifest.icon
          assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
          assert.equal(bytes.toString('ascii', 12, 16), 'IHDR')
          assert.ok(bytes.readUInt32BE(16) >= (icon ? 128 : cover ? 800 : 1280))
          assert.ok(bytes.readUInt32BE(20) >= (icon ? 128 : cover ? 500 : 800))
          assert.ok(bytes.length <= (icon ? 256 : cover ? 1024 : 1536) * 1024)
          total += bytes.length
          images.delete(key)
          continue
        }
        assert.ok(!bytes.includes(0), path)
        new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      }
    }
  }
  await check('.')
  assert.equal(images.size, 0)
  assert.ok(total <= 8 * 1024 * 1024)
})
