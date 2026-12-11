# Muse Bridge relay — production image.
# Requires Node >= 23.4 for the built-in node:sqlite store; Node 24 LTS.
FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

# PORT/HOST: listen address. BRIDGE_DB_FILE: SQLite persistence file —
# keep it on the /data volume so devices and tasks survive rebuilds.
ENV PORT=8787 \
    HOST=0.0.0.0 \
    BRIDGE_DB_FILE=/data/relay.db

RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8787
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1 || exit 1

CMD ["node", "src/index.js"]
