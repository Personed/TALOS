# TALOS single image for Vertra: server + WhatsApp gateway + the right hand's
# computer (agentes-runner host) in one container, using the whole plan.
# Built from source: the prebuilt tarball predates ALLOW_AGENT_CREATION, and
# this image is a single-agent installation (only the right hand stays active).
FROM oven/bun:1.4.4 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --filter='!@talos/mobile' --filter='!@talos/desktop' --filter='!@talos/extension' \
 && mkdir -p /out/node_modules/@resvg /out/node_modules/@pgsql \
 && sh scripts/vertra-build.sh /out/talos-server /out/whatsmeow-gateway \
 && cp -aL node_modules/.bun/node_modules/libpg-query /out/node_modules/ \
 && cp -aL node_modules/.bun/node_modules/@resvg/resvg-wasm /out/node_modules/@resvg/ \
 && cp -aL node_modules/.bun/node_modules/@pgsql/types /out/node_modules/@pgsql/ \
 && mv apps/web/dist /out/web \
 && chmod -R a+rX /out

# /app is mounted over the image on Vertra. Keep only persistent state there.
FROM debian:bookworm-slim
WORKDIR /srv
# git/curl/bash/python3 are the agent computer's basic tools; the browser pair
# is the same pinned agent-browser + Obscura as deploy/vertra/Dockerfile.computer.
# The desktop set is what the runner checks before serving a screen (Xtigervnc +
# XFCE, desktop-session.ts PACKAGES; --no-install-recommends keeps the screen
# locker out), tesseract reads the screen's text, and Chromium is the headed
# browser window on that desktop (Obscura never draws one).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git bash python3 ffmpeg fonts-liberation fonts-noto-color-emoji tzdata \
      tigervnc-standalone-server xauth dbus-x11 xfce4-session xfwm4 xfce4-panel \
      xfdesktop4 xfce4-settings thunar xfce4-terminal adwaita-icon-theme \
      elementary-xfce-icon-theme fonts-noto-core fonts-noto-cjk \
      tesseract-ocr tesseract-ocr-por chromium \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL --retry 3 https://github.com/vercel-labs/agent-browser/releases/download/v0.42.0/agent-browser-linux-x64 -o /usr/local/bin/agent-browser \
 && echo 'b69e0f5ea76dcb51f8f75da6bcb87c7f4d81f79b5738f1f08bd121b51cb3dc57  /usr/local/bin/agent-browser' | sha256sum -c - \
 && curl -fsSL --retry 3 https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.9/obscura-x86_64-linux.tar.gz -o /tmp/obscura.tar.gz \
 && echo 'c96b3997f6a9993b113d3f680d4c0799583dace51bc6329803b34d9ec9c71b25  /tmp/obscura.tar.gz' | sha256sum -c - \
 && tar -xzf /tmp/obscura.tar.gz -C /usr/local/bin obscura \
 && rm /tmp/obscura.tar.gz \
 && chmod 755 /usr/local/bin/agent-browser /usr/local/bin/obscura
# The runner is a Node-banner bundle; Bun runs it (deploy/vertra/computer.sh
# does the same) and its children re-exec [bun, agentes-runner.mjs].
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /out/ ./
COPY packages/db/migrations-sqlite ./packages/db/migrations-sqlite
COPY packages/engine/assets ./packages/engine/assets
COPY apps/server/package.json ./apps/server/package.json
COPY LICENSE NOTICE package.json ./
RUN cat > ./server.sh <<'EOS'
#!/bin/sh
set -eu
umask 077
: "${PUBLIC_URL:?Set PUBLIC_URL to the HTTPS origin of the Vertra app}"
: "${TALOS_SECRET:?Provide a stable random TALOS_SECRET in the application settings}"
: "${WHATSAPP_GATEWAY_KEY:?Provide a separate stable WHATSAPP_GATEWAY_KEY}"
if [ "$TALOS_SECRET" = "$WHATSAPP_GATEWAY_KEY" ]; then
  echo "Use two independent secrets for TALOS and WhatsApp" >&2
  exit 1
