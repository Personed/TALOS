#!/bin/sh
set -eu
umask 077
export HOME=/app/home
runner=/srv/talos-runner.mjs
state=/app/runner
mkdir -p "$HOME" "$state" /app/workspace
if [ ! -f "$state/config.json" ]; then
  : "${PUBLIC_URL:?Set the TALOS server HTTPS origin}"
  : "${DOCKER_ENROLL_CODE:?Give this computer its own one-use enrollment code}"
  case "$PUBLIC_URL" in
    https://*) ;;
    *) echo 'Use HTTPS to connect to TALOS' >&2; exit 1 ;;
  esac
  code=$DOCKER_ENROLL_CODE
  unset DOCKER_ENROLL_CODE
  echo 'Waiting for an unassigned TALOS agent'
  while [ ! -f "$state/config.json" ]; do
    enrollment=$(mktemp)
    trap 'rm -f "$enrollment"' EXIT
    printf '%s\n' "$code" > "$enrollment"
    if bun "$runner" pair --server "$PUBLIC_URL" --enroll-file "$enrollment" --home "$state" --dir /app/workspace; then
      break
    fi
    rm -f "$enrollment"
    echo 'Pairing pending. Check the server and the one-use code if this persists.' >&2
    sleep 30
  done
  rm -f "$enrollment"
  unset code
fi
unset DOCKER_ENROLL_CODE
if [ ! -f "$state/.initialized" ]; then
  for tool in browser desktop terminal; do
    bun "$runner" tools enable "$tool" --home "$state"
  done
  touch "$state/.initialized"
fi
exec bun "$runner" start --home "$state" --image-clis /srv/image-clis.json
