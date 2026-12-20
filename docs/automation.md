# Run workers in Docker Sandboxes

A local Orca bot can request a workspace and pass the returned target to Orca’s native worker launcher. The plugin handles provisioning and pairing. Orca owns the run, task, agent selection and worker status.

## Authorize a configuration

1. Save the ordered SBX files in **Docker Sandbox Workspaces**. Use canonical absolute paths. An empty list selects the built-in shell.
2. Select **Preview saved configuration**. Check the mounts, network access, commands and kits. Choose **Authorize saved configuration** only if the configuration is suitable for unattended use in both modes.
3. Repeat for each configuration. **Revoke approval** blocks subsequent bot creation, reuse and resume under that approval. Existing sandboxes remain intact.

The permission applies to processes running under your local account. It covers the configuration, not a particular bot, repository or task. Use trusted Git origins and pin external dependencies. A file edit, reordered list or changed creation plan requires review. Interactive creation still asks for approval.

## Request a target

Run these commands on the Mac that runs the plugin. The examples use Bash, curl and jq. Set `SBX_FILE` to an authorized file and use a distinct ID for each independent job.

```bash
instance() {
  curl -q --silent --show-error --fail-with-body --noproxy '*' \
    --unix-socket "$HOME/.sbx-orca/recipe.sock" \
    -H 'Content-Type: application/json' --data-binary @- \
    http://localhost/v1/instances
}

target=$(jq -nc --arg file "${SBX_FILE:?Set SBX_FILE}" \
  '{action:"ensure",mode:"mission",instanceId:"audit-17",files:[$file]}' | instance) || exit 1
```

For a Git workspace, use the HTTPS origin and full commit ID. Local changes stay on the host.

```bash
target=$(jq -nc --arg file "${SBX_FILE:?Set SBX_FILE}" \
  '{action:"ensure",mode:"workspace",instanceId:"review-42",files:[$file],
    git:{url:"https://github.com/octocat/Hello-World.git",
         commit:"7fd1a60b01f91b314f59955a4e4d4e80d8edf11d"}}' | instance) || exit 1
```

Omit `files` to select the saved default on creation. Subsequent requests use the instance’s own list. Repeating `ensure` returns the same running target. If the sandbox is stopped, use `resume`.

## Start a worker

From a bot with an active Orca run, set `AGENT`, `MODEL` and `EFFORT` to values supported by the remote agent. Configure the agent through its native SBX authentication flow before provisioning. The plugin never copies host login files to the guest.

```bash
server=$(jq -er 'select(.phase=="ready") | .environmentId' <<<"$target") || exit 1
selector=$(jq -er '.workspaceSelector' <<<"$target") || exit 1
orca orchestration worker-start --on "$server" --worktree "$selector" \
  --agent "${AGENT:?}" --model "${MODEL:?}" --effort "${EFFORT:?}" \
  --task-title 'Verify remote placement' --spec 'Report the working directory and finish.' --json
```

Check the dispatch result in Orca. A ready target confirms the connection. Worker admission and task completion are separate events. Retrying a worker launch can create another task.

## Retain or remove the sandbox

Send `status`, `suspend` or `resume` with the original mode and ID. Stop scheduling work and close remote terminals before suspension.

```bash
jq -nc '{action:"status",mode:"mission",instanceId:"audit-17"}' | instance
```

After suspension, [verify and save the work](retention.md). Deletion requires a separate `delete` request with `workValidated: true` and `confirmSandboxId` matching the exact SBX ID. Do not schedule deletion as a completion hook.
