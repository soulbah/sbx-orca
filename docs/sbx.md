# Native SBX configuration

In **Docker Sandbox Workspaces**, enter one absolute environment file path per line and save the order before creating an instance. SBX applies files in that order. The worker appends the bundled Orca Server kit as the final input.

## Use an existing workload

For a project with `sbxenv.yaml` at its root, run these commands from that directory:

```sh
printf '%s/sbxenv.yaml\n' "$(pwd -P)"
sbx --no-input env plan --name sbxo-preview --skip-host-commands "$PWD/sbxenv.yaml"
```

Choose an unused preview name. Add the absolute path in the panel. Review the final plan, including the [Orca Server kit](kits.md), before approving it.

With no files selected, the plugin supplies a shell that remains available for detached work and has no host project mount. Supplied files can add mounts and permissions. Inspect each file and the final plan.

## File and plan checks

Use up to 31 distinct regular files, each no larger than 1 MiB. Paths must be absolute, canonical, and free of symbolic links. Group- or world-writable files are rejected. Keep credentials in the native SBX secret store.

The worker compares plans generated with and without host commands. A difference blocks creation, and the create operation skips host commands. Before creating, it rechecks the approved plan, file hashes, and that the sandbox name is unused. It does not use approval to adopt an existing sandbox.

The saved file order and file contents are part of instance identity. Preserve the inputs used by an existing instance. Changed inputs block reuse until the original configuration is restored.

## Check a Docker Cloud plan

On macOS, choose **Docker Cloud → Check Docker Cloud plan** to ask Docker Cloud to plan the paths currently in the separate Cloud editor, including unsaved edits. Leave the editor empty to check the default shell. The worker appends the Orca Server kit and runs `sbx --cloud --no-input env plan` with host commands skipped. This contacts Docker Cloud only when requested. Check that the selected files are suitable for cloud use before continuing.

The check does not save the draft, grant approval, create a sandbox or test connectivity to Orca Server. Mission and Workspace creation still use local Docker Sandboxes. If Docker reports an access problem, check your Docker Agentic Platform subscription and use `sbx login` with your Docker account.