fi
# The agent computer is this container (HOST_COMPUTER_TOKEN + agentes-runner
# host below), which the config forbids combining with a provisioner.
case "${MACHINE_PROVISIONING:-off}" in
  off) ;;
  *) echo "MACHINE_PROVISIONING must stay off: the computer is built into this image" >&2; exit 1 ;;
esac
# Single-agent by construction: an app variable must not turn agent creation
# (or sign-up) back on over the image's ENV, or the boot stops restoring the
# right hand's computer grants and its screen never opens.
export ALLOW_AGENT_CREATION=false ALLOW_SIGNUP=false
export HOME=/app/data/home
mkdir -p "$HOME" "$FILES_DIR" "$AGENT_WORKSPACES_DIR" /app/data/computer/home /app/data/computer/state
export WHATSAPP_HOOK_URL="http://127.0.0.1:${PORT:-3000}"
# The host-computer token: from the app variables when set, otherwise made
# once and kept on the persistent disk (0600). Never printed.
if [ -z "${HOST_COMPUTER_TOKEN:-}" ]; then
  token_file=/app/data/host-computer-token
  if [ ! -s "$token_file" ]; then
    od -An -N48 -tx1 /dev/urandom | tr -d ' \n' > "$token_file.tmp"
    chmod 600 "$token_file.tmp"
    mv "$token_file.tmp" "$token_file"
  fi
  HOST_COMPUTER_TOKEN=$(cat "$token_file")
  export HOST_COMPUTER_TOKEN
fi
/srv/talos-server "$@" &
server_pid=$!
# The right hand's computer, once the server answers. A minimal environment:
# the runner and the agent's commands never inherit the server's secrets.
# Same UID as the server, though: this is one container by design, so the
# computer can read /app/data. That is the trade-off of the single image.
(
  until curl -fsS -o /dev/null "http://127.0.0.1:${PORT:-3000}/api/health"; do sleep 2; done
  while true; do
    env -i \
      HOME=/app/data/computer/home \
      PATH=/usr/local/bin:/usr/bin:/bin \
      NODE_ENV=production BUN_JSC_useJIT=0 \
      TALOS_RUNNER_AUTO_UPDATE=off \
      AGENT_BROWSER_NO_VERSION_CHECK=1 \
      HOST_COMPUTER_TOKEN="$HOST_COMPUTER_TOKEN" \
      bun /srv/web/runner/agentes-runner.mjs host \
        --server "http://127.0.0.1:${PORT:-3000}" \
        --token-env HOST_COMPUTER_TOKEN \
        --state /app/data/computer/state \
        --name TALOS || true
    echo "agent computer runner stopped; restarting in 10s" >&2
    sleep 10
  done
) &
runner_pid=$!
trap 'kill "$runner_pid" "$server_pid" 2>/dev/null || true' TERM INT
set +e
wait "$server_pid"
status=$?
kill "$runner_pid" 2>/dev/null || true
exit "$status"
EOS
RUN chmod 755 ./server.sh
ENV NODE_ENV=production BUN_JSC_useJIT=0 HOST=0.0.0.0 PORT=3000 \
    WEB_DIR=/srv/web DATABASE_URL=sqlite:///app/data/talos.db FILES_DIR=/app/data/files \
    AGENT_WORKSPACES_DIR=/app/data/workspaces RUN_MIGRATIONS_ON_BOOT=true \
    WHATSAPP_GATEWAY_EXECUTABLE=/srv/whatsmeow-gateway WHATSAPP_GATEWAY_DATA_DIR=/app/data \
    WHATSAPP_GATEWAY_URL=http://127.0.0.1:18081 \
    ALLOW_SIGNUP=false ALLOW_AGENT_CREATION=false TELEMETRY=off UPDATES=off \
    REMOTE_SANDBOX=off \
    SOURCE_URL=https://github.com/Personed/TALOS
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/bin/sh", "/srv/server.sh"]
