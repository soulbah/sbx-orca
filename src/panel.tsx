import {
  Badge,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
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
  files: string[]
  instances: {
    instanceId: string
    owner: string
    phase: string
    sandboxName: string
    sandboxId?: string
    environmentId?: string
    workspaceSelector?: string
    projectRoot?: string
  }[]
  jobs: {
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
  | { action: 'configure'; files: string[] }
  | { action: 'ensure' | 'resume' | 'status'; instanceId: string }
  | { action: 'approve' | 'cancel'; instanceId: string; token: string }
type Instance = Snapshot['instances'][number]
type Job = Snapshot['jobs'][number]
type WorkerBridge = {
  request(name: 'snapshot', input: Record<string, never>): Promise<Snapshot>
  request(name: 'action', input: ActionRequest): Promise<Snapshot>
  on(event: 'changed', handler: (snapshot: Snapshot) => void): { dispose(): void }
}

const worker = plugin as unknown as WorkerBridge

const snapshotAtom = atom<Snapshot | null>(null)
const instanceIdAtom = atom('instance-id', '', { persist: 'plugin' })
const filesDraftAtom = atom('')
const busyAtom = atom<string | null>('loading')
const requestErrorAtom = atom<string | null>(null)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOptionalString(value: Record<string, unknown>, key: string, maxLength = 4096): boolean {
  return !(key in value) || (typeof value[key] === 'string' && value[key].length <= maxLength)
}

function isInstance(value: unknown): value is Instance {
  if (!isRecord(value)) return false
  return (
    typeof value.instanceId === 'string' &&
    value.instanceId.length > 0 &&
    value.instanceId.length <= 256 &&
    typeof value.owner === 'string' &&
    value.owner.length > 0 &&
    value.owner.length <= 64 &&
    typeof value.phase === 'string' &&
    value.phase.length > 0 &&
    value.phase.length <= 64 &&
    typeof value.sandboxName === 'string' &&
    value.sandboxName.length > 0 &&
    value.sandboxName.length <= 256 &&
    hasOptionalString(value, 'environmentId', 1024) &&
    hasOptionalString(value, 'workspaceSelector', 1024) &&
    hasOptionalString(value, 'projectRoot', 4096)
  )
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
    hasOptionalString(value, 'plan', 1_000_000) &&
    hasOptionalString(value, 'token', 4096) &&
    hasOptionalString(value, 'error')
  )
}

function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value)) return false
  return (
    Array.isArray(value.files) &&
    value.files.length <= 31 &&
    value.files.every((path) => typeof path === 'string' && path.length > 0 && path.length <= 4096) &&
    Array.isArray(value.instances) &&
    value.instances.length <= 256 &&
    value.instances.every(isInstance) &&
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
  if (syncFiles) set(filesDraftAtom, value.files.join('\n'))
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

async function runAction(action: ActionRequest): Promise<void> {
  if (read(busyAtom) !== null) return
  set(busyAtom, action.action)
  set(requestErrorAtom, null)
  try {
    receiveSnapshot(await worker.request('action', action), action.action === 'configure')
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
  if (phase === 'approval') return 'warning'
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

function showBusyLabel(busy: string): string {
  if (busy === 'loading' || busy === 'refresh') return 'Refreshing sandbox state'
  if (busy === 'configure') return 'Saving SBX file order'
  if (busy === 'ensure') return 'Creating or reusing sandbox'
  if (busy === 'resume') return 'Resuming sandbox'
  if (busy === 'status') return 'Inspecting sandbox'
  if (busy === 'approve') return 'Approving plan'
  if (busy === 'cancel') return 'Cancelling request'
  return 'Working'
}

function renderInstance(instance: Instance, index: number) {
  return (
    <Card key={`${instance.owner}:${instance.instanceId}:${index}`} title={instance.sandboxName}>
      <Stack gap="xs">
        <Row gap="xs" wrap>
          <Badge tone={phaseTone(instance.phase)}>{phaseLabel(instance.phase)}</Badge>
          <Badge>{ownerLabel(instance.owner)}</Badge>
        </Row>
        <Text size="xs">Instance ID: {instance.instanceId}</Text>
        {instance.sandboxId ? <Text size="xs">Sandbox ID: {instance.sandboxId}</Text> : null}
        {instance.environmentId ? <Text size="xs">Environment: {instance.environmentId}</Text> : null}
        {instance.workspaceSelector ? <Text size="xs">Workspace: {instance.workspaceSelector}</Text> : null}
        {instance.projectRoot ? <Text size="xs">Project root: {instance.projectRoot}</Text> : null}
      </Stack>
    </Card>
  )
}

function guidance(code?: string) {
  switch (code) {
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
      title={`${ownerLabel(job.owner)} · ${job.instanceId}`}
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
                  onPress={() => void runAction({ action: 'approve', instanceId: job.instanceId, token })}
                >
                  Approve {ownerLabel(job.owner)} and create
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

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const instanceId = read(instanceIdAtom)
  const filesDraft = read(filesDraftAtom)
  const busy = read(busyAtom)
  const requestError = read(requestErrorAtom)
  const filesResult = parseFiles(filesDraft)
  const selectedId = instanceId.trim()
  const hasApprovalForSelected =
    selectedId.length > 0 &&
    (snapshot?.jobs.some((job) => job.instanceId === selectedId && job.phase === 'approval') ?? false)
  const controlsDisabled = busy !== null
  const stateActionsDisabled =
    controlsDisabled || snapshot === null || Boolean(snapshot?.error) || requestError !== null

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm" wrap>
        <Stack gap="xs">
          <Heading>Docker Sandboxes</Heading>
          <Text muted size="sm">
            Configure SBX, manage Mission instances, and review Workspace requests.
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

      <Card title="Mission" description="Create or reopen a standalone sandbox with a stable ID.">
        <Stack gap="sm">
          <Input
            label="Instance ID"
            value={instanceId}
            placeholder="e.g. review-task-01"
            maxLength={128}
            disabled={controlsDisabled}
            onChange={(value) => set(instanceIdAtom, value)}
          />
          <Text muted size="xs">
            Reuse the same ID to reopen this Mission sandbox.
          </Text>
          {hasApprovalForSelected ? (
            <Callout tone="warning" title="Approval already pending">
              Review the matching plan below before taking another action for this ID.
            </Callout>
          ) : null}
          <Row gap="xs" wrap>
            <Button
              disabled={stateActionsDisabled || selectedId.length === 0 || hasApprovalForSelected}
              onPress={() => void runAction({ action: 'ensure', instanceId: selectedId })}
            >
              Create / reuse
            </Button>
            <Button
              variant="outline"
              disabled={controlsDisabled || selectedId.length === 0}
              onPress={() => void runAction({ action: 'status', instanceId: selectedId })}
            >
              Inspect
            </Button>
            <Button
              variant="ghost"
              disabled={stateActionsDisabled || selectedId.length === 0}
              onPress={() => void runAction({ action: 'resume', instanceId: selectedId })}
            >
              Resume
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="Native SBX files" description="Absolute host paths in merge order, one file per line.">
        <Stack gap="sm">
          <Textarea
            label="Ordered SBX file paths"
            value={filesDraft}
            rows={5}
            disabled={stateActionsDisabled}
            onChange={(value) => set(filesDraftAtom, value)}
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
              Empty list uses a shell workload and appends the bundled Orca Server kit automatically.
            </Callout>
          ) : null}
          {snapshot !== null && !snapshot.error && !filesResult.error && filesResult.files.length > 0 ? (
            <Text muted size="xs">
              {filesResult.files.length} ordered file{filesResult.files.length === 1 ? '' : 's'}.
            </Text>
          ) : null}
          <Button
            variant="outline"
            disabled={stateActionsDisabled || filesResult.error !== null}
            onPress={() => void runAction({ action: 'configure', files: filesResult.files })}
          >
            Save SBX file order
          </Button>
        </Stack>
      </Card>

      <Card title="Workspace VM Recipe" description="For an existing Git project in Orca Workspace.">
        <Stack gap="xs">
          <Text>
            Choose Docker Sandbox from the project’s VM Recipe menu. Resume Git workspaces from Orca.
          </Text>
          <Text muted size="xs">
            Review the Workspace plan below before creation.
          </Text>
        </Stack>
      </Card>

      <Separator />

      <Stack gap="sm">
        <Heading level={2}>Pending approvals and activity</Heading>
        {snapshot === null ? (
          <EmptyState
            title={busy === 'loading' ? 'Loading sandbox state' : 'No sandbox state loaded'}
            description="Refresh to read instances and approval requests."
          />
        ) : snapshot.jobs.length === 0 ? (
          <EmptyState
            title="No active requests"
            description="Mission and Workspace recipe approvals will appear here."
          />
        ) : (
          <Stack gap="sm">
            {snapshot.jobs.map((job, index) => renderJob(job, index, stateActionsDisabled))}
          </Stack>
        )}
      </Stack>

      <Stack gap="sm">
        <Heading level={2}>Instances</Heading>
        {snapshot === null || snapshot.instances.length === 0 ? (
          <Text muted size="sm">
            No instances reported.
          </Text>
        ) : (
          <Stack gap="sm">
            {snapshot.instances.map((instance, index) => renderInstance(instance, index))}
          </Stack>
        )}
      </Stack>
    </Stack>
  )
}
