# Recovery and cleanup

## Resume after an external stop

Confirm the sandbox name and ID in SBX before recovery. In **Sandbox Workspaces**, enter the Mission ID and choose **Resume**. For a Git workspace, use Orca’s Recipe resume action. A status check or ordinary reuse never restarts a stopped sandbox.

The worker checks the same sandbox, server installation and remote folder. A Mission also keeps its environment and workspace selector. If its previous loopback port is in use, identify the listener before retrying. Workspace checks the original commit again.

## Suspension and removal

A Recipe suspension or removal request leaves the sandbox and its data in place. The plugin cannot prevent a concurrent Orca dispatch or SBX restart during cleanup. Closing Orca or uninstalling the plugin also leaves the sandbox in SBX.

Before removing an instance with native SBX controls, save any work outside the sandbox, close sessions and prevent new work from starting. Verify the exact sandbox ID and check retained volumes. Removing a sandbox can permanently erase its filesystem and scoped secrets.

Native removal leaves a local identity record. The plugin refuses to reuse that ID for a different sandbox. Use a new ID for new work.

## Interrupted operation

If creation or restart ends in `degraded`, inspect the exact resource before taking further action. A failed operation can leave a running sandbox. The worker does not replace it automatically. See [connection diagnostics](transport.md).
