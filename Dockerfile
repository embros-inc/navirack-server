# Gestionnaire de sites mutualisé (GSM) — API + interface web dans une seule image.
# Host agent (Go, standard library only): shipped inside the image, installed on the host by install.sh.
FROM golang:1.24-alpine AS agent
WORKDIR /src
COPY agent/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/gsm-agent .

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY . .
RUN npm run build -w apps/web && npm run build -w apps/api \
 && node scripts/packs-to-json.mjs packs \
 && npm prune --omit=dev \
 && mkdir -p apps/api/node_modules

FROM node:24-bookworm-slim
# Hard ceiling well under 250 MB; measured use is ~85 MB.
ENV NODE_ENV=production PORT=3001 PACKS_DIR=/app/packs NODE_OPTIONS=--max-old-space-size=160
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends tini curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packs ./packs
COPY --from=agent /out/gsm-agent /app/bin/gsm-agent
COPY deploy/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && mkdir -p /data && chown node:node /data
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD curl -fsS http://127.0.0.1:3001/healthz || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
