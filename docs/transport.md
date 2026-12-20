# Connection diagnostics

Open **Sandbox Workspaces** and find the instance under **Instances**. Use its saved sandbox name when checking SBX. The following read-only commands require `jq`.

```sh
printf 'Sandbox name: '
IFS= read -r sandbox
sbx --no-input ls --json |
  jq --arg name "$sandbox" '.[] | select(.name == $name) | {name,id,status,detached}'
```

If the name is absent or points to another ID, stop. A name alone does not establish ownership. For a stopped instance, use [explicit resume](retention.md).

## Server unreachable

A ready instance has a running, detached sandbox and a loopback mapping for the server. Inspect a running sandbox without opening a new session.

```sh
sbx --no-input port ls "$sandbox" --json
```

Check that the server’s guest port `39817` maps to `127.0.0.1`. After a verified restart, Mission needs the previous host port. If another process occupies it, resolve that conflict before reconnecting. Avoid `sbx exec` as a status probe because it can restart a stopped sandbox.

## Mission folder missing

In the panel, inspect the Mission by ID. Compare its saved environment and workspace selector with Orca’s registration. The following command limits the output to the selected environment.

```sh
printf 'Environment ID: '
IFS= read -r environment
orca environment list --json |
  jq --arg id "$environment" '.result.environments[] | select(.id == $id) | {id,name,runtimeId}'
```

A missing environment or conflicting identity blocks reconnection. Keep the saved record. Recreating an environment with the same name does not restore its identity.

## Recipe cannot reach the worker

Check that the plugin is enabled and its sidebar opens. The Recipe uses a private Unix socket under `~/.sbx-orca`. Run Orca and the Recipe as the same user. A second Orca profile using the same home directory can conflict with the active worker.
