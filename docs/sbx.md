# Native SBX configuration

The **Sandbox Workspaces** panel accepts one absolute environment file path per line. SBX applies files in the order shown. Use **Save SBX file order** before starting a new instance.

## Use an existing workload

For a project with `sbxenv.yaml` at its root, run these commands from that directory.

```sh
printf '%s/sbxenv.yaml\n' "$(pwd -P)"
sbx --no-input env plan --name sbxo-preview --skip-host-commands "$PWD/sbxenv.yaml"
```

Choose an unused preview name. Paste the absolute path into the panel. The plugin appends the [Orca Server mixin](kits.md) to your files, so the final plan also lists that kit. Check the final plan before approval.

With an empty list, the plugin supplies a shell that remains running between connections. The default has no host project mount. Your own workload must keep the sandbox available for detached execution.

## File and plan checks

Use up to 31 distinct regular files, each at most 1 MiB. Use canonical paths without symbolic links. Files writable by other users are rejected. Keep credentials in the native SBX secret store.

The worker compares the native plan with and without host commands. A difference blocks creation. After you approve the exact plan in Orca, the worker rechecks file hashes, the plan and the target name before calling SBX’s create-only operation. It passes `--force` for that approved creation and skips host commands. It never uses that approval to adopt an existing sandbox.

The saved file order applies to both modes. Keep the original files unchanged for existing instances. If you switch configurations, restore the original inputs before attempting to reuse an earlier instance.
