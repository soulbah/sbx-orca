import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { listen, validId } from './bridge.mjs'
import { run, privateDir, profile } from './host.mjs'
import { Store } from './store.mjs'
import { Engine } from './engine.mjs'
import * as sbx from './sbx.mjs'
import * as workspace from './workspace.mjs'
import * as transport from './transport.mjs'

let stop
const category = (e) => (/^[a-z][a-z_]{1,60}$/.test(e?.message) ? e.message : 'operation_failed')
export function deactivate() {
  stop?.()
  stop = undefined
}

export default function activate(orca) {
  return startWorker(orca, join(homedir(), '.sbx-orca'), run)
}

export async function startWorker(orca, root, runner) {
  const dir = await privateDir(root)
  const store = new Store(join(dir, 'instances'))
  let records = await store.withLock(() => store.list())
  let files = (await orca.storage.get('files')) ?? []
  const active = new Map()
  const jobs = new Map()
  const pending = new Map()
  let configuring = false

  async function snapshot(error) {
    const instances = records.map(
      ({
        instanceId,
        owner,
        phase,
        sandboxName,
        sandboxId,
        environmentId,
        workspaceSelector,
        projectRoot
      }) => ({
        instanceId,
        owner,
        phase,
        sandboxName,
        sandboxId,
        environmentId,
        workspaceSelector,
        projectRoot
      })
    )
    const activity = [...jobs.values()]
      .reverse()
      .sort((a, b) => Number(b.phase === 'approval') - Number(a.phase === 'approval'))
    return JSON.parse(JSON.stringify({ files, instances, jobs: activity, error }))
  }
  async function publish() {
    const count = pending.size
    try {
      orca.panels.post('changed', await snapshot())
      await orca.host.call('statusBar.update', {
        id: 'sandboxes',
        text: count ? 'SBX · Review ' + count : 'SBX',
        tone: count ? 'warning' : 'neutral',
        tooltip: count ? 'Open Sandbox Workspaces to review the plan' : 'Sandbox Workspaces'
      })
    } catch {
      /* The panel also reads a snapshot on open. */
    }
  }

  function review(id, plan, signal) {
    if (signal?.aborted) throw Error('cancelled')
    const job = jobs.get(id)
    const token = randomUUID()
    Object.assign(job, { phase: 'approval', plan, token })
    return new Promise((resolve, reject) => {
      const cancel = () => settle(false)
      const timer = setTimeout(cancel, 180000)
      function settle(approved) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        pending.delete(id)
        delete job.token
        delete job.plan
        job.phase = 'running'
        void publish()
        if (approved) resolve()
        else reject(Error('cancelled'))
      }
      pending.set(id, { token, settle })
      signal?.addEventListener('abort', cancel, { once: true })
      void publish()
    })
  }
  const engine = new Engine({ store, run: runner, dir, sbx, workspace, transport, review })
  function start(request, signal) {
    const { instanceId: id, owner } = request
    if (!validId(id)) throw Error('invalid_id')
    if (active.has(id) || configuring || active.size >= 3) throw Error('busy')
    const job = { instanceId: id, owner, phase: 'planning' }
    jobs.set(id, job)
    for (const key of jobs.keys()) if (jobs.size > 32 && !active.has(key) && key !== id) jobs.delete(key)
    const task = engine
      .execute(request, files, signal)
      .then((result) => {
        job.phase = 'ready'
        return result
      })
      .catch((error) => {
        job.phase = 'failed'
        job.error = category(error)
        throw error
      })
      .finally(async () => {
        active.delete(id)
        try {
          records = await store.withLock(() => store.list())
        } finally {
          void publish()
        }
      })
    active.set(id, task)
    void publish()
    return task
  }
  const close = await listen(dir, start)
  stop = () => {
    for (const review of pending.values()) review.settle(false)
    close()
  }
  orca.panels.handle('snapshot', () => snapshot())
  orca.panels.handle('action', async (input) => {
    try {
      const { action, instanceId: id, token } = input
      if (action === 'configure') {
        if (active.size || configuring) throw Error('busy')
        configuring = true
        try {
          await profile(dir, input.files)
          await orca.storage.set('files', input.files)
          files = input.files
        } finally {
          configuring = false
        }
        void publish()
      } else if (action === 'approve' || action === 'cancel') {
        const request = pending.get(id)
        if (!request || request.token !== token) throw Error('expired_approval')
        request.settle(action === 'approve')
      } else if (['ensure', 'status', 'resume'].includes(action)) {
        void start({ instanceId: id, owner: 'mission', action }).catch(() => {})
      } else throw Error('invalid_request')
      return await snapshot()
    } catch (error) {
      return snapshot(category(error))
    }
  })
}
