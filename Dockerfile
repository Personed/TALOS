# Build the Vertra web bundle and the private WhatsApp gateway in sequence within 4 GiB.
FROM golang:1.27.5-bookworm AS go
FROM node:24-bookworm-slim AS node
FROM oven/bun:1.4.4 AS build
WORKDIR /src
COPY --from=go /usr/local/go /usr/local/go
COPY --from=node /usr/local/bin/node /usr/local/bin/node
ENV PATH="/usr/local/go/bin:${PATH}" GOMAXPROCS=2 RAYON_NUM_THREADS=2 NODE_OPTIONS=--max-old-space-size=2560
COPY . .
RUN bun install --frozen-lockfile --filter='!@talos/mobile' --filter='!@talos/desktop' --filter='!@talos/extension' \
 && mkdir -p /out/node_modules/@resvg /out/node_modules/@pgsql \
 && sh scripts/vertra-build.sh /out/talos-server /out/whatsmeow-gateway \
 && cp -aL node_modules/.bun/node_modules/libpg-query /out/node_modules/ \
 && cp -aL node_modules/.bun/node_modules/@resvg/resvg-wasm /out/node_modules/@resvg/ \
 && cp -aL node_modules/.bun/node_modules/@pgsql/types /out/node_modules/@pgsql/ \
 && mv apps/web/dist /out/web \
 && chmod -R a+rX /out

# /app is mounted over the image. Keep only persistent state there, never executable code.
FROM debian:bookworm-slim
WORKDIR /srv
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg fonts-liberation fonts-noto-color-emoji tzdata \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/ ./
COPY packages/db/migrations-sqlite ./packages/db/migrations-sqlite
COPY packages/engine/assets ./packages/engine/assets
COPY apps/server/package.json ./apps/server/package.json
COPY LICENSE NOTICE package.json ./
COPY deploy/vertra/server.sh ./
ENV NODE_ENV=production BUN_JSC_useJIT=0 HOST=0.0.0.0 PORT=3000 \
    WEB_DIR=/srv/web DATABASE_URL=sqlite:////app/data/talos.db FILES_DIR=/app/data/files \
    AGENT_WORKSPACES_DIR=/app/data/workspaces RUN_MIGRATIONS_ON_BOOT=true \
    WHATSAPP_GATEWAY_EXECUTABLE=/srv/whatsmeow-gateway WHATSAPP_GATEWAY_DATA_DIR=/app/data \
    WHATSAPP_GATEWAY_URL=http://127.0.0.1:18081 \
    ALLOW_SIGNUP=false TELEMETRY=off UPDATES=off SERVER_BROWSER=off REMOTE_SANDBOX=off \
    SOURCE_URL=https://github.com/Personed/TALOS
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/usr/bin/env", "APP_VERSION=vertra-0c86b91", "DOUG_COMMIT=0c86b913c42d971e419f8dbfbd932122cd3238ab", "SOURCE_URL=https://github.com/Personed/TALOS/tree/0c86b913c42d971e419f8dbfbd932122cd3238ab", "/bin/sh", "/srv/server.sh"]
