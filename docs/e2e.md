# Release verification

## Local checks

Run the repository checks from a source checkout on macOS with the Orca CLI available:

```sh
make check
make verify
```

These checks cover native adapters, plugin packaging, and local integration tests. They do not prove that the community catalog lists, installs, or updates a release.

## Catalog acceptance in Orca

Use a disposable Orca profile and disposable SBX resources. For each release, verify from Orca that the community catalog can discover the exact plugin listing, install it, and update it. Run both Workspace and Mission through the catalog-installed plugin. A folder install covers packaging only.

## Mission

Choose a fresh Mission ID and synthetic SBX inputs. Request creation and cancel the manual plan. Confirm no sandbox was created. Request it again, inspect and approve the plan, then confirm the instance reaches `ready`. Reuse the ID and check the recorded sandbox identity. Stop the sandbox externally, verify that inspection leaves it stopped, then resume explicitly.

## Workspace

Use a disposable repository reachable over HTTPS and a full commit ID. Choose **Docker Sandbox** from Orca's VM Recipe menu, review the plan, and approve creation. Compare the remote checkout's origin and commit with the requested values. Reopen the same workspace and confirm that it retains its sandbox identity and commit.

## Automation and cleanup

Before authorization, verify that a bot receives `approval_required`. Authorize two different configurations, then have a local bot [request both targets and start workers](automation.md) without interaction. Check actual worker output, working directory and Git HEAD. Suspend and resume both instances. Compare the sandbox IDs, selectors and contents of a test file before and after restart. Confirm that changing the ordered files or plan requires renewed authorization. Follow [recovery and cleanup](retention.md): stop new work, back up needed files outside the sandbox, verify exact IDs, and check resulting state after suspend, resume, or deletion.

Record observed Orca and SBX versions and outcomes for each step. Do not claim catalog readiness from source checks or a folder install alone.

## Verify running instances after a Desktop restart

On macOS, use two idle, running instances with existing panel authorizations. Pass the Mission ID first and the automated Workspace ID second.

```bash
node tests/live/recovery.mjs audit-17 review-42
```

The probe runs the local Engine against the installed plugin’s records. It reads the active grants from Orca’s local storage and checks the native SBX plan, sandbox identity, project root, Git commit where applicable, and remote registration. It verifies that each record stays unchanged across `ensure` and `resume`. Four matches indicate success.

The probe substitutes read-only identity checks for connection changes and blocks writes. It does not exercise restart of a stopped sandbox or install the local source. The storage layout is specific to Orca 1.4.315.

## Cloud development

Run `node --test tests/native/cloud*.test.mjs tests/native/workspace.test.mjs` for focused offline checks, then `make verify` for the worker and Orca panel. The fixtures simulate provider responses and Orca pairing. The tests use real temporary state, local TCP sockets and a Git repository restricted to file transport. They require no Docker login.

The installed worker has no live account adapter. Follow the [Cloud beta protocol](cloud-beta.md) before enabling provisioning or inviting testers.
