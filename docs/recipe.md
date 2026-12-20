# Workspace and Mission

Both modes use the files saved in **Sandbox Workspaces**. Each new instance needs its own plan review. Keep the panel open to see pending requests.

## Workspace from Git

Open the project in Orca, create a workspace and choose **Docker Sandbox** as its VM Recipe. Check the proposed sandbox name and workload in the sidebar, then approve creation. The Recipe returns a temporary pairing code and the remote project root to Orca.

The sandbox needs Git, network access to the origin and access to the requested commit. The origin must use HTTPS without embedded credentials, query parameters or fragments. Check your local revision from the project root.

```sh
git rev-parse --verify HEAD
git status --short
```

The first command prints the commit to compare with the remote worktree. Changes shown by the second stay on the host. Push any commit that the sandbox needs to fetch.

If Orca omits the origin or commit, the worker reads the checkout at `ORCA_REPO_PATH`. It rejects conflicting hints. A different commit requires a new instance.

## Mission without Git

Choose a unique ID such as `review-042`. Select **Create / reuse** and review the plan. The worker starts the sandbox, checks the server identity and registers a folder in the paired environment. It creates no Git repository.

Enter the same ID and select **Create / reuse** to reconnect. Use **Resume** after an external stop. A Workspace ID cannot be reused for a Mission.

## Plan review

Approval applies once to the displayed plan. A changed SBX file, changed plan or occupied name stops creation. If a request expires, review a fresh request. Cancellation before approval creates no sandbox.

Orca keeps the worker running while the plugin is enabled. Workspace requires the local worker to be reachable. Disabling the plugin does not stop running sandboxes.
