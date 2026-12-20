import { hash, profile } from './host.mjs'
import { validId } from './bridge.mjs'

const requireMatch = (ok) => {
  if (!ok) throw Error('identity_conflict')
}
export class Engine {
  constructor({ store, run, dir, sbx, workspace, transport, review }) {
    Object.assign(this, { store, run, dir, sbx, workspace, transport, review })
  }

  async execute({ instanceId, owner, action, hints }, paths, signal) {
    if (
      !validId(instanceId) ||
      !['mission', 'recipe'].includes(owner) ||
      !(owner === 'mission' ? ['ensure', 'status', 'resume'] : ['create', 'resume']).includes(action)
    )
      throw Error('invalid_request')
    const { store, run, dir, sbx, workspace, transport } = this
    const sandboxName = 'sbxo-' + hash(instanceId).slice(0, 32)
    const git = owner === 'recipe' ? await workspace.gitContext(run, hints) : undefined
    const previous = await store.withLock(() => store.read(instanceId))
    if (previous) requireMatch(previous.owner === owner && previous.sandboxName === sandboxName)
    if (!previous && ['resume', 'status'].includes(action)) throw Error('unknown_instance')
    const { files, profileHash } = await profile(dir, paths)
    let approved
    if (!previous) {
      if (await sbx.inspect(run, sandboxName)) throw Error('name_occupied')
      const plan = await sbx.plan(run, sandboxName, files)
      if (!plan || plan.length > 48000) throw Error('plan_unavailable')
      const preview = git ? `Workspace: ${git.url}\nCommit: ${git.commit}\n\n${plan}` : plan
      await this.review(instanceId, preview, signal)
      approved = plan
    }

    return store.withLock(async () => {
      if (signal?.aborted) throw Error('cancelled')
      let st = await store.read(instanceId)
      if (Boolean(previous) !== Boolean(st)) throw Error('state_changed')
      const fresh = !st
      const checkProfile = async () => {
        if ((await profile(dir, paths)).profileHash !== profileHash) throw Error('configuration_changed')
      }
      await checkProfile()
      if (fresh) {
        if (!approved || (await sbx.inspect(run, sandboxName))) throw Error('name_occupied')
        st = {
          instanceId,
          owner,
          phase: 'creating',
          sandboxName,
          serverPort: 39817,
          profileHash,
          ...(git ? { git } : {})
        }
        await store.write(st)
      } else {
        requireMatch(
          st.sandboxName === sandboxName &&
            st.owner === owner &&
            st.profileHash === profileHash &&
            st.git?.url === git?.url &&
            st.git?.commit === git?.commit
        )
        if (st.phase !== 'ready' || !st.sandboxId || !st.installationId || !st.runtimeId || !st.projectRoot)
          throw Error('recovery_required')
        if (owner === 'mission') requireMatch(st.environmentId && st.workspaceSelector)
      }
      const inspect = async () => {
        const info = await sbx.inspect(run, sandboxName)
        requireMatch(info && info.id === st.sandboxId && info.name === sandboxName)
        return info
      }
      const running = async () => {
        const info = await inspect()
        requireMatch(info.state === 'running' && info.detached)
      }
      let restarted = false
      let journal = fresh
      try {
        if (fresh) {
          const detachedId = await sbx.create(run, sandboxName, files, approved, async (id) => {
            requireMatch(validId(id))
            st.sandboxId = id
            st.phase = 'connecting'
            await store.write(st)
          })
          requireMatch(!st.sandboxId || detachedId === st.sandboxId)
          st.sandboxId = detachedId
          requireMatch(validId(st.sandboxId))
          st.phase = 'connecting'
          await store.write(st)
        } else {
          const info = await inspect()
          if (info.state === 'stopped') {
            if (action !== 'resume') throw Error('stopped')
            if (info.sessions !== 0) throw Error('active_sessions')
            st.phase = 'restarting'
            await store.write(st)
            journal = true
            await sbx.restart(run, st, files)
            restarted = true
          }
        }
        await running()
        if (action === 'status') {
          await transport.verifyMission(run, st)
          return st
        }
        const root = await workspace.prepareRoot(run, st, fresh)
        requireMatch(root?.startsWith('/') && (fresh || root === st.projectRoot))
        st.projectRoot = root
        await running()
        const link = await transport.connect(run, st, { initial: fresh, restarted })
        requireMatch(
          link.installationId &&
            link.runtimeId &&
            (fresh ||
              (link.installationId === st.installationId && (restarted || link.runtimeId === st.runtimeId)))
        )
        if (owner === 'mission') {
          requireMatch(
            link.environmentId &&
              link.workspaceSelector &&
              (fresh ||
                (st.environmentId === link.environmentId && st.workspaceSelector === link.workspaceSelector))
          )
          st.environmentId = link.environmentId
          st.workspaceSelector = link.workspaceSelector
        } else requireMatch(link.pairingCode)
        await running()
        requireMatch((await workspace.prepareRoot(run, st, false)) === root)
        await checkProfile()
        st.runtimeId = link.runtimeId
        st.installationId = link.installationId
        st.phase = 'ready'
        await store.write(st)
        return owner === 'recipe' ? { ...st, pairingCode: link.pairingCode } : st
      } catch (error) {
        if (journal) await store.write({ ...st, phase: 'degraded' })
        throw error
      }
    })
  }
}
