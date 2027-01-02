# Docker Cloud preview

**Status: offline prototype.** Local is the default. The current build can check an SBX plan against Docker Cloud on request. Provisioning, inventory checks and connections are available only in the simulated test environment. Signing in or buying a subscription does not unlock these actions in this build.

## Try the panel

In an Orca build containing this change, open **Docker Sandbox Workspaces → Docker Cloud**. Switching tabs does not contact Docker. Choose **Mission** for an empty folder or **Git workspace** for a checkout. The VM Recipe menu and bot API remain local.

Cloud file paths have a separate draft. Keep it empty for the default shell, or enter absolute SBX paths in merge order. The plugin appends a copy of the Orca Server kit that listens on guest loopback. Review the files for mounts, local port bindings and credentials before sending a plan request.

**Check Docker Cloud plan** contacts Docker using your SBX login. Only click it if you want to contact Docker. It does not create, resume or authorize a sandbox. The result covers the SBX files only. A successful response does not test the SSH channel, Git access, size, timeout or kit build.

## Maintainer checklist before a live beta

1. Use a disposable account authorized for cloud testing. Confirm the SBX release, signed-in account identifier, effective billing scope and supported timeout actions. Check access with the plan first. Verify the final approval line against SBX v0.57.0. The preview rejects incomplete or unfamiliar plan output.
2. Implement and verify the live inventory adapter against actual SBX output. It must distinguish a complete, account-bound listing from partial results. Confirm the exact ID returned by creation, canonical names, session counts, detached status, transitions and expiry. Never infer ownership from a name.
3. Confirm that Docker accepts the bundled kit and supports private TCP forwarding through its SSH alias with strict host key checks. Confirm the listening address inside the guest, no public endpoint and no new SSH configuration written by the plugin. Verify how Docker counts the tunnel when suspending.
4. Verify size and stop-on-timeout settings on a disposable instance, including remaining lifetime and charges after resume. Check scoped secret cleanup separately. Keep creation disabled if any required evidence is missing.
5. Check catalog discovery, installation and update in a disposable Orca profile. Repeat the local acceptance checks in [release verification](e2e.md). Only distribute an enabled build after the preceding checks pass.

## Tester walkthrough for an enabled build

Use a disposable project and account. Agree on a spending limit first. Stop the test if billing, identity or permissions differ from what you expected.

1. In Orca Desktop on macOS, install or update Docker Sandbox Workspaces from **Settings → Plugins**. Confirm the version and start on **Local**. Choose **Docker Cloud** explicitly.
2. Choose **Mission** and enter a fresh ID. Start with **small**, **30m** and no files. Review the plan, cancel it and confirm in Docker that no instance appeared.
3. Repeat and approve only if the plan and potential charges are acceptable. Confirm the instance ID in Docker. In Orca, open the folder and create a disposable file.
4. Restart Orca. Choose **Reconnect cloud instance**. Confirm that the same ID, folder and file return. Stop active work, suspend, cancel a resume, then approve a resume. Check that the ID stays the same.
5. For **Git workspace**, use a disposable HTTPS repository and a full commit ID. Verify the origin and detached HEAD. Move the branch forward and reconnect. The approved commit should remain checked out.
6. Use **Check cloud inventory** after timeout. A stopped sandbox requires explicit resume. For a missing, expired, conflicting or unconfirmed resource, check Docker directly and keep the record. The panel only checks recorded IDs and names. It cannot discover every unrelated sandbox.
7. Save anything needed, suspend, confirm the full sandbox ID and delete. Verify removal, remaining storage, secrets and billing in Docker. Closing Orca only closes the tunnel.

Report the macOS, Orca, SBX and plugin versions, the step that failed, expected and observed behavior, and whether a chargeable resource remains. Omit pairing codes, account identifiers, repository URLs, file paths, tokens and raw command output.
