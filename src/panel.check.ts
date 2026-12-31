import { defineCheck } from 'orca/testing'

const review = {
  instanceId: 'review-42',
  owner: 'mission',
  phase: 'approval',
  token: 'example',
  plan: [
    'ENVIRONMENT',
    '  Name:  mission-review-42-25122607',
    '',
    'SANDBOX',
    '  + mission-review-42-25122607',
    '      agent: shell',
    '',
    'KITS',
    '  + /home/demo/kits/orca-server'
  ].join('\n')
}

const configFiles = ['/home/demo/sbx/workload.yaml']

export default defineCheck({
  'unsupported-platform': {
    requests: {
      snapshot: () => ({ files: [], approvals: [], jobs: [], instances: [], error: 'unsupported_platform' })
    }
  },
  mission: {
    requests: { snapshot: () => ({ files: [], approvals: [], jobs: [], instances: [] }) }
  },
  resume: {
    requests: {
      snapshot: () => ({
        files: [],
        approvals: [],
        jobs: [],
        instances: [{
          instanceId: 'review-42',
          owner: 'mission',
          phase: 'suspended',
          sandboxName: 'mission-review-42-25122607',
          sandboxId: '11111111-2222-4333-8444-555555555555',
          environmentId: '22222222-3333-4444-8555-666666666666',
          workspaceSelector: 'id:33333333-4444-4555-8666-777777777777::/home/agent/.sbx-orca/mission',
          projectRoot: '/home/agent/.sbx-orca/mission',
          files: [],
          automated: false
        }]
      })
    }
  },
  review: {
    requests: {
      snapshot: () => ({
        files: configFiles,
        approvals: [{ files: configFiles, approvalHash: 'synthetic-config-approval' }],
        preview: {
          files: configFiles,
          plan: review.plan,
          token: 'synthetic-config-token'
        },
        jobs: [review],
        instances: []
      })
    }
  }
})
