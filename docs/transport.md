# Connection diagnostics

Open **Docker Sandbox Workspaces** and find the instance under **Instances**. Use its saved sandbox name when checking SBX. These commands are read-only and require `jq`.

```sh
printf 'Sandbox name: '
IFS= read -r sandbox
sbx --no-input ls --json |
  jq --arg name "$sandbox" '.[] | select(.name == $name) | {name,id,status,detached}'
```

Stop if the name is absent or points to a different ID. A matching name alone does not establish identity. Use [explicit resume](retention.md) for a stopped instance.

## Server unreachable

The worker expects a running, detached sandbox and a loopback host mapping for guest port `39817`.

```sh
sbx --no-input port ls "$sandbox" --json
```

Check that the mapping binds to `127.0.0.1`. After restart, the worker restores the saved host port. If another process occupies it, resolve that conflict before reconnecting. Avoid `sbx exec` as a status probe because it can restart a stopped sandbox.

## Mission folder missing

In the panel, inspect the Mission by ID. Compare its saved environment and workspace selector with Orca's registration. This command limits output to the selected environment:

```sh
printf 'Environment ID: '
IFS= read -r environment
orca environment list --json |
  jq --arg id "$environment" '.result.environments[] | select(.id == $id) | {id,name,runtimeId}'
```

A missing environment or conflicting identity blocks reconnection. Keep the saved record. Recreating an environment with the same name does not restore its identity.

## Recipe cannot reach the worker

Check that the plugin is enabled and its sidebar opens. The Recipe uses a private Unix socket under `~/.sbx-orca`. Run Orca and the Recipe as the same user. Separate Orca profiles sharing this home directory can conflict with the active worker.

Do not share pairing codes, environment secrets, private repository URLs, or unredacted command output when reporting a failure.

## Cloud Mission and Git Workspace prototype (offline tests only)

The cloud kit binds Orca Server to guest loopback. A worker-owned listener binds a random host loopback port on first pairing and reuses the saved port on reconnect. Each client that sends data needs a verified running sandbox ID and a private OpenSSH channel through the preconfigured `sbx_cloud` alias. The prototype does not install SSH configuration, accept unknown host keys or publish a cloud endpoint. It requires the alias to support SSH direct TCP forwarding to guest `127.0.0.1:39817`.

Run `node --test tests/native/cloud-transport.test.mjs` to exercise local sockets, simulated channels and Orca responses. This does not verify Docker's SSH forwarding support, host authentication, session accounting or cloud kit delivery. The worker accepts a simulated backend in tests. No live backend is enabled.
