# Navirack (shared hosting manager): API and web interface in a single image.
# Host agent (Go, standard library only): shipped inside the image, installed on the host by install.sh.
FROM golang:1.25-alpine AS agent
WORKDIR /src
COPY agent/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/navirack-agent .

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY . .
RUN npm run build -w apps/web && npm run build -w apps/api \
 && node scripts/packs-to-json.mjs packs \
 && node scripts/packs-to-json.mjs services service \
 && npm prune --omit=dev \
 && mkdir -p apps/api/node_modules

FROM node:24-bookworm-slim
# Measured use is ~85 MB; the ceiling leaves room for the largest upload the panel accepts (50 MB SQL import).
ENV NODE_ENV=production PORT=3001 PACKS_DIR=/app/packs SERVICES_DIR=/app/services NODE_OPTIONS=--max-old-space-size=384
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends tini curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packs ./packs
COPY --from=build /app/services ./services
COPY --from=agent /out/navirack-agent /app/bin/navirack-agent
COPY deploy/entrypoint.sh /entrypoint.sh
COPY deploy/install.sh /app/deploy/install.sh
RUN chmod +x /entrypoint.sh && mkdir -p /data && chown node:node /data
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD curl -fsS http://127.0.0.1:3001/healthz || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
