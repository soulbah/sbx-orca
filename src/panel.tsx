import {
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Heading,
  Input,
  Row,
  Separator,
  Spinner,
  Stack,
  Text,
  Textarea,
  atom,
  plugin,
  read,
  set,
  type PanelContext
} from 'orca'

type Snapshot = {
  cloudEnabled?: boolean
  cloudInstances?: Snapshot['instances']
  files: string[]
  approvals: {
    files: string[]
    approvalHash: string
  }[]
  preview?: {
    files: string[]
    plan: string
    token: string
  }
  instances: {
    instanceId: string
    owner: string
    phase: string
    cloudState?: string
    sandboxName: string
    sandboxId?: string
    environmentId?: string
    workspaceSelector?: string
    projectRoot?: string
    files?: string[]
    automated?: boolean
  }[]
  jobs: {
    cloud?: boolean
    instanceId: string
    owner: string
    phase: 'planning' | 'approval' | 'running' | 'ready' | 'failed'
    plan?: string
    token?: string
    error?: string
  }[]
  error?: string
}
type ActionRequest =
  | { action: 'cloudAudit' }
  | { action: 'reconnect'; cloud: true; instanceId: string }
  | { action: 'ensure'; cloud: true; files: string[]; owner: string; instanceId: string; size: string; ttl: string; hints?: { url: string; commit: string } }
  | { action: 'configure'; files: string[] }
  | { action: 'ensure' | 'resume' | 'status' | 'suspend'; cloud?: boolean; instanceId: string }
  | { action: 'delete'; cloud?: boolean; instanceId: string; confirmSandboxId: string; workValidated: true }
  | { action: 'approve' | 'cancel'; acceptCharges?: true; instanceId: string; token: string }
  | { action: 'preview' }
  | { action: 'authorize'; token: string }
  | { action: 'revoke'; approvalHash: string }
type Instance = Snapshot['instances'][number]
type Job = Snapshot['jobs'][number]
type DeleteConfirmation = { sandboxId: string; workValidated: boolean }
type WorkerBridge = {
  request(name: 'checkCloudPlan', input: { files: string[] }): Promise<unknown>
  request(name: 'snapshot', input: Record<string, never>): Promise<Snapshot>
  request(name: 'action', input: ActionRequest): Promise<Snapshot>
  on(event: 'changed', handler: (snapshot: Snapshot) => void): { dispose(): void }
}

const worker = plugin as unknown as WorkerBridge

const snapshotAtom = atom<Snapshot | null>(null)
const instanceIdAtom = atom('instance-id', '', { persist: 'plugin' })
const filesDraftAtom = atom('')
const cloudModeAtom = atom(false)
const cloudFilesAtom = atom('')
const cloudIdAtom = atom('')
const gitModeAtom = atom(false)
const originAtom = atom('')
const commitAtom = atom('')
const sizeAtom = atom('small')
const ttlAtom = atom('30m')
const cloudCheckAtom = atom<string | null>(null)
const busyAtom = atom<string | null>('loading')
const requestErrorAtom = atom<string | null>(null)
const deleteConfirmationsAtom = atom<Record<string, DeleteConfirmation>>({})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOptionalString(value: Record<string, unknown>, key: string, maxLength = 4096): boolean {
  return !(key in value) || (typeof value[key] === 'string' && value[key].length <= maxLength)
}

function isFileList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 31 &&
    value.every(
      (path) =>
        typeof path === 'string' &&
        path.length > 0 &&
        path.length <= 4096 &&
        path.startsWith('/')
    ) &&
    new Set(value).size === value.length &&
    value.reduce((size, path) => size + path.length, 0) <= 32768
  )
}

function isInstance(value: unknown): value is Instance {
  if (!isRecord(value)) return false
  return (
    typeof value.instanceId === 'string' &&
    value.instanceId.length > 0 &&
    value.instanceId.length <= 256 &&
    (value.owner === 'mission' || value.owner === 'recipe') &&
    typeof value.phase === 'string' &&
    value.phase.length > 0 &&
    value.phase.length <= 64 &&
    typeof value.sandboxName === 'string' &&
    value.sandboxName.length > 0 &&
    value.sandboxName.length <= 256 &&
    hasOptionalString(value, 'cloudState', 32) &&
    hasOptionalString(value, 'sandboxId', 1024) &&
    hasOptionalString(value, 'environmentId', 1024) &&
    hasOptionalString(value, 'workspaceSelector', 1024) &&
    hasOptionalString(value, 'projectRoot', 4096) &&
    (!('files' in value) || isFileList(value.files)) &&
    (!('automated' in value) || typeof value.automated === 'boolean')
  )
}

