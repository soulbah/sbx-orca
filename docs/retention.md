# Recovery and cleanup

## Resume after an external stop

Confirm the sandbox name and exact ID in SBX before recovery. In **Docker Sandbox Workspaces**, inspect a Mission, then choose **Resume** if stopped. Use Orca Recipe controls for a Git workspace created from a project. For a bot-created workspace, use **Resume workspace** or send a `resume` request. A status check or ordinary reuse does not restart a stopped sandbox.

Resume verifies the same sandbox ID, server installation, remote folder, and saved configuration. Workspace also verifies its original Git origin and commit. Mission keeps its existing Orca environment and workspace selector. If the saved loopback port is occupied, identify and resolve the conflict before retrying.

## Suspend and delete

Suspension requires the recorded sandbox identity, no SBX sessions, and no active Orca terminals or agents observed for the instance. Recipe suspension follows the same checks. These checks cannot prevent an external Orca dispatch or SBX restart from racing with the operation. Stop new work and verify the resulting state.

Deletion is available in the panel only for a suspended instance. Enter the exact sandbox ID and confirm that work has been saved and validated. The worker checks that the same sandbox is stopped and has no SBX sessions before removing it. Removal can permanently erase sandbox data. Back up needed files outside the sandbox first, and verify the exact ID before confirming.

## Interrupted operations

If creation, resume, suspension, or deletion ends in `degraded` or another error, inspect the exact resource and keep its local record. A failed operation may leave a running sandbox. The worker will not replace or adopt a resource automatically. See [connection diagnostics](transport.md).

If you remove a sandbox directly through SBX, its local instance identity is not safely transferable to a different sandbox. Keep that record and use a new instance ID for new work.

## Missing workspace registration

On `workspace_incomplete`, pause new dispatches and check the paired environment, remote project and worktree selector. Retry status after restoring connectivity. If the registration is missing, keep the sandbox and back up your files. Adding the same path again can assign a different project ID. The plugin refuses to replace the saved binding.

Restore the original Orca registration from a trusted backup if available. Otherwise, create a separate instance and verify the recovered work before retiring the original.
