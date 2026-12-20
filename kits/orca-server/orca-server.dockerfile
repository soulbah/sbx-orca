FROM debian:bookworm-slim AS build
ARG TARGETARCH
COPY orca-server-start /src/orca-server-start
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
# Digests are pinned from the official v1.4.315 release checksum asset.
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x64; digest=6e6e4cb367986dd319c2d15b2cd1f9254b6a5f83b6ff2742e40da4a2397cb91a ;; \
      arm64) arch=arm64; digest=ab2ded7d2421406cc707dca639fd3c71e9d41310139e19540fd345debe544e70 ;; \
      *) echo 'Unsupported architecture' >&2; exit 1 ;; \
    esac; \
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
      "https://github.com/stablyai/orca/releases/download/v1.4.315/orca-server-linux-${arch}.tar.gz" -o /tmp/orca.tar.gz; \
    echo "$digest  /tmp/orca.tar.gz" | sha256sum -c -; \
    mkdir -p /out/opt/orca-server; \
    tar -xzf /tmp/orca.tar.gz -C /out/opt/orca-server --strip-components=1; \
    test -x /out/opt/orca-server/bin/orca-ide; \
    install -m 0755 /src/orca-server-start /out/opt/orca-server/bin/orca-server-start
FROM scratch
COPY --from=build /out/ /
