# Security

Report suspected vulnerabilities through [private vulnerability reporting](https://github.com/soulbah/sbx-orca/security/advisories/new). Include affected versions, impact, and a minimal reproduction with synthetic files. Do not include pairing codes, environment secrets, or private repository URLs.

The trusted worker runs with your local account's permissions. Review the SBX plan and supplied files before approval. A sandbox with a writable host mount can change host files. External Orca work and SBX restarts can race with suspension or removal checks. Prevent new work and verify the exact sandbox ID and state before cleanup. Back up needed files outside the sandbox before deletion.
