# Contributor instructions

## Project contract

- Keep the plugin generic: provision operator-supplied native SBX files, attach the remote Orca Server, and manage each instance lifecycle. Do not add business profiles, a required agent harness, or external workflows.
- Keep code, identifiers, and technical comments in English. Use synthetic fixtures. Never write real secrets or private machine or organization details into the repository.
- Treat discovery, installation and updates through Orca’s community catalog as release requirements. Verify both modes from Orca without a separate plugin CLI or manual package setup. A folder install covers packaging only.

## Workflow

- Read `README.md` and relevant component documentation before changing code or product behavior.
- Work in small end-to-end slices. Identify checks, make the change, run relevant tests, inspect the resulting diff, and resolve findings before handoff.
- Format commit subjects as `type(scope): description`, for example `fix(transport): preserve the saved port`.
- Preserve existing work. Do not commit, push, publish, deploy, install plugins, or access real infrastructure unless explicitly authorized.
- Prefer standard-library solutions. Pin and review dependencies when adding them.
- Run `make check` and `make verify` before handoff. Report any check that cannot run and why.

## Safety and integrations

- Fail closed on missing or ambiguous identity, approval, or state. Bound untrusted input and redact secrets and raw command errors. Claim readiness only when evidence supports it.
- When interacting with Cloudflare, use the `cf` CLI unless the project has a Wrangler configuration file.

## Model

- Use GPT-6 Luna at maximum effort. Use GPT-6.1 Terra for complex work when appropriate.
- Verify the effective model and effort before work; report any mismatch.
