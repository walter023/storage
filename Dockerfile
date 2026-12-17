FROM node:24-slim

# Install Debian-signed libvips-tools (vipsheader + vipsthumbnail) with minimal footprint,
# remove npm/npx/corepack (zero third-party packages), and create fixed non-root UID 10001.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libvips-tools \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && groupadd --gid 10001 media-api \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin media-api

WORKDIR /app

# Source files are owned by root and read-only for the media-api group (UID 10001).
COPY --chown=root:media-api --chmod=640 package.json ./package.json
COPY --chown=root:media-api src ./src
RUN find /app/src -type d -exec chmod 750 {} + \
    && find /app/src -type f -exec chmod 640 {} +

ENV NODE_ENV=production \
    PORT=3000 \
    CONFIG_PATH=/app/config/projects.json \
    MEDIA_DIR=/srv/media \
    DB_PATH=/app/data/media.db \
    TMPDIR=/tmp

USER 10001:10001
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "src/server.ts"]