function isInstanceList(value: unknown): value is Instance[] {
  return (
    Array.isArray(value) &&
    value.length <= 256 &&
    value.every(isInstance) &&
    new Set(value.map((instance) => instance.instanceId)).size === value.length
  )
}

function isApprovalList(value: unknown): value is Snapshot['approvals'] {
  if (!Array.isArray(value) || value.length > 256) return false
  const hashes: string[] = []
  for (const approval of value) {
    if (
      !isRecord(approval) ||
      !isFileList(approval.files) ||
      typeof approval.approvalHash !== 'string' ||
      approval.approvalHash.length === 0 ||
      approval.approvalHash.length > 256
    ) {
      return false
    }
    hashes.push(approval.approvalHash)
  }
  return new Set(hashes).size === hashes.length
}

function isJob(value: unknown): value is Job {
  if (!isRecord(value)) return false
  const phases = ['planning', 'approval', 'running', 'ready', 'failed']
  return (
    typeof value.instanceId === 'string' &&
    value.instanceId.length > 0 &&
    value.instanceId.length <= 256 &&
    typeof value.owner === 'string' &&
    value.owner.length > 0 &&
    value.owner.length <= 64 &&
    typeof value.phase === 'string' &&
    phases.includes(value.phase) &&
    (value.cloud === undefined || typeof value.cloud === 'boolean') &&
    hasOptionalString(value, 'plan', 1_000_000) &&
    hasOptionalString(value, 'token', 4096) &&
    hasOptionalString(value, 'error')
  )
}

function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value)) return false
  return (
    isFileList(value.files) &&
    isApprovalList(value.approvals) &&
    (value.preview === undefined ||
      (isRecord(value.preview) &&
        isFileList(value.preview.files) &&
        typeof value.preview.plan === 'string' &&
        value.preview.plan.length > 0 &&
        value.preview.plan.length <= 1_000_000 &&
        typeof value.preview.token === 'string' &&
        value.preview.token.length > 0 &&
        value.preview.token.length <= 4096)) &&
    isInstanceList(value.instances) &&
    (value.cloudEnabled === undefined || typeof value.cloudEnabled === 'boolean') &&
    (value.cloudInstances === undefined || isInstanceList(value.cloudInstances)) &&
    Array.isArray(value.jobs) &&
    value.jobs.length <= 256 &&
    value.jobs.every(isJob) &&
    hasOptionalString(value, 'error')
  )
}

function receiveSnapshot(value: unknown, syncFiles = false): boolean {
  if (!isSnapshot(value)) {
    set(requestErrorAtom, 'Worker returned invalid state. Refresh before continuing.')
    return false
  }
  set(snapshotAtom, value)
  if (syncFiles) {
    set(cloudCheckAtom, null)
    set(filesDraftAtom, value.files.join('\n'))
  }
  set(requestErrorAtom, null)
  return true
}

function requestFailure(): string {
  return 'Request failed. Refresh sandbox state before retrying.'
}

async function loadInitial(signal: AbortSignal): Promise<void> {
  try {
    const result = await worker.request('snapshot', {})
    if (!signal.aborted) receiveSnapshot(result, true)
  } catch {
    if (!signal.aborted) set(requestErrorAtom, requestFailure())
  } finally {
    if (!signal.aborted) set(busyAtom, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    worker.on('changed', (next) => {
      receiveSnapshot(next)
    })
  )
  void loadInitial(ctx.signal)
}

async function refresh(): Promise<void> {
  if (read(busyAtom) !== null) return
  set(busyAtom, 'refresh')
  set(requestErrorAtom, null)
  try {
    receiveSnapshot(await worker.request('snapshot', {}), true)
  } catch {
    set(requestErrorAtom, requestFailure())
  } finally {
    set(busyAtom, null)
  }
}

async function checkCloudPlan(files: string[]): Promise<void> {
  if (read(busyAtom) !== null) return
  set(busyAtom, 'cloud')
  set(cloudCheckAtom, null)
  try {
    const result = await worker.request('checkCloudPlan', { files })
    if (result === 'planned') set(cloudCheckAtom, 'SBX returned a cloud plan. Creation and connection are untested.')
    else if (result === 'cloud_access_required')
      set(cloudCheckAtom, 'Check your Docker Agentic Platform subscription and sign in with sbx login using your Docker account.')
    else if (result === 'invalid_files') set(cloudCheckAtom, 'Check the number, length and order of SBX paths.')
    else if (result === 'busy') set(cloudCheckAtom, 'Wait for the current operation to finish and try again.')
    else if (result === 'changed') set(cloudCheckAtom, 'The files changed during the check. Try again.')
    else set(cloudCheckAtom, 'No cloud plan confirmed. Check Docker sign-in, SBX version and files for local mounts or port bindings.')
  } catch {
    set(cloudCheckAtom, 'Cloud check unavailable. Try again.')
  } finally {
    set(busyAtom, null)
  }
}

async function runAction(action: ActionRequest): Promise<void> {
  if (read(busyAtom) !== null) return
  set(busyAtom, action.action)
  set(requestErrorAtom, null)
  try {
    const next = await worker.request('action', action)
    const received = receiveSnapshot(next, action.action === 'configure')
    if (
      received &&
      action.action === 'delete' &&
      (action.cloud || !next.instances.some((instance) => instance.instanceId === action.instanceId))
    ) {
      const confirmations = { ...read(deleteConfirmationsAtom) }
      delete confirmations[action.instanceId]
      set(deleteConfirmationsAtom, confirmations)
    }
  } catch {
    set(requestErrorAtom, requestFailure())
  } finally {
    set(busyAtom, null)
  }
}

function ownerLabel(owner: string): string {
  if (owner === 'mission') return 'Mission'
  if (owner === 'recipe') return 'Workspace recipe'
  return 'Unknown owner'
}

function phaseTone(phase: string): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (phase === 'ready') return 'success'
  if (phase === 'failed') return 'danger'
  if (phase === 'approval' || phase === 'suspended') return 'warning'
  if (phase === 'planning' || phase === 'running') return 'accent'
  return 'neutral'
}

