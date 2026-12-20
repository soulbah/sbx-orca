# Workspace and Mission

Both modes use the ordered SBX files saved in **Docker Sandbox Workspaces**. New instances require manual plan review by default. Persistent automation is opt-in through an authorized saved configuration. See [automation](automation.md).

## Workspace from Git

Open a project in Orca and choose **Docker Sandbox** from its VM Recipe menu. Review the complete plan in the sidebar and approve the request. The remote workspace checks out the selected commit. Uncommitted local changes stay on the host.

The remote sandbox must be able to fetch the commit from an HTTPS origin. Origins with embedded credentials, query parameters, or fragments are rejected. The commit must be a full 40- or 64-character lowercase hexadecimal ID. If Orca omits the origin or commit, the worker verifies them against the local checkout at `ORCA_REPO_PATH`. Conflicting hints stop the operation.

## Mission without Git

Choose a unique ID such as `review-042`, select **Create / reuse**, and review the plan. The worker creates a remote folder without initializing Git. Enter the same ID to reuse the recorded instance. Use **Resume** after an external stop.

## Plan review

The default flow requests approval for the plan shown for each new instance. A saved-configuration authorization enables automation only for the matching ordered files and plan. Changed files or a changed plan require a new authorization. Cancelling a manual request before approval creates no sandbox.

The worker keeps local instance records under `~/.sbx-orca`. Workspace Recipe requests require the plugin worker's local socket. Disabling the plugin does not stop existing sandboxes.

## Find a sandbox

Look for `git-<repository>-<suffix>` or `mission-<instance>-<suffix>` in Docker Sandboxes and paired Orca environments. Names use lowercase letters, digits and hyphens. The eight-character suffix distinguishes instances even when their labels match. Existing instances keep their original names. Use the full sandbox ID for deletion.
