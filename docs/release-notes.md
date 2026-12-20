# Compatibility

| Component | Requirement |
| --- | --- |
| Orca Desktop | macOS with Orca 1.4.315 or later. |
| Docker Sandboxes | Local `sbx` with environment files and detached execution. Tested with v0.57.0. |
| Orca Server kit | Bundled kit targets Linux amd64 and arm64 and pins Orca Server `1.4.315`. |
| Workspace | An HTTPS origin and full commit ID supplied by Orca or a bot. The sandbox must be able to fetch that commit. |
| Mission | Stable instance ID. No Git repository required. |

The worker searches standard macOS and system executable directories for `sbx`, `git`, and `orca`. If it cannot find SBX, check that the executable is installed under `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, `/usr/sbin`, or `/sbin`, and is not writable by group or other users.

Keep the saved SBX files and private `~/.sbx-orca` data available across updates. Changed file contents or kit contents change the profile and can block reuse of an existing instance until its original inputs are restored.
