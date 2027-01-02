# Docker Sandbox Workspaces

![Docker Sandbox Workspaces](assets/cover.png)

Run agents in Docker Sandboxes. Start from a Git commit or an empty folder. Orca connects to the remote workspace automatically. Review each creation in the sidebar or [authorize specific configurations for bots](docs/automation.md).

| Choose | When you want |
| --- | --- |
| **Workspace** | A remote checkout of the Git commit selected in Orca. Uncommitted local changes stay on the host. |
| **Mission** | An independent folder without Git. Reuse its Mission ID to return to the same instance. |

## Install

On macOS, sign in to Docker Sandboxes and open **Settings → Plugins** in Orca Desktop 1.4.315 or later. Find [Docker Sandbox Workspaces by soulbah](https://orca.dev/plugins/soulbah/sbx-orca) in the community catalog, review the permissions and install it.

## Why Orca shows “Full access”

The trusted worker runs on your Mac with your account's permissions and invokes local `sbx`, `git`, and `orca` commands. Sandbox isolation applies to the remote workload. Review the complete SBX plan and every supplied file before approving creation.

- The empty configuration uses a shell with no host project mount. Supplied SBX files can add mounts and other permissions. Inspect them and the final plan.
- New instances require manual plan review by default. Persistent automation requires explicit authorization of a previewed saved configuration. See [automation](docs/automation.md).
- Instance records live under `~/.sbx-orca`. Pairing codes are returned only for the manual Workspace flow and are not saved in instance records.
- External Orca work or SBX restarts can race with suspension and removal checks. Back up work outside the sandbox before deletion.

[Inspect the worker source](src/worker.mjs) · [Review host commands](src/host.mjs) · [Security policy](SECURITY.md)

## First connection

1. Open **Docker Sandbox Workspaces** in the sidebar and save an ordered list of absolute SBX file paths, or leave it empty for the shell default.
2. For a Mission, enter a stable ID and choose **Create / reuse**. Review and approve the displayed plan.
3. For a Git Workspace, choose **Docker Sandbox** from the project's VM Recipe menu, then review and approve its plan in the sidebar.
4. Open the instance when it reaches `ready`. Inspect and resume stopped instances with the explicit controls described in [recovery and cleanup](docs/retention.md).

## Guides

- [Docker Cloud preview](docs/cloud-beta.md) covers plan checks and the offline prototype. Cloud creation is disabled.
- [Workspace and Mission](docs/recipe.md), [native SBX files](docs/sbx.md), and [server kit](docs/kits.md)
- [Automation](docs/automation.md) and [connection diagnostics](docs/transport.md)
- [Compatibility](docs/release-notes.md) and [release verification](docs/e2e.md)
- [Contribute](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md) · [MIT license](LICENSE)

If you find this plugin useful, consider giving it a ⭐ on [GitHub](https://github.com/soulbah/sbx-orca).
