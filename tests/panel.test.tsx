import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'

type Snapshot = {
  files: string[]
  approvals: { files: string[]; approvalHash: string }[]
  preview?: { files: string[]; plan: string; token: string }
  instances: {
    instanceId: string
    owner: string
    phase: string
    sandboxName: string
    sandboxId?: string
    environmentId?: string
    workspaceSelector?: string
    projectRoot?: string
    files: string[]
    automated: boolean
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
  | { action: 'ensure' | 'resume' | 'status' | 'suspend'; instanceId: string }
  | { action: 'delete'; instanceId: string; confirmSandboxId: string; workValidated: true }
  | { action: 'approve' | 'cancel'; instanceId: string; token: string }
  | { action: 'preview' }
  | { action: 'authorize'; token: string }
  | { action: 'revoke'; approvalHash: string }

function blankSnapshot(files: string[] = []): Snapshot {
  return { files, approvals: [], instances: [], jobs: [] }
}

test('shows complete plans for both owners and requires explicit approval or cancel', async () => {
  const missionPlan = 'name: mission-review\nworkload: shell\npermissions:\n  network: none'
  const recipePlan = 'name: recipe-review\nworkload: shell\nmounts:\n  - /workspace/project'
  let current: Snapshot = {
    files: [],
    approvals: [],
    instances: [],
    jobs: [
      {
        instanceId: 'mission-01',
        owner: 'mission',
        phase: 'approval',
        plan: missionPlan,
        token: 'synthetic-mission-token'
      },
      {
        instanceId: 'workspace-01',
        owner: 'recipe',
        phase: 'approval',
        plan: recipePlan,
        token: 'synthetic-recipe-token'
      }
    ]
  }
  const actions: unknown[] = []
  const host = mockHost({
    requests: {
      snapshot: () => current,
      action: (action: ActionRequest) => {
        actions.push(action)
        return current
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ label: 'Mission · mission-01' }))
  assert.ok(view.find({ label: 'Workspace recipe · workspace-01' }))
  assert.ok(view.find({ type: 'Code', text: missionPlan }))
  assert.ok(view.find({ type: 'Code', text: recipePlan }))
  assert.deepEqual(actions, [])

  await view.press({ text: 'Approve Mission and create' })
  assert.deepEqual(actions[0], {
    action: 'approve',
    instanceId: 'mission-01',
    token: 'synthetic-mission-token'
  })

  assert.ok(view.find({ type: 'Code', text: recipePlan }))
  await view.press({ text: 'Cancel Workspace recipe request' })
  assert.deepEqual(actions[1], {
    action: 'cancel',
    instanceId: 'workspace-01',
    token: 'synthetic-recipe-token'
  })

  current = {
    files: [],
    approvals: [],
    instances: [
      {
        instanceId: 'workspace-01',
        owner: 'recipe',
        phase: 'ready',
        sandboxName: 'sbx-workspace-01',
        environmentId: 'env-synthetic',
        workspaceSelector: 'workspace-synthetic',
        projectRoot: '/tmp/synthetic-project',
        files: ['/tmp/synthetic-workload.yaml'],
        automated: false
      }
    ],
    jobs: []
  }
  await view.post('changed', current)
  assert.ok(view.find({ label: 'sbx-workspace-01' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('configures ordered files and exposes create, inspect, and resume actions', async () => {
  let current = blankSnapshot()
  const actions: unknown[] = []
  const host = mockHost({
    requests: {
      snapshot: () => current,
      action: (action: ActionRequest) => {
        actions.push(action)
        if (action.action === 'configure') current = { ...current, files: action.files }
        return current
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ text: /shell with Orca Server and no host project mount/ }))
  await view.type(
    { label: 'Ordered SBX file paths' },
    '/tmp/synthetic-workload.yaml\n/tmp/synthetic-overlay.yaml',
    { replace: true }
  )
  await view.press({ text: 'Save SBX file order' })
  assert.deepEqual(actions[0], {
    action: 'configure',
    files: ['/tmp/synthetic-workload.yaml', '/tmp/synthetic-overlay.yaml']
  })

  await view.type({ label: 'Mission ID' }, 'mission-stable-01', { replace: true })
  await view.press({ text: 'Create / reuse' })
  await view.press({ text: 'Inspect' })
  await view.press({ text: 'Resume' })
  assert.deepEqual(actions.slice(1), [
    { action: 'ensure', instanceId: 'mission-stable-01' },
    { action: 'status', instanceId: 'mission-stable-01' },
    { action: 'resume', instanceId: 'mission-stable-01' }
  ])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('hides raw command errors and reports failed requests safely', async () => {
  const host = mockHost({
    requests: {
      snapshot: () => blankSnapshot(),
      action: () => {
        throw new Error('sbx raw command output token=synthetic-secret')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.type({ label: 'Mission ID' }, 'mission-fail-01', { replace: true })
  await view.press({ text: 'Resume' })

  assert.ok(view.find({ label: 'Request failed' }))
  assert.equal(JSON.stringify(view.tree()).includes('synthetic-secret'), false)
  assert.equal(JSON.stringify(view.tree()).includes('raw command output'), false)
  assert.equal(view.find({ text: 'Resume' })?.disabled, true)
  assert.equal(view.find({ text: 'Inspect' })?.disabled, false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('previews current saved configuration before authorizing and revokes by approval hash', async () => {
  const savedFiles = ['/tmp/synthetic-workload.yaml', '/tmp/synthetic-overlay.yaml']
  let current: Snapshot = blankSnapshot(savedFiles)
  const actions: unknown[] = []
  const host = mockHost({
    requests: {
      snapshot: () => current,
      action: (action: ActionRequest) => {
        actions.push(action)
        if (action.action === 'preview') {
          current = {
            ...current,
            preview: {
              files: [...current.files],
              plan: 'ENVIRONMENT\n  Name: sbxo-synthetic\n\nSANDBOX\n  + sbxo-synthetic',
              token: 'synthetic-configuration-token'
            }
          }
        } else if (action.action === 'authorize') {
          const approved = {
            ...current,
            approvals: [{ files: [...savedFiles], approvalHash: 'synthetic-approval-hash' }]
          }
          delete approved.preview
          current = approved
        } else if (action.action === 'revoke') {
          current = { ...current, approvals: [] }
        }
        return current
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  await view.press({ text: 'Preview saved configuration' })
  assert.deepEqual(actions[0], { action: 'preview' })
  assert.ok(view.find({ type: 'Code', text: /sbxo-synthetic/ }))

  await view.press({ text: 'Authorize saved configuration' })
  assert.deepEqual(actions[1], { action: 'authorize', token: 'synthetic-configuration-token' })
  await view.settled()
  assert.ok(
    view.find({ text: 'Approval hash: synthetic-approval-hash' }),
    JSON.stringify(view.tree())
  )

  await view.press({ text: 'Revoke approval' })
  assert.deepEqual(actions[2], { action: 'revoke', approvalHash: 'synthetic-approval-hash' })
  await view.settled()
  assert.ok(view.find({ text: 'No active configuration approvals.' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('suspends and resumes Missions, keeps Recipe resume in Orca, and gates deletion', async () => {
  let current: Snapshot = {
    ...blankSnapshot(),
    instances: [
      {
        instanceId: 'mission-ready-01',
        owner: 'mission',
        phase: 'ready',
        sandboxName: 'sbx-mission-ready-01',
        sandboxId: 'sandbox-ready-01',
        files: ['/tmp/synthetic-workload.yaml'],
        automated: false
      },
      {
        instanceId: 'mission-suspended-01',
        owner: 'mission',
        phase: 'suspended',
        sandboxName: 'sbx-mission-suspended-01',
        sandboxId: 'sandbox-suspended-01',
        files: [],
        automated: true
      },
      {
        instanceId: 'recipe-suspended-01',
        owner: 'recipe',
        phase: 'suspended',
        sandboxName: 'sbx-recipe-suspended-01',
        sandboxId: 'sandbox-recipe-01',
        files: [],
        automated: false
      }
    ]
  }
  const actions: unknown[] = []
  const host = mockHost({
    requests: {
      snapshot: () => current,
      action: (action: ActionRequest) => {
        actions.push(action)
        if (action.action === 'delete') {
          current = {
            ...current,
            instances: current.instances.filter((instance) => instance.instanceId !== action.instanceId)
          }
        }
        return current
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ text: 'Automated: Yes' }))
  assert.ok(view.find({ type: 'Code', text: '/tmp/synthetic-workload.yaml' }))
  assert.ok(view.find({ text: 'Resume this workspace in Orca Recipe controls.' }))
  assert.equal(view.find({ text: 'Resume mission recipe-suspended-01' }), null)
  await view.type({ label: 'Mission ID' }, 'recipe-suspended-01', { replace: true })
  await view.settled()
  assert.equal(view.find({ text: 'Resume' })?.disabled, true)
  assert.ok(
    JSON.stringify(view.tree()).includes('Resume this Workspace Recipe from its Orca Recipe controls.'),
    JSON.stringify(view.tree())
  )

  await view.press({ text: 'Suspend instance mission-ready-01' })
  assert.deepEqual(actions[0], { action: 'suspend', instanceId: 'mission-ready-01' })
  await view.press({ text: 'Resume mission mission-suspended-01' })
  assert.deepEqual(actions[1], { action: 'resume', instanceId: 'mission-suspended-01' })

  assert.equal(view.find({ text: 'Delete suspended instance' })?.disabled, true)
  await view.type({ label: 'Type exact sandbox ID' }, 'sandbox-suspended-01', { replace: true })
  await view.press({ text: 'Confirm saved and validated work' })
  assert.equal(view.find({ text: 'Delete suspended instance' })?.disabled, false)
  await view.press({ text: 'Delete suspended instance' })
  assert.deepEqual(actions[2], {
    action: 'delete',
    instanceId: 'mission-suspended-01',
    confirmSandboxId: 'sandbox-suspended-01',
    workValidated: true
  })
  assert.equal(view.find({ label: 'sbx-mission-suspended-01' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('checks a cloud draft without saving and clears results on edits', async () => {
  const calls: unknown[] = []
  const host = mockHost({
    requests: {
      snapshot: () => blankSnapshot(),
      checkCloudPlan: (input: unknown) => {
        calls.push(input)
        return calls.length === 1 ? 'cloud_access_required' : 'planned'
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: 'Docker Cloud' })
  await view.press({ text: 'Check Docker Cloud plan' })
  assert.ok(view.find({ text: /Docker Agentic Platform subscription/ }))
  await view.type({ label: 'Ordered SBX file paths' }, '/tmp/example.yaml', { replace: true })
  assert.ok(!view.find({ text: /Docker Agentic Platform subscription/ }))
  await view.press({ text: 'Check Docker Cloud plan' })
  assert.ok(view.find({ text: /SBX returned a cloud plan/ }))
  assert.deepEqual(calls, [{ files: [] }, { files: ['/tmp/example.yaml'] }])
  await view.press({ text: 'Refresh' })
  assert.ok(!view.find({ text: /SBX returned a cloud plan/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('cloud beta defaults to local and cannot dispatch when disabled', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { snapshot: () => blankSnapshot() } }) })
  await view.settled()
  assert.ok(view.find({ text: 'Create / reuse' }))
  await view.press({ text: 'Docker Cloud' })
  assert.ok(view.find({ label: 'Preview only' }))
  await view.type({ label: 'Cloud instance ID' }, 'check-1', { replace: true })
  assert.equal(view.find({ text: 'Review or reconnect' })?.disabled, true)
  assert.ok(!view.find({ text: 'Create / reuse' }))
  await view.press({ text: 'Local' })
  assert.ok(view.find({ text: 'Create / reuse' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('cloud workspace submits exact settings and explicitly accepts charges', async () => {
  const calls: unknown[] = []
  const current = { ...blankSnapshot(), cloudEnabled: true, cloudInstances: [] }
  const host = mockHost({
    requests: {
      snapshot: () => current,
      action: (input: ActionRequest) => {
        calls.push(input)
        if (input.action !== 'ensure') return current
        return { ...current, jobs: [{
          instanceId: 'ws-1', owner: 'recipe', cloud: true, phase: 'approval',
          plan: 'Cloud charges may apply.', token: 'test-token'
        }] }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: 'Docker Cloud' })
  await view.press({ text: 'Git workspace' })
  await view.type({ label: 'Cloud instance ID' }, 'ws-1', { replace: true })
  const url = 'https://example.org/demo.git'
  const commit = 'a'.repeat(40)
  await view.type({ label: 'HTTPS origin' }, url, { replace: true })
  assert.equal(view.find({ text: 'Review or reconnect' })?.disabled, true)
  await view.type({ label: 'Full commit ID' }, commit, { replace: true })
  await view.press({ text: 'medium' })
  await view.press({ text: '1h' })
  await view.press({ text: 'Review or reconnect' })
  assert.deepEqual(calls[0], {
    action: 'ensure', owner: 'recipe', cloud: true, files: [], instanceId: 'ws-1',
    size: 'medium', ttl: '1h', hints: { url, commit }
  })
  await view.press({ text: 'Accept possible charges and continue' })
  assert.deepEqual(calls[1], { action: 'approve', token: 'test-token', instanceId: 'ws-1', acceptCharges: true })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('expired cloud records never display ready or expose lifecycle controls', async () => {
  const view = await mount(panel, { host: mockHost({ requests: {
    snapshot: () => ({
      ...blankSnapshot(['/tmp/local.yaml']), cloudEnabled: true,
      cloudInstances: [{
        instanceId: 'earlier', owner: 'mission', phase: 'ready', cloudState: 'expired',
        sandboxName: 'mission-old', sandboxId: 'sbx_old'
      }]
    })
  } }) })
  await view.settled()
  await view.press({ text: 'Docker Cloud' })
  assert.ok(view.find({ label: 'Manual review required' }))
  assert.ok(!view.find({ text: 'Ready' }))
  assert.ok(!view.find({ text: 'Reconnect cloud instance' }))
  assert.ok(!view.find({ text: 'Suspend instance earlier' }))
  assert.ok(view.find({ label: 'Shell default' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('interrupted cloud deletion requires the exact ID before finishing cleanup', async () => {
  const view = await mount(panel, { host: mockHost({ requests: {
    snapshot: () => ({
      ...blankSnapshot([]), cloudEnabled: true,
      cloudInstances: [{
        instanceId: 'earlier', owner: 'mission', phase: 'deleting', cloudState: 'missing',
        sandboxName: 'mission-old', sandboxId: 'sbx_old'
      }]
    })
  } }) })
  await view.settled()
  await view.press({ text: 'Docker Cloud' })
  const cleanup = () => view.find({ text: 'Finish cloud cleanup' })
  assert.equal(cleanup()?.disabled, true)
  assert.ok(!view.find({ text: 'Resume instance earlier' }))
  await view.type({ label: 'Type exact sandbox ID' }, 'sbx_old', { replace: true })
  assert.equal(cleanup()?.disabled, true)
  await view.press({ text: 'Confirm saved and validated work' })
  assert.ok(cleanup() && !cleanup()?.disabled)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
