# Orca Server mixin

The plugin adds [one technical kit](../kits/orca-server/orca-server.yaml) to the end of the SBX file list. Leave your workload, tools, mounts and resource limits in your native files.

The [Dockerfile](../kits/orca-server/orca-server.dockerfile) installs Orca Server 1.4.315 for Linux on amd64 or arm64. The build downloads the matching release and checks its SHA-256 digest. The sandbox user needs a writable home directory to preserve server identity across restarts.

To check the kit independently from a source checkout, run the following command. SBX can start a builder and download the server.

```sh
sbx --no-input kit validate kits/orca-server
```

A successful build reports `valid (directory)`. If the digest fails, verify the release asset before changing any checksum.
