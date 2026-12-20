# Security

Use [private vulnerability reporting](https://github.com/soulbah/sbx-orca/security/advisories/new) for suspected vulnerabilities. Include the affected versions, impact and a minimal reproduction with synthetic files. Omit pairing codes, environment secrets and private repository URLs.

The Orca worker runs with your account’s permissions. Review the plugin source and the SBX plan before granting access. Limit mounts to paths the workload needs. A sandbox with a writable host mount can change files outside its own filesystem.
