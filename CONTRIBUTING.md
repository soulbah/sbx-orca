# Contributing

Target `main` with a focused pull request. Use synthetic SBX plans and Git fixtures. Include a regression test for any change to identity, consent, attachment or recovery.

Run `make check` with Node.js 24, Python 3 and Git. On macOS, `make verify` adds Orca plugin validation, panel checks and ShellCheck. Enable the repository hook with `git config core.hooksPath .githooks`.

## Release

Use `vYYYY.MDD.N` in UTC. The month has no leading zero, the day has two digits and the daily revision starts at one. Match the manifest version without the leading `v`. Check the committed tree with `orca plugin release-entry .` before pushing the tag. A published version always points to the same commit.

Run the Release workflow on `main` with that tag. The [Orca directory](https://orca.dev/plugins/add) indexes the tagged source independently of GitHub Releases.