function phaseLabel(phase: string): string {
  return phase.length === 0 ? 'Unknown' : phase[0].toUpperCase() + phase.slice(1)
}

function parseFiles(value: string): { files: string[]; error: string | null } {
  if (value.length > 32768) {
    return { files: [], error: 'Keep the ordered SBX file list under 32 KiB.' }
  }
  const lines = value.split(/\r?\n/)
  const files = lines.filter((line) => line.trim().length > 0)
  if (files.some((path) => path.length > 4096)) {
    return { files, error: 'Keep each SBX path under 4 KiB.' }
  }
  if (files.some((path) => !path.startsWith('/'))) {
    return { files, error: 'Enter absolute paths, one per line.' }
  }
  if (new Set(files).size !== files.length) {
    return { files, error: 'Remove duplicate paths to keep merge order clear.' }
  }
  if (files.length > 31) {
    return { files, error: 'Use up to 31 files. The server kit occupies the final slot.' }
  }
  return { files, error: null }
}

function sameFiles(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index])
}

function updateDeleteConfirmation(instanceId: string, update: Partial<DeleteConfirmation>): void {
  const confirmations = read(deleteConfirmationsAtom)
  const current = confirmations[instanceId] ?? { sandboxId: '', workValidated: false }
  set(deleteConfirmationsAtom, { ...confirmations, [instanceId]: { ...current, ...update } })
}

function showBusyLabel(busy: string): string {
  if (busy === 'loading' || busy === 'refresh') return 'Refreshing sandbox state'
  if (busy === 'cloudAudit') return 'Checking cloud inventory'
  if (busy === 'reconnect') return 'Reconnecting cloud instance'
  if (busy === 'cloud') return 'Checking the Docker Cloud plan'
  if (busy === 'configure') return 'Saving SBX file order'
  if (busy === 'ensure') return 'Creating or reusing sandbox'
  if (busy === 'resume') return 'Resuming sandbox'
  if (busy === 'status') return 'Inspecting sandbox'
  if (busy === 'approve') return 'Approving plan'
  if (busy === 'cancel') return 'Cancelling request'
  if (busy === 'preview') return 'Previewing saved configuration'
  if (busy === 'authorize') return 'Authorizing saved configuration'
  if (busy === 'revoke') return 'Revoking configuration approval'
  if (busy === 'suspend') return 'Suspending sandbox'
  if (busy === 'delete') return 'Deleting suspended sandbox'
  return 'Working'
}

