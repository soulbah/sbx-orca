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
