import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'

type Snapshot = {
  files: string[]
  instances: {
    instanceId: string
    owner: string
    phase: string
    sandboxName: string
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

function blankSnapshot(files: string[] = []): Snapshot {
  return { files, instances: [], jobs: [] }
}

test('shows complete plans for both owners and requires explicit approval or cancel', async () => {
  const missionPlan = 'name: mission-review\nworkload: shell\npermissions:\n  network: none'
  const recipePlan = 'name: recipe-review\nworkload: shell\nmounts:\n  - /workspace/project'
  let current: Snapshot = {
    files: [],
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
    instances: [
      {
        instanceId: 'workspace-01',
        owner: 'recipe',
        phase: 'ready',
        sandboxName: 'sbx-workspace-01',
        environmentId: 'env-synthetic',
        workspaceSelector: 'workspace-synthetic',
        projectRoot: '/tmp/synthetic-project'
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

  assert.ok(view.find({ text: /shell workload and appends the bundled Orca Server kit/ }))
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

  await view.type({ label: 'Instance ID' }, 'mission-stable-01', { replace: true })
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
  await view.type({ label: 'Instance ID' }, 'mission-fail-01', { replace: true })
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
