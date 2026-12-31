import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { listen, validId } from './bridge.mjs'
import { run, privateDir, profile } from './host.mjs'
import { fingerprint, matches, permits } from './approval.mjs'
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
  if (process.platform === 'win32') {
    const snapshot = () => ({ files: [], instances: [], jobs: [], approvals: [], error: 'unsupported_platform' })
    orca.panels.handle('snapshot', snapshot)
    orca.panels.handle('action', snapshot)
    return
  }
  return startWorker(orca, join(homedir(), '.sbx-orca'), run)
}

export async function startWorker(orca, root, runner) {
  const dir = await privateDir(root)
  const disk = new Store(join(dir, 'instances'))
  // Wait locally before competing for the cross-process lock. An SBX build
  // can outlast the disk lock timeout even when the owner is healthy.
  let tail = Promise.resolve()
  const store = {
    read: (id) => disk.read(id),
    write: (record) => disk.write(record),
    list: () => disk.list(),
    withLock(fn) {
      const result = tail.then(() => disk.withLock(fn))
      tail = result.catch(() => {})
      return result
    }
  }
  let records = await store.withLock(() => store.list())
  let files = (await orca.storage.get('files')) ?? []
  let approvals = (await orca.storage.get('approvals')) ?? []
  let preview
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
        files,
        automated,
        environmentId,
        workspaceSelector,
        projectRoot
      }) => ({
        instanceId,
        owner,
        phase,
        sandboxName,
        sandboxId,
        files,
        automated,
        environmentId,
        workspaceSelector,
        projectRoot
      })
    )
    const activity = [...jobs.values()]
      .reverse()
      .sort((a, b) => Number(b.phase === 'approval') - Number(a.phase === 'approval'))
    return JSON.parse(JSON.stringify({ files, instances, jobs: activity, error, approvals, preview }))
  }
  async function publish() {
    const count = pending.size
    try {
      orca.panels.post('changed', await snapshot())
      await orca.host.call('statusBar.update', {
        id: 'sandboxes',
        text: count ? 'SBX · Review ' + count : 'SBX',
        tone: count ? 'warning' : 'neutral',
        tooltip: count ? 'Open Docker Sandbox Workspaces to review the plan' : 'Docker Sandbox Workspaces'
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
  async function bot(input, signal) {
    const owner = input.mode === 'workspace' ? 'recipe' : 'mission'
    const { action, instanceId, confirmSandboxId, workValidated } = input
    const permitted = (paths, digest, grant) => permits(approvals, paths, digest, grant)
    const approve = (plan, name, profileHash) =>
      approvals.find((a) => a.profileHash === profileHash && matches(plan, name, profileHash, a.approvalHash))
        ?.approvalHash
    const state = await start(
      {
        owner,
        instanceId,
        action,
        bot: true,
        files: input.files,
        hints: input.git,
        confirmSandboxId,
        workValidated,
        approve,
        permitted
      },
      signal
    )
    const { phase, sandboxName, sandboxId, environmentId, workspaceSelector, projectRoot } = state
    return {
      instanceId,
      mode: input.mode,
      phase,
      sandboxName,
      sandboxId,
      environmentId,
      workspaceSelector,
      projectRoot
    }
  }
  async function configurations({ action, files: paths }) {
    if (configuring || active.size) throw Error('busy')
    configuring = true
    try {
      if (action === 'revoke') {
        const next = approvals.filter((a) => JSON.stringify(a.files) !== JSON.stringify(paths))
        const revoked = next.length !== approvals.length
        if (revoked) {
          await orca.storage.set('approvals', next)
          approvals = next
          void publish()
        }
        return { files: paths, approved: false, revoked }
      }
      const current = await fingerprint(runner, sbx, dir, paths)
      const approved = permits(approvals, paths, current.profileHash, current.approvalHash)
      return { files: paths, plan: current.plan, approvalHash: current.approvalHash, approved }
    } finally {
      configuring = false
    }
  }
  const close = await listen(dir, start, bot, configurations)
  stop = () => {
    for (const review of pending.values()) review.settle(false)
    close()
  }
  orca.panels.handle('snapshot', () => snapshot())
  orca.panels.handle('action', async (input) => {
    try {
      const { action, instanceId: id, token } = input
      if (['preview', 'authorize', 'revoke'].includes(action)) {
        if (configuring || active.size) throw Error('busy')
        configuring = true
        try {
          if (action === 'preview') {
            const result = await fingerprint(runner, sbx, dir, files)
            if (!result.plan || result.plan.length > 48000) throw Error('plan_unavailable')
            preview = {
              files: [...files],
              plan: result.plan,
              token: randomUUID(),
              approvalHash: result.approvalHash,
              expires: Date.now() + 180000
            }
          } else {
            let next
            if (action === 'authorize') {
              const candidate = preview
              preview = undefined
              if (!candidate || candidate.expires < Date.now() || candidate.token !== token)
                throw Error('expired_approval')
              const current = await fingerprint(runner, sbx, dir, files)
              if (candidate.approvalHash !== current.approvalHash || candidate.plan !== current.plan)
                throw Error('plan_mismatch')
              next = approvals.filter((a) => JSON.stringify(a.files) !== JSON.stringify(files))
              if (next.length >= 32) throw Error('approval_limit')
              next.push({
                files: [...files],
                approvalHash: current.approvalHash,
                profileHash: current.profileHash
              })
            } else {
              next = approvals.filter((a) => a.approvalHash !== input.approvalHash)
              if (next.length === approvals.length) throw Error('approval_not_found')
            }
            await orca.storage.set('approvals', next)
            approvals = next
          }
        } finally {
          configuring = false
        }
        void publish()
      } else if (action === 'configure') {
        if (active.size || configuring) throw Error('busy')
        configuring = true
        try {
          await profile(dir, input.files)
          await orca.storage.set('files', input.files)
          files = input.files
          preview = undefined
        } finally {
          configuring = false
        }
        void publish()
      } else if (action === 'approve' || action === 'cancel') {
        const request = pending.get(id)
        if (!request || request.token !== token) throw Error('expired_approval')
        request.settle(action === 'approve')
      } else if (['ensure', 'status', 'resume', 'suspend', 'delete'].includes(action)) {
        const record = records.find((r) => r.instanceId === id)
        const owner = record?.owner ?? 'mission'
        if (
          owner === 'recipe' &&
          (action === 'ensure' || (!record.automated && ['status', 'resume'].includes(action)))
        )
          throw Error('use_recipe')
        void start({
          instanceId: id,
          owner,
          action,
          panel: true,
          confirmSandboxId: input.confirmSandboxId,
          workValidated: input.workValidated
        }).catch(() => {})
      } else throw Error('invalid_request')
      return await snapshot()
    } catch (error) {
      return snapshot(category(error))
    }
  })
}
