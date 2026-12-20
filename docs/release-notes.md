# Compatibility

| Component | Requirement |
| --- | --- |
| Orca Desktop | macOS, version 1.4.315 or later. The worker needs permission to run host commands and save plugin settings. |
| Docker Sandboxes | Local SBX 0.57.0 with a signed-in account and a configured network policy. |
| Server kit | Linux amd64 or arm64, writable sandbox home and outbound access to the release assets. |
| Workspace | Git on the host and in the sandbox. The requested commit must be reachable over HTTPS. |
| Mission | A stable instance ID. No Git repository required. |

The plugin uses the macOS Unix socket client and standard executable locations. If Orca cannot find SBX, check that the Docker Sandboxes installer has placed `sbx` in `/opt/homebrew/bin` or `/usr/local/bin`.

Orca updates the source from the catalog. Keep the saved SBX files and the private `~/.sbx-orca` directory across updates. A modified kit or changed file hash blocks reuse until the inputs match again.
