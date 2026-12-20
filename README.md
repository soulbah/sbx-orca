# Sandbox Workspaces

![Sandbox Workspaces for Docker Sandboxes](assets/cover.png)

Open an Orca workspace inside Docker Sandboxes. Review the native SBX plan in Orca, approve it and let the plugin start Remote Orca Server and connect over loopback.

| Choose | When you want |
| --- | --- |
| **Workspace** | A checkout of the exact Git commit from an existing Orca project. Uncommitted edits stay local. |
| **Mission** | An independent folder without a repository. Reuse the Mission ID to return to the same folder. |

## Install

On macOS, sign in to Docker Sandboxes and open **Settings → Plugins** in Orca Desktop 1.4.315 or later. Search the community catalog for **Sandbox Workspaces** by **soulbah**. Review the worker permissions and install the plugin. Orca runs the source directly.

Check the [catalog listing](https://orca.dev/plugins/soulbah/sbx-orca) for the plugin ID `soulbah.sbx-orca`.

## Why Orca shows “Full access”

The worker runs on your Mac with your account’s permissions. It calls Docker Sandboxes to manage the sandbox, Git to identify your project revision and Orca to connect the remote workspace. The sandbox isolates the workload. It does not restrict the host worker.

- **Before creation**, review the plan in the sidebar. Approval applies once. Cancel to leave the sandbox uncreated.
- **By default**, the shell starts without a host project mount. Check any mounts your own SBX files add.
- **On connection**, the server uses a loopback port. The plugin keeps instance records under `~/.sbx-orca` and leaves pairing codes out of those records.

[Inspect the worker source](src/worker.mjs) · [Review host commands](src/host.mjs) · [Security policy](SECURITY.md)

## First connection

1. Open **Sandbox Workspaces** in the sidebar. Leave the file list empty to use a shell with the bundled Orca Server kit.
2. Enter `shell-01` under **Mission** and select **Create / reuse**.
3. Review the plan under **Pending approvals and activity**. Approve only the files, mounts and permissions you expect.
4. When the instance shows `ready`, use the environment and workspace listed under **Instances**.

For Git, select the **Docker Sandbox** VM Recipe in an existing project. Review its plan in the same panel. [Workspace and Mission guide](docs/recipe.md)

The plugin preserves stopped instances until you explicitly resume them. Suspension and deletion remain under native SBX control. [Recovery and cleanup](docs/retention.md)

## Guides

- [Use your SBX files](docs/sbx.md) and [inspect the server kit](docs/kits.md)
- [Diagnose a connection](docs/transport.md)
- [Compatibility](docs/release-notes.md) and [verification](docs/e2e.md)
- [Contribute](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md) · [MIT license](LICENSE)
