# Build from the repository root, which holds the pnpm lockfile:
#   docker build -f frontend/Dockerfile .
#
# Set PUBLIC_API_URL, the gateway's address as browsers see it, when running the image.

FROM node:22-alpine AS builder
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY frontend/package.json ./frontend/package.json
# Shares the gateway image's metadata cache: see the Dockerfile in the root.
RUN --mount=type=cache,target=/root/.cache/pnpm,sharing=locked \
  pnpm install --frozen-lockfile --filter frontend

COPY frontend ./frontend
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_OUTPUT_STANDALONE=true
RUN pnpm --filter frontend build

FROM node:22-alpine AS runner
# Nothing here runs npm, and its bundled packages are most of what a vulnerability scan
# would find. The upgrade brings in fixes that are newer than the base image.
RUN apk upgrade --no-cache && apk add --no-cache dumb-init \
  && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
RUN addgroup -S fluxgate && adduser -S fluxgate -G fluxgate

WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3001
ENV HOSTNAME=0.0.0.0

COPY --from=builder --chown=fluxgate:fluxgate /app/frontend/.next/standalone ./
COPY --from=builder --chown=fluxgate:fluxgate /app/frontend/.next/static ./frontend/.next/static

USER fluxgate
EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD wget --quiet --tries=1 --spider "http://127.0.0.1:${PORT}/login" || exit 1

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "frontend/server.js"]