function renderInstance(instance: Instance, index: number, actionsDisabled: boolean, cloud = false) {
  const target = cloud ? { cloud: true } : {}
  const observed = instance.cloudState
  const blocked = cloud && (
    ['missing', 'expired', 'orphan', 'conflict', 'starting', 'stopping', 'deleting'].includes(observed ?? '') ||
    !['ready', 'deleted', 'suspended'].includes(instance.phase) ||
    (observed === 'running' && instance.phase === 'suspended')
  )
  const displayPhase = cloud ? observed ?? (instance.phase === 'ready' ? 'recorded' : instance.phase) : instance.phase
  const stopped = cloud && observed === 'stopped'
  const confirmation = read(deleteConfirmationsAtom)[instance.instanceId] ?? {
    sandboxId: '',
    workValidated: false
  }
  const suspended = instance.phase === 'suspended' || stopped
  const finishing = cloud && instance.phase === 'deleting' && observed === 'missing' && !!instance.sandboxId
  const canDelete =
    (suspended || finishing) &&
    typeof instance.sandboxId === 'string' &&
    instance.sandboxId.length > 0 &&
    confirmation.sandboxId === instance.sandboxId &&
    confirmation.workValidated

  return (
    <Card key={`${instance.owner}:${instance.instanceId}:${index}`} title={instance.sandboxName}>
      <Stack gap="xs">
        <Row gap="xs" wrap>
          <Badge tone={phaseTone(displayPhase)}>{phaseLabel(displayPhase)}</Badge>
          <Badge>{ownerLabel(instance.owner)}</Badge>
        </Row>
        <Text size="xs">Instance ID: {instance.instanceId}</Text>
        {instance.sandboxId ? <Text size="xs">Sandbox ID: {instance.sandboxId}</Text> : null}
        {instance.environmentId ? <Text size="xs">Environment: {instance.environmentId}</Text> : null}
        {instance.workspaceSelector ? <Text size="xs">Workspace: {instance.workspaceSelector}</Text> : null}
        {instance.projectRoot ? <Text size="xs">Project root: {instance.projectRoot}</Text> : null}
        {typeof instance.automated === 'boolean' ? (
          <Text size="xs">Automated: {instance.automated ? 'Yes' : 'No'}</Text>
        ) : (
          <Text muted size="xs">Automation status unavailable.</Text>
        )}
        {instance.files === undefined ? (
          <Text muted size="xs">SBX file list unavailable.</Text>
        ) : instance.files.length > 0 ? (
          <Code block>{instance.files.join('\n')}</Code>
        ) : (
          <Text muted size="xs">No host SBX files.</Text>
        )}
        {cloud && displayPhase === 'recorded' ? (
          <Text muted size="xs">Check cloud inventory or reconnect to verify the saved instance.</Text>
        ) : null}
        {blocked && !finishing ? (
          <Callout tone="warning" title="Manual review required">
            Check the exact ID and billing in Docker. The plugin keeps this record and will not adopt a replacement.
          </Callout>
        ) : null}
        {cloud && !blocked && !stopped && instance.phase === 'ready' ? (
          <Button disabled={actionsDisabled} onPress={() =>
            void runAction({ action: 'reconnect', cloud: true, instanceId: instance.instanceId })}>
            Reconnect cloud instance
          </Button>
        ) : null}
        {cloud && !blocked && instance.phase !== 'deleted' ? (
          <Button variant="outline" disabled={actionsDisabled}
            onPress={() => void runAction({ action: 'status', instanceId: instance.instanceId, cloud: true })}>
            Inspect cloud instance
          </Button>
        ) : null}
        {instance.phase === 'ready' && !blocked ? (
          <Button
            variant="outline"
            disabled={actionsDisabled}
            onPress={() => void runAction({ ...target, action: 'suspend', instanceId: instance.instanceId })}
          >
            {stopped ? 'Confirm stopped instance' : 'Suspend instance'} {instance.instanceId}
          </Button>
        ) : null}
        {suspended && !blocked && (cloud || instance.owner === 'mission' || instance.automated) ? (
          <Button
            variant="outline"
            disabled={actionsDisabled}
            onPress={() => void runAction({ ...target, action: 'resume', instanceId: instance.instanceId })}
          >
            Resume {instance.owner === 'mission' ? 'mission' : 'workspace'} {instance.instanceId}
          </Button>
        ) : null}
        {suspended && !cloud && instance.owner === 'recipe' && !instance.automated ? (
          <Text muted size="xs">Resume this workspace in Orca Recipe controls.</Text>
        ) : null}
        {(instance.phase === 'suspended' && !blocked) || finishing ? (
          <Stack gap="xs">
            <Callout tone="danger" title="Confirm deletion">
              {finishing
                ? 'The sandbox no longer appears in Docker. Confirm its ID to finish removing the Orca connection.'
                : 'Deleting this suspended sandbox can permanently erase files and scoped secrets. Save and validate work first.'}
            </Callout>
            {instance.sandboxId ? (
              <>
                <Input
                  label="Type exact sandbox ID"
                  value={confirmation.sandboxId}
                  placeholder={instance.sandboxId}
                  maxLength={1024}
                  disabled={actionsDisabled}
                  onChange={(value) =>
                    updateDeleteConfirmation(instance.instanceId, {
                      sandboxId: value,
                      workValidated: false
                    })
                  }
                />
                <Button
                  variant="ghost"
                  disabled={actionsDisabled}
                  onPress={() =>
                    updateDeleteConfirmation(instance.instanceId, {
                      workValidated: !confirmation.workValidated
                    })
                  }
                >
                  {confirmation.workValidated
                    ? 'Work saved and validated'
                    : 'Confirm saved and validated work'}
                </Button>
                <Button
                  tone="danger"
                  disabled={actionsDisabled || !canDelete}
                  onPress={() =>
                    void runAction({
                      ...target, action: 'delete',
                      instanceId: instance.instanceId,
                      confirmSandboxId: confirmation.sandboxId,
                      workValidated: true
                    })
                  }
                >
                  {finishing ? 'Finish cloud cleanup' : 'Delete suspended instance'}
                </Button>
              </>
            ) : (
              <Callout tone="warning" title="Deletion locked">
                Sandbox ID unavailable. Refresh before deleting this instance.
              </Callout>
            )}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

function guidance(code?: string) {
  switch (code) {
    case 'cloud_access_required':
      return 'Check your Docker Agentic Platform subscription and sign in with sbx login.'
    case 'cloud_expired':
      return 'The cloud sandbox expired. Check its ID and retained data in Docker.'
    case 'inventory_unavailable':
      return 'Cloud inventory is incomplete. Check your account and retry.'
    case 'cloud_disabled':
      return 'Cloud creation is disabled in this build.'
    case 'billing_consent_required':
      return 'Review the Cloud charges before continuing.'
    case 'stopped':
      return 'This Mission is stopped. Choose Resume to start it.'
    case 'invalid_id':
      return 'Use letters, numbers, underscores or hyphens. Start with a letter or number.'
    case 'unknown_instance':
      return 'Check the Mission ID or choose Create / reuse for a new Mission.'
    case 'busy':
      return 'Another request is running. Wait for it to finish.'
    case 'expired_approval':
    case 'cancelled':
      return 'Approval expired or was cancelled. Request a fresh plan to continue.'
    case 'invalid_git_context':
      return 'Check the HTTPS origin and commit of the selected project.'
    case 'host_commands':
      return 'The SBX plan changes when host commands are disabled. Review your files.'
    case 'invalid_path':
    case 'unsafe_file':
    case 'invalid_files':
      return 'Check file paths, ownership and permissions. Use regular files without symlinks.'
    case 'identity_conflict':
    case 'recovery_required':
      return 'Check the saved sandbox ID and original SBX files before reconnecting.'
    case 'workspace_incomplete':
      return 'Check the remote project registration and workspace selector. Save your files before recovery.'
    case 'port_unavailable':
      return 'Check the saved loopback port for another listener.'
    default:
      return 'Check Docker sign-in, SBX configuration and the exact sandbox state before retrying.'
  }
}

function renderJob(job: Job, index: number, actionsDisabled: boolean) {
  const hasPlan = typeof job.plan === 'string' && job.plan.length > 0
  const hasToken = typeof job.token === 'string' && job.token.length > 0
  const supportedOwner = job.owner === 'mission' || job.owner === 'recipe'
  const reviewable = job.phase === 'approval' && hasPlan && hasToken && supportedOwner
  const token = reviewable ? job.token : undefined

  return (
    <Card
      key={`${job.owner}:${job.instanceId}:${index}`}
      title={`${job.cloud ? 'Cloud · ' : ''}${ownerLabel(job.owner)} · ${job.instanceId}`}
    >
      <Stack gap="sm">
        <Row gap="xs" align="center" wrap>
          <Badge tone={phaseTone(job.phase)}>{phaseLabel(job.phase)}</Badge>
          {job.phase === 'planning' || job.phase === 'running' ? (
            <Spinner label={`${ownerLabel(job.owner)} request ${job.phase}`} labelHidden />
          ) : null}
        </Row>
        {job.phase === 'approval' ? (
          <>
            <Text muted size="xs">
              Review the files, mounts and permissions. Approval applies to this plan once.
            </Text>
            {hasPlan ? <Code block>{job.plan}</Code> : null}
            {!reviewable ? (
              <Callout tone="warning" title="Actions locked">
                Full plan, approval token, or recognized owner is unavailable. Refresh before acting.
              </Callout>
            ) : null}
            {reviewable && token ? (
              <Row gap="xs" wrap>
                <Button
                  disabled={actionsDisabled}
                  onPress={() => void runAction({ action: 'approve', instanceId: job.instanceId, token, ...(job.cloud ? { acceptCharges: true as const } : {}) })}
                >
                  {job.cloud ? 'Accept possible charges and continue' : `Approve ${ownerLabel(job.owner)} and create`}
                </Button>
                <Button
                  variant="ghost"
                  tone="danger"
                  disabled={actionsDisabled}
                  onPress={() => void runAction({ action: 'cancel', instanceId: job.instanceId, token })}
                >
                  Cancel {ownerLabel(job.owner)} request
                </Button>
              </Row>
            ) : null}
          </>
        ) : null}
        {job.phase === 'failed' ? (
          <Callout tone="danger" title="Request failed">
            {guidance(job.error)}
          </Callout>
        ) : null}
        {job.phase === 'ready' ? (
          <Text muted size="xs">
            Request completed.
          </Text>
        ) : null}
      </Stack>
    </Card>
  )
}

function cloudPanel(snapshot: Snapshot, disabled: boolean) {
  const draft = parseFiles(read(cloudFilesAtom))
  const git = read(gitModeAtom)
  const id = read(cloudIdAtom).trim()
  const url = read(originAtom)
  const commit = read(commitAtom)
  const size = read(sizeAtom)
  const ttl = read(ttlAtom)
  const valid = !draft.error && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) &&
    (!git || (/^https:\/\/[^@?#\s]+$/.test(url) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)))
  const locked = disabled || !snapshot.cloudEnabled
  return (
    <Stack gap="sm">
      <Card title="Docker Cloud · Experimental" description="New instances use the cloud files below. Local approvals do not apply.">
        <Stack gap="sm">
          {!snapshot.cloudEnabled ? (
            <Callout tone="warning" title="Preview only">
              Creation is disabled in this build. You can check the SBX files below with Docker Cloud.
            </Callout>
          ) : null}
          <Row gap="xs" wrap>
            <Button disabled={!git || disabled} onPress={() => set(gitModeAtom, false)}>Mission</Button>
            <Button disabled={git || disabled} onPress={() => set(gitModeAtom, true)}>Git workspace</Button>
          </Row>
          <Input label="Cloud instance ID" value={read(cloudIdAtom)} maxLength={128}
            disabled={disabled} onChange={(v) => set(cloudIdAtom, v)} />
          {git ? (
            <Stack gap="xs">
              <Input label="HTTPS origin" value={url} maxLength={4096} disabled={disabled}
                onChange={(v) => set(originAtom, v)} />
              <Input label="Full commit ID" value={commit} maxLength={64} disabled={disabled}
                onChange={(v) => set(commitAtom, v)} />
              <Text muted size="xs">Use a credential-free URL and the full lowercase commit hash.</Text>
            </Stack>
          ) : null}
          <Text size="xs">Size for new instances: {size}</Text>
          <Row gap="xs" wrap>
            {['small', 'medium', 'large'].map((value) => (
              <Button key={value} variant="outline" disabled={disabled || size === value}
                onPress={() => set(sizeAtom, value)}>{value}</Button>
            ))}
          </Row>
          <Text size="xs">Stop after: {ttl}</Text>
          <Row gap="xs" wrap>
            {['30m', '1h', '2h'].map((value) => (
              <Button key={value} variant="outline" disabled={disabled || ttl === value}
                onPress={() => set(ttlAtom, value)}>{value}</Button>
            ))}
          </Row>
          <Text size="xs">Docker may charge for compute and storage. Check billing before approving.</Text>
          <Button disabled={locked || !valid} onPress={() => void runAction({
            action: 'ensure', cloud: true, files: draft.files, instanceId: id, owner: git ? 'recipe' : 'mission',
            size, ttl, ...(git ? { hints: { url, commit } } : {})
          })}>Review or reconnect</Button>
          <Button variant="outline" disabled={locked} onPress={() => void runAction({ action: 'cloudAudit' })}>
            Check cloud inventory
          </Button>
        </Stack>
      </Card>
      {snapshot.cloudInstances?.map((row, i) => renderInstance(row, i, locked, true))}
    </Stack>
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  if (snapshot?.error === 'unsupported_platform') {
    return (
      <Callout tone="warning" title="Docker Sandbox Workspaces requires macOS">
        On Windows, create a sandbox with sbx and connect to it from Orca's SSH settings.
      </Callout>
    )
  }

  const cloudMode = read(cloudModeAtom)
  const instanceId = read(instanceIdAtom)
  const filesDraft = cloudMode ? read(cloudFilesAtom) : read(filesDraftAtom)
  const cloudCheck = read(cloudCheckAtom)
  const busy = read(busyAtom)
  const requestError = read(requestErrorAtom)
  const filesResult = parseFiles(filesDraft)
  const selectedId = instanceId.trim()
  const selectedInstances =
    snapshot?.instances.filter((instance) => instance.instanceId === selectedId) ?? []
  const selectedIsRecipe = selectedInstances.some((instance) => instance.owner === 'recipe')
  const selectedIdAmbiguous = selectedInstances.length > 1
  const hasApprovalForSelected =
    selectedId.length > 0 &&
    (snapshot?.jobs.some((job) => job.instanceId === selectedId && job.phase === 'approval') ?? false)
  const controlsDisabled = busy !== null
  const stateActionsDisabled =
    controlsDisabled || snapshot === null || Boolean(snapshot?.error) || requestError !== null
  const missionActionsDisabled = stateActionsDisabled || selectedIsRecipe || selectedIdAmbiguous
  const missionInspectDisabled =
    controlsDisabled ||
    snapshot === null ||
    Boolean(snapshot?.error) ||
    selectedIsRecipe ||
    selectedIdAmbiguous

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm" wrap>
        <Stack gap="xs">
          <Heading>Docker Sandbox Workspaces</Heading>
          <Text muted size="sm">
            Review each Docker Sandboxes plan before creation.
          </Text>
        </Stack>
        <Button variant="ghost" icon="refresh" disabled={controlsDisabled} onPress={() => void refresh()}>
          Refresh
        </Button>
      </Row>

      {busy !== null ? <Spinner label={showBusyLabel(busy)} /> : null}
      {requestError ? (
        <Callout tone="danger" title={snapshot === null ? 'Sandbox state unavailable' : 'Request failed'}>
          {requestError}
        </Callout>
      ) : null}
      {snapshot?.error ? (
        <Callout tone="danger" title="Request failed">
          {guidance(snapshot.error)}
        </Callout>
      ) : null}

      {snapshot && snapshot.jobs.length > 0 ? (
        <Stack gap="sm">
          <Heading level={2}>Pending approvals and activity</Heading>
          {snapshot.jobs.map((job, index) => renderJob(job, index, stateActionsDisabled))}
          <Separator />
        </Stack>
      ) : null}

      <Row gap="xs" wrap>
        <Button variant="outline" disabled={controlsDisabled || !cloudMode}
          onPress={() => {
            set(deleteConfirmationsAtom, {})
            set(cloudModeAtom, false)
          }}>Local</Button>
        <Button variant="outline" disabled={controlsDisabled || cloudMode || !snapshot}
          onPress={() => {
            set(deleteConfirmationsAtom, {})
            set(cloudModeAtom, true)
          }}>Docker Cloud</Button>
      </Row>
      {cloudMode && snapshot ? cloudPanel(snapshot, stateActionsDisabled) : (
        <>
          {snapshot && snapshot.instances.length > 0 ? (
            <Stack gap="sm">
              <Heading level={2}>Instances</Heading>
              {snapshot.instances.map((instance, index) =>
                renderInstance(instance, index, stateActionsDisabled)
              )}
            </Stack>
          ) : null}

          <Card title="Mission" description="Start with an empty folder. No Git repository required.">
            <Stack gap="sm">
              <Input
                label="Mission ID"
                value={instanceId}
                placeholder="e.g. review-task-01"
                maxLength={128}
                disabled={controlsDisabled}
                onChange={(value) => set(instanceIdAtom, value)}
              />
              <Text muted size="xs">
                Use the same ID to reconnect.
              </Text>
              {hasApprovalForSelected ? (
                <Callout tone="warning" title="Approval already pending">
                  Review the matching plan above before taking another action for this ID.
                </Callout>
              ) : null}
              {selectedIsRecipe ? (
                <Callout tone="warning" title="Workspace Recipe controlled by Orca">
                  Resume this Workspace Recipe from its Orca Recipe controls.
                </Callout>
              ) : null}
              {selectedIdAmbiguous ? (
                <Callout tone="warning" title="Mission actions locked">
                  Multiple instances match this ID. Refresh and use the exact Mission ID before acting.
                </Callout>
              ) : null}
              <Row gap="xs" wrap>
                <Button
                  disabled={missionActionsDisabled || selectedId.length === 0 || hasApprovalForSelected}
                  onPress={() => void runAction({ action: 'ensure', instanceId: selectedId })}
                >
                  Create / reuse
                </Button>
                <Button
                  variant="outline"
                  disabled={missionInspectDisabled || selectedId.length === 0}
                  onPress={() => void runAction({ action: 'status', instanceId: selectedId })}
                >
                  Inspect
                </Button>
                <Button
                  variant="ghost"
                  disabled={missionActionsDisabled || selectedId.length === 0}
                  onPress={() => void runAction({ action: 'resume', instanceId: selectedId })}
                >
                  Resume
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title="Git workspace" description="Open an existing project at its current commit.">
            <Text>Choose Docker Sandbox in the project’s VM Recipe menu. Uncommitted edits stay local.</Text>
          </Card>

        </>
      )}

      <Card title={cloudMode ? 'Cloud SBX files' : 'Native SBX files'} description="Absolute host paths in merge order, one file per line.">
        <Stack gap="sm">
          <Textarea
            label="Ordered SBX file paths"
            value={filesDraft}
            rows={3}
            disabled={stateActionsDisabled}
            onChange={(value) => {
              set(cloudCheckAtom, null)
              if (cloudMode) set(cloudFilesAtom, value)
              else set(filesDraftAtom, value)
            }}
            placeholder="/absolute/path/to/workload.yaml"
          />
          {filesResult.error ? (
            <Text tone="danger" size="xs">
              {filesResult.error}
            </Text>
          ) : null}
          {snapshot === null ? (
            <Callout tone="warning" title="Configuration unavailable">
              Load sandbox state before saving SBX paths.
            </Callout>
          ) : null}
          {snapshot !== null && !snapshot.error && !filesResult.error && filesResult.files.length === 0 ? (
            <Callout tone="neutral" title="Shell default">
              Leave this empty for a shell with Orca Server and no host project mount.
            </Callout>
          ) : null}
          {snapshot !== null && !snapshot.error && !filesResult.error && filesResult.files.length > 0 ? (
            <Text muted size="xs">
              {filesResult.files.length} ordered file{filesResult.files.length === 1 ? '' : 's'}.
            </Text>
          ) : null}
          {!cloudMode ? (
            <Button
              variant="outline"
              disabled={stateActionsDisabled || filesResult.error !== null}
              onPress={() => void runAction({ action: 'configure', files: filesResult.files })}
            >
              Save SBX file order
            </Button>
          ) : (
            <>
              <Text muted size="xs">
                Check the paths above and the Orca Server kit with Docker Cloud without saving or creating a sandbox.
                This checks the files only. It does not validate size, lifetime or Git access.
              </Text>
              <Button
                variant="outline"
                disabled={stateActionsDisabled || filesResult.error !== null}
                onPress={() => void checkCloudPlan(filesResult.files)}
              >
                Check Docker Cloud plan
              </Button>
              {cloudCheck ? <Text size="xs">{cloudCheck}</Text> : null}
            </>
          )}
        </Stack>
      </Card>

      {!cloudMode ? <Card title="Saved configuration approval" description="Preview and authorize the current saved SBX file order.">
        <Stack gap="sm">
          {snapshot === null ? (
            <Callout tone="warning" title="Configuration unavailable">
              Load sandbox state before previewing saved SBX paths.
            </Callout>
          ) : snapshot.files.length > 0 ? (
            <Code block>{snapshot.files.join('\n')}</Code>
          ) : (
            <Text muted size="sm">Current saved configuration uses the shell default with no host files.</Text>
          )}
          <Button
            variant="outline"
            disabled={stateActionsDisabled}
            onPress={() => void runAction({ action: 'preview' })}
          >
            Preview saved configuration
          </Button>
          {snapshot?.preview ? (
            <Stack gap="sm">
              {!sameFiles(snapshot.preview.files, snapshot.files) ? (
                <Callout tone="warning" title="Preview is out of date">
                  Saved file order changed. Preview the current configuration again before authorizing.
                </Callout>
              ) : (
                <>
                  <Text muted size="xs">Allow local processes running as your account to create both modes with this configuration until revoked. Review mounts and access before authorizing.</Text>
                  <Code block>{snapshot.preview.plan}</Code>
                  <Button
                    disabled={stateActionsDisabled}
                    onPress={() =>
                      void runAction({ action: 'authorize', token: snapshot.preview?.token ?? '' })
                    }
                  >
                    Authorize saved configuration
                  </Button>
                </>
              )}
            </Stack>
          ) : null}
          {snapshot && snapshot.approvals.length > 0 ? (
            <Stack gap="xs">
              <Text>Active approvals</Text>
              {snapshot.approvals.map((approval) => (
                <Stack key={approval.approvalHash} gap="xs">
                  <Text size="xs">Approval hash: {approval.approvalHash}</Text>
                  <Text size="xs">
                    Files: {approval.files.length > 0 ? approval.files.join(', ') : 'Shell default'}
                  </Text>
                  <Button
                    variant="ghost"
                    tone="danger"
                    disabled={stateActionsDisabled}
                    onPress={() => void runAction({ action: 'revoke', approvalHash: approval.approvalHash })}
                  >
                    Revoke approval
                  </Button>
                </Stack>
              ))}
            </Stack>
          ) : snapshot ? (
            <Text muted size="xs">No active configuration approvals.</Text>
          ) : null}
        </Stack>
      </Card> : null}

    </Stack>
  )
}
