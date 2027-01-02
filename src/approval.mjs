import { hash, profile } from './host.mjs'

const MAX_PLAN = 1 << 20
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/
const HASH = /^[a-f0-9]{64}$/
const NORMALIZED_NAME = '<SBX_NAME>'

export function identityLines(plan, expectedName) {
  if (
    typeof plan !== 'string' ||
    plan.length === 0 ||
    Buffer.byteLength(plan, 'utf8') > MAX_PLAN ||
    plan.includes('\0') ||
    plan.includes('\r')
  ) {
    throw Error('unsupported_plan')
  }

  const lines = plan.split('\n')
  const environmentHeaders = []
  const sandboxHeaders = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === 'ENVIRONMENT') environmentHeaders.push(i)
    if (lines[i] === 'SANDBOX') sandboxHeaders.push(i)
  }
  if (
    environmentHeaders.length !== 1 ||
    sandboxHeaders.length !== 1 ||
    !(environmentHeaders[0] === 0 || (environmentHeaders[0] === 1 && lines[0] === '')) ||
    sandboxHeaders[0] <= environmentHeaders[0] + 1
  ) {
    throw Error('unsupported_plan')
  }

  const environmentLine = environmentHeaders[0] + 1
  const sandboxLine = sandboxHeaders[0] + 1
  const environmentMatch = /^  Name: {2,3}([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})$/.exec(lines[environmentLine])
  const sandboxMatch = /^  \+ ([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})$/.exec(lines[sandboxLine])
  if (
    environmentMatch === null ||
    sandboxMatch === null ||
    environmentMatch[1] !== sandboxMatch[1] ||
    (expectedName !== undefined && environmentMatch[1] !== expectedName)
  ) {
    throw Error('unsupported_plan')
  }

  return { lines, environmentLine, sandboxLine, name: environmentMatch[1] }
}

function normalizedPlan(plan, expectedName) {
  const parsed = identityLines(plan, expectedName)
  parsed.lines[parsed.environmentLine] = parsed.lines[parsed.environmentLine].replace(
    expectedName,
    NORMALIZED_NAME
  )
  parsed.lines[parsed.sandboxLine] = `  + ${NORMALIZED_NAME}`
  return parsed.lines.join('\n')
}

function approvalDigest(profileHash, plan) {
  return hash(JSON.stringify(['sbx-approval-v1', profileHash, plan]))
}

export async function fingerprint(run, sbx, dir, paths, readOnly = false) {
  if (sbx === null || typeof sbx !== 'object' || typeof sbx.plan !== 'function') {
    throw Error('plan_unavailable')
  }
  const current = await profile(dir, paths, readOnly)
  if (
    current === null ||
    typeof current !== 'object' ||
    !Array.isArray(current.files) ||
    typeof current.profileHash !== 'string' ||
    !HASH.test(current.profileHash)
  ) {
    throw Error('profile_unavailable')
  }

  const referenceName = `plan-preview-${current.profileHash.slice(0, 8)}`
  const plan = await sbx.plan(run, referenceName, current.files)
  const canonicalPlan = normalizedPlan(plan, referenceName)
  const fresh = await profile(dir, paths, readOnly)
  if (fresh.profileHash !== current.profileHash) throw Error('configuration_changed')

  return {
    profileHash: current.profileHash,
    plan,
    approvalHash: approvalDigest(current.profileHash, canonicalPlan),
    files: current.files
  }
}

export function matches(plan, sandboxName, profileHash, approvalHash) {
  if (
    typeof sandboxName !== 'string' ||
    !NAME.test(sandboxName) ||
    typeof profileHash !== 'string' ||
    !HASH.test(profileHash) ||
    typeof approvalHash !== 'string' ||
    !HASH.test(approvalHash)
  ) {
    return false
  }
  try {
    return approvalDigest(profileHash, normalizedPlan(plan, sandboxName)) === approvalHash
  } catch {
    return false
  }
}

export function permits(approvals, paths, digest, grant) {
  return approvals.some(
    (a) =>
      JSON.stringify(a.files) === JSON.stringify(paths) &&
      (!digest || a.profileHash === digest) &&
      (!grant || grant === a.approvalHash)
  )
}
