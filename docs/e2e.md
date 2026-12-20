# Verify an installation

## Before a release

Use a separate Orca profile and a Docker Sandboxes account configured for disposable tests. Check `sbx ls` before and after each run. Keep pairing codes and raw CLI output out of reports.

Run these checks from a source checkout on macOS.

```sh
make verify
orca plugin inspect .
```

The manifest declares a trusted worker, private plugin storage, one panel, a status bar item and one VM Recipe. The offline checks exercise the panel and local socket without provisioning a sandbox.

## Workspace

Use a repository that the sandbox can fetch without private credentials. For a reproducible check, use the public example below.

```sh
git ls-remote https://github.com/octocat/Hello-World.git HEAD
```

Open the matching checkout in Orca. Choose the Docker Sandbox Recipe, inspect the plan and approve creation. Compare `git rev-parse HEAD` in the remote workspace with the requested commit. Reopen the same workspace and confirm that the sandbox ID is unchanged.

## Mission

Choose a fresh Mission ID. Cancel the first plan and confirm no sandbox appears. Request the same ID again and approve creation. Confirm the remote folder has no Git repository. Select **Create / reuse** again and compare the sandbox ID, environment and workspace selector.

## Restart and cleanup

Close all sessions on the disposable instances and verify the exact IDs before stopping them in SBX. Check that inspection leaves them stopped. Resume each from Orca. Verify the same Git commit or Mission folder and confirm the Mission endpoint still uses the original loopback port.

Follow [cleanup safeguards](retention.md) for each disposable instance. Record the Orca and SBX versions and the outcome of each step. A successful adapter test alone does not establish that the Desktop workspace picker or public catalog works.

## Verified combination

With SBX 0.57.0 and Orca 1.4.315 on Apple silicon, the native adapters create and reconnect both kinds of instance. After an external stop, Workspace returns a fresh pairing code and preserves the exact remote Git commit. The client must consume the new code. Mission restores the existing environment, folder and loopback endpoint. Cleanup uses the native SBX controls.
