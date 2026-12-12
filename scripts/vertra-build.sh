#!/bin/sh
# Vertra's native Bun build: the whatsmeow gateway first, then web assets, the computer runner and installer,
# then the server binary. The Go toolchain is pinned and verified when the runtime image doesn't carry one.
set -eu

out=${1:-/app/talos-server}
root=$(pwd)
gateway_out=${2:-/app/whatsmeow-gateway}
case "$gateway_out" in
  /*) ;;
  *) gateway_out=$root/$gateway_out ;;
esac
banner='#!/usr/bin/env node'

prebuilt_download() {
  url=$1
  target=$2
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$target" "$url"
  else
    bun -e 'const [url, out] = process.argv.slice(1); const res = await fetch(url); if (!res.ok) throw new Error("download failed: " + res.status); await Bun.write(out, new Uint8Array(await res.arrayBuffer()))' "$url" "$target"
  fi
}

# Vertra Starter instances do not have enough memory for the Vite/Bun/Go compile chain. The deployment workflow
# publishes those artifacts as a release tarball; with its URL set, this build step only verifies and installs it.
if [ -n "${TALOS_PREBUILT_URL:-}" ]; then
  prebuilt_tmp=$(mktemp -d)
  trap 'rm -rf "$prebuilt_tmp"' 0 1 2 15
  archive=$prebuilt_tmp/prebuilt.tar.gz
  checksum=$prebuilt_tmp/prebuilt.tar.gz.sha256
  echo "downloading verified Vertra prebuilt binaries" >&2
  prebuilt_download "$TALOS_PREBUILT_URL" "$archive"
  prebuilt_download "$TALOS_PREBUILT_URL.sha256" "$checksum"

  read -r expected _ < "$checksum" || expected=
  if ! printf '%s\n' "$expected" | grep -Eq '^[0-9a-fA-F]{64}$'; then
    echo "the Vertra prebuilt checksum file does not start with a SHA-256 hex digest" >&2
    exit 1
  fi
  actual=$(sha256sum "$archive" | awk '{print $1}')
  if [ "$actual" != "$expected" ]; then
    echo "the Vertra prebuilt tarball does not match its SHA-256 checksum" >&2
    exit 1
  fi
  if tar -tzf "$archive" | grep -E '(^/|(^|/)\.\.(/|$))' >/dev/null; then
    echo "the Vertra prebuilt tarball contains an unsafe path" >&2
    exit 1
  fi
  if [ -n "$(tar -tvzf "$archive" | awk '$1 !~ /^[d-]/ { print; exit }')" ]; then
    echo "the Vertra prebuilt tarball contains a link or special file" >&2
    exit 1
  fi

  mkdir "$prebuilt_tmp/root"
  tar -xzf "$archive" -C "$prebuilt_tmp/root"
  for required in talos-server whatsmeow-gateway apps/web/dist/index.html apps/web/dist/runner/agentes-runner.mjs; do
    if [ ! -e "$prebuilt_tmp/root/$required" ]; then
      echo "the Vertra prebuilt tarball is missing $required" >&2
      exit 1
    fi
  done

  mkdir -p "$(dirname "$out")" "$(dirname "$gateway_out")" "$root/apps/web"
  install -m 755 "$prebuilt_tmp/root/talos-server" "$out"
  install -m 755 "$prebuilt_tmp/root/whatsmeow-gateway" "$gateway_out"
  rm -rf "$root/apps/web/dist"
  cp -a "$prebuilt_tmp/root/apps/web/dist" "$root/apps/web/dist"
  echo "installed verified Vertra prebuilt binaries" >&2
  exit 0
fi

go_bin=$(command -v go || true)
if [ -n "$go_bin" ]; then
  host_go_release=$("$go_bin" version 2>/dev/null | sed -n 's/^go version go\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')
  if [ -z "$host_go_release" ]; then
    go_bin=
  else
    host_go_major=${host_go_release%% *}
    host_go_minor=${host_go_release#* }
    # The whatsmeow module requires Go 1.26. An older preinstalled runner toolchain is ignored in favor of the
    # pinned download below instead of failing late at the module load or link step.
    if [ "$host_go_major" -lt 1 ] || { [ "$host_go_major" -eq 1 ] && [ "$host_go_minor" -lt 26 ]; }; then
      go_bin=
    fi
  fi
fi
if [ -z "$go_bin" ]; then
  go_version=1.27.5
  case "$(uname -m)" in
    x86_64|amd64)
      go_arch=amd64
      go_sha=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
      ;;
    aarch64|arm64)
      go_arch=arm64
      go_sha=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
      ;;
    *)
      echo "unsupported architecture for the embedded Go toolchain: $(uname -m)" >&2
      exit 1
      ;;
  esac
  go_root=/tmp/talos-go-$go_version-$go_arch
  go_bin=$go_root/go/bin/go
  if [ ! -x "$go_bin" ]; then
    archive=/tmp/go$go_version.linux-$go_arch.tar.gz
    url=https://go.dev/dl/go$go_version.linux-$go_arch.tar.gz
    rm -rf "$go_root" "$archive"
    mkdir -p "$go_root"
    echo "downloading Go $go_version for the whatsmeow gateway build" >&2
    bun -e 'const [url, out] = process.argv.slice(1); const res = await fetch(url); if (!res.ok) throw new Error("download failed"); await Bun.write(out, new Uint8Array(await res.arrayBuffer()))' "$url" "$archive"
    printf '%s  %s\n' "$go_sha" "$archive" | sha256sum -c -
    tar -C "$go_root" -xzf "$archive"
    rm -f "$archive"
  fi
fi

(
  cd gateway/whatsmeow
  CGO_ENABLED=0 GOTOOLCHAIN=local GOCACHE="${TMPDIR:-/tmp}/talos-go-cache" GOPATH="${TMPDIR:-/tmp}/talos-go-path" \
    "$go_bin" build -trimpath -ldflags='-s -w' -o "$gateway_out" .
)

(
  cd apps/web
  bunx vite build --mode vertra
  TALOS_VERTRA_BUILD=1 bun scripts/check-dist.ts dist
)
bun build apps/server/runner/main.ts --target=node --banner "$banner" --outfile apps/web/dist/runner/agentes-runner.mjs
cp apps/web/dist/runner/agentes-runner.mjs apps/web/dist/runner/talos-runner.mjs
bun build packages/setup/src/index.ts --target=node --banner "$banner" --outfile apps/web/dist/install/setup.js
bun build apps/server/src/main.ts apps/server/src/freeze-watch-worker.ts --compile --compile-jit-policy=100 --minify --outfile "$out"
