import { defineCheck } from 'orca/testing'

const review = {
  instanceId: 'review-42',
  owner: 'mission',
  phase: 'approval',
  token: 'example',
  plan: [
    'ENVIRONMENT',
    '  Name:  sbxo-0a53cfe0d58269f52d9064beabb45818',
    '',
    'SANDBOX',
    '  + sbxo-0a53cfe0d58269f52d9064beabb45818',
    '      agent: shell',
    '',
    'KITS',
    '  + /home/demo/kits/orca-server'
  ].join('\n')
}

const configFiles = ['/home/demo/sbx/workload.yaml']

export default defineCheck({
  mission: {
    requests: { snapshot: () => ({ files: [], approvals: [], jobs: [], instances: [] }) }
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
