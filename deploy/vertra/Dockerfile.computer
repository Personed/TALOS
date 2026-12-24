# A standalone computer. Only its outbound connection to the server is needed.
FROM oven/bun:1.4.4 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --filter='!@talos/mobile' --filter='!@talos/desktop' --filter='!@talos/extension' \
 && bun build apps/server/runner/main.ts --target=node --banner '#!/usr/bin/env node' --outfile /runner.mjs

# The same pinned linux/amd64 browser tools as the self-hosted computer.
FROM oven/bun:1.4.4 AS computer
WORKDIR /srv
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git util-linux ffmpeg bash libatomic1 \
    tigervnc-standalone-server xauth dbus-x11 xfce4-session xfwm4 xfce4-panel xfdesktop4 \
    xfce4-settings thunar xfce4-terminal adwaita-icon-theme fonts-dejavu-core \
    python3 python3-gi python3-xlib xdotool scrot at-spi2-core \
 && ffprobe -version >/dev/null \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man \
 && curl -fsSL --retry 3 https://github.com/vercel-labs/agent-browser/releases/download/v0.42.0/agent-browser-linux-x64 -o /usr/local/bin/agent-browser \
 && echo 'b69e0f5ea76dcb51f8f75da6bcb87c7f4d81f79b5738f1f08bd121b51cb3dc57  /usr/local/bin/agent-browser' | sha256sum -c - \
 && curl -fsSL --retry 3 https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.9/obscura-x86_64-linux.tar.gz -o /tmp/obscura.tar.gz \
 && echo 'c96b3997f6a9993b113d3f680d4c0799583dace51bc6329803b34d9ec9c71b25  /tmp/obscura.tar.gz' | sha256sum -c - \
 && tar -xzf /tmp/obscura.tar.gz -C /usr/local/bin obscura \
 && rm /tmp/obscura.tar.gz \
 && chmod 755 /usr/local/bin/agent-browser /usr/local/bin/obscura
# A single read-only installation per image. Downloads and temporary homes never enter the final layers.
COPY deploy/vertra/clis.sh /srv/clis.sh
RUN sh /srv/clis.sh install
ENV PATH="/opt/talos-clis/bin:${PATH}"

FROM computer AS checked
USER bun
RUN --network=none sh /srv/clis.sh verify > /tmp/image-clis.json

FROM computer
COPY --from=checked /tmp/image-clis.json /srv/image-clis.json
COPY --from=build /runner.mjs /srv/talos-runner.mjs
COPY deploy/vertra/computer.sh LICENSE NOTICE ./
ENV NODE_ENV=production BUN_JSC_useJIT=0 TALOS_RUNNER_AUTO_UPDATE=off \
    AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/obscura AGENT_BROWSER_NO_VERSION_CHECK=1
USER bun
ENTRYPOINT ["/bin/sh", "/srv/computer.sh"]
