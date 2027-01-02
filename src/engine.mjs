import { hash, profile } from './host.mjs'
import { validId } from './bridge.mjs'
import { fingerprint } from './approval.mjs'

const requireMatch = (ok) => {
  if (!ok) throw Error('identity_conflict')
}
// Names are labels only. Ownership still requires the recorded native IDs.
export function sandboxLabel(instanceId, git) {
  const mode = git ? 'git' : 'mission'
  const source = git
    ? (new URL(git.url).pathname
        .split('/')
        .filter(Boolean)
        .at(-1)
        ?.replace(/\.git$/i, '') ?? '')
    : instanceId
  let label = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
  if (label.startsWith(mode + '-')) label = label.slice(mode.length + 1)
  const suffix = hash(instanceId).slice(0, 8)
  label = label.slice(0, 32 - mode.length - suffix.length - 2).replace(/-+$/, '')
  return [mode, label === mode ? '' : label, suffix].filter(Boolean).join('-')
}

export class Engine {
  constructor({ store, run, dir, sbx, workspace, transport, review, buildProfile = profile, planFingerprint = fingerprint }) {
    Object.assign(this, { store, run, dir, sbx, workspace, transport, review, buildProfile, planFingerprint })
  }

  async execute(request, defaults, signal) {
    const { instanceId, owner, action, hints, bot = false, approve } = request
    if (
      !validId(instanceId) ||
      !['mission', 'recipe'].includes(owner) ||
      !['ensure', 'status', 'create', 'resume', 'suspend', 'delete'].includes(action)
    )
      throw Error('invalid_request')
    const { store, run, dir, sbx, workspace, transport } = this
    const previous = await store.withLock(() => store.read(instanceId))
    if (previous) {
      requireMatch(previous.owner === owner)
      if (request.expectedSandboxId) requireMatch(request.expectedSandboxId === previous.sandboxId)
      if (request.files && previous.files)
        requireMatch(JSON.stringify(request.files) === JSON.stringify(previous.files))
      if (!request.panel && (bot || owner === 'recipe')) requireMatch(Boolean(previous.automated) === bot)
    } else if (request.expectedSandboxId || !['ensure', 'create'].includes(action)) throw Error('unknown_instance')
    const automated = previous?.automated ?? bot
    const paired = owner === 'mission' || automated || transport.pairsWorkspace === true
    const paths = previous?.files ?? request.files ?? defaults
    const hasHints = hints && (hints.url || hints.path || hints.commit)
    const git =
      owner === 'recipe'
        ? previous && !hasHints && action !== 'create'
          ? previous.git
          : await workspace.gitContext(run, hints)
        : undefined
    const label = sandboxLabel(instanceId, git)
    const selectedLabel = sbx.label ? sbx.label(instanceId, git) : label
    const sandboxName = previous?.sandboxName ?? selectedLabel
    if (previous && sandboxName !== label && sandboxName !== selectedLabel)
      requireMatch(sandboxName === 'sbxo-' + hash(instanceId).slice(0, 32))
    if (previous?.phase === 'deleted') {
      if (
        action === 'status' ||
        (action === 'delete' &&
          request.workValidated === true &&
          request.confirmSandboxId === previous.sandboxId)
      )
        return previous
      throw Error('retired_instance')
    }
    if (bot && !previous && !request.permitted?.(paths)) throw Error('approval_required')
    const { files, profileHash } = await this.buildProfile(dir, paths, Boolean(previous))
    if (
      bot &&
      ['ensure', 'resume'].includes(action) &&
      (!request.permitted?.(paths, profileHash, previous?.approvalHash) ||
        (previous && !previous.approvalHash))
    )
      throw Error('approval_required')
    // Never hold the account store lock while waiting for a billing decision.
    if (action === 'resume' && sbx.reviewResume) {
      if (!previous?.sandboxId || !['ready', 'suspended'].includes(previous.phase)) throw Error('recovery_required')
      const row = await sbx.inspect(run, sandboxName, previous.sandboxId)
      requireMatch(row?.id === previous.sandboxId && row.name === sandboxName)
      if (row.state !== 'stopped' || row.sessions !== 0) throw Error('state_conflict')
      await sbx.reviewResume(previous, signal)
    }
    let approvalHash
    let approved
    if (!previous) {
      if (await sbx.inspect(run, sandboxName)) throw Error('name_occupied')
      const plan = await sbx.plan(run, sandboxName, files)
      if (!plan || plan.length > 48000) throw Error('plan_unavailable')
      const preview = git ? `Workspace: ${git.url}\nCommit: ${git.commit}\n\n${plan}` : plan
      if (bot) {
        approvalHash = approve?.(plan, sandboxName, profileHash)
        if (!approvalHash) throw Error('approval_required')
      } else await this.review(instanceId, preview, signal)
      approved = plan
    }

    return store.withLock(async () => {
      if (signal?.aborted) throw Error('cancelled')
      let st = await store.read(instanceId)
      if (Boolean(previous) !== Boolean(st)) throw Error('state_changed')
      if (previous) requireMatch(st.sandboxId === previous.sandboxId)
      if (action === 'resume' && sbx.reviewResume) requireMatch(st.phase === previous.phase)
      const fresh = !st
      const checkProfile = async () => {
        if ((await this.buildProfile(dir, paths, Boolean(previous))).profileHash !== profileHash)
          throw Error('configuration_changed')
      }
      await checkProfile()
      if (fresh) {
        if (bot && (!approvalHash || approve(approved, sandboxName, profileHash) !== approvalHash))
          throw Error('approval_required')
        if (!approved || (await sbx.inspect(run, sandboxName))) throw Error('name_occupied')
        st = {
          instanceId,
          owner,
          phase: 'creating',
          sandboxName,
          serverPort: 39817,
          profileHash,
          files: paths,
          automated,
          ...(approvalHash ? { approvalHash } : {}),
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
        if (
          !['ready', 'suspended', 'deleting'].includes(st.phase) ||
          !st.sandboxId ||
          !st.installationId ||
          !st.runtimeId ||
          !st.projectRoot
        )
          throw Error('recovery_required')
        if (paired) requireMatch(st.environmentId && st.workspaceSelector)
      }
      if (!fresh && bot && ['ensure', 'resume'].includes(action)) {
        const current = await this.planFingerprint(run, sbx, dir, paths, true)
        if (
          current.profileHash !== st.profileHash ||
          current.approvalHash !== st.approvalHash ||
          !request.permitted?.(paths, current.profileHash, current.approvalHash)
        )
          throw Error('approval_required')
        await checkProfile()
      }
      const inspect = async () => {
        const info = await sbx.inspect(run, sandboxName, st.sandboxId)
        requireMatch(info && info.id === st.sandboxId && info.name === sandboxName)
        return info
      }
      const running = async () => {
        const info = await inspect()
        requireMatch(info.state === 'running' && info.detached)
      }
      if (action === 'delete') {
        if (
          request.workValidated !== true ||
          request.confirmSandboxId !== st.sandboxId ||
          !['suspended', 'deleting'].includes(st.phase)
        )
          throw Error('retention_blocked')
        const observed = await sbx.inspect(run, sandboxName, st.sandboxId)
        if (observed) {
          requireMatch(
            observed.id === st.sandboxId && observed.state === 'stopped' && observed.sessions === 0
          )
          if (st.phase === 'deleting') throw Error('recovery_required')
          st.phase = 'deleting'
          await store.write(st)
          await sbx.remove(run, st, files)
        } else if (st.phase !== 'deleting') throw Error('identity_conflict')
        if (await sbx.inspect(run, sandboxName, st.sandboxId)) throw Error('removal_uncertain')
        if (paired) await transport.unlink(run, st)
        st.phase = 'deleted'
        await store.write(st)
        return st
      }
      if (st?.phase === 'deleting') throw Error('recovery_required')
      if (action === 'suspend') {
        const info = await inspect()
        if (info.sessions !== 0) throw Error('active_sessions')
        if (info.state === 'running') {
          requireMatch(st.phase === 'ready' && info.detached)
          await transport.assertIdle(run, st)
          await sbx.suspend(run, st)
        }
        const stopped = await inspect()
        requireMatch(stopped.state === 'stopped' && stopped.sessions === 0)
        st.phase = 'suspended'
        await store.write(st)
        return st
      }
      if (st?.phase === 'suspended' && action !== 'resume') {
        if (action !== 'status') throw Error('stopped')
        requireMatch((await inspect()).state === 'stopped')
        return st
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
          }, checkProfile)
          requireMatch(!st.sandboxId || detachedId === st.sandboxId)
          st.sandboxId = detachedId
          requireMatch(validId(st.sandboxId))
          st.phase = 'connecting'
          await store.write(st)
        } else {
          const info = await inspect()
          if (st.phase === 'suspended' && info.state !== 'stopped') throw Error('identity_conflict')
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
          if (paired) await transport.verifyMission(run, st)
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
        if (paired) {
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
        return paired ? st : { ...st, pairingCode: link.pairingCode }
      } catch (error) {
        if (journal) await store.write({ ...st, phase: 'degraded' })
        throw error
      }
    })
  }
}
