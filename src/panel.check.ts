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

export default defineCheck({
  mission: { requests: { snapshot: () => ({ files: [], jobs: [], instances: [] }) } },
  review: { requests: { snapshot: () => ({ files: [], jobs: [review], instances: [] }) } }
})
