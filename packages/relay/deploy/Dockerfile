# Build context is the repository root.
FROM node:22-alpine AS base
WORKDIR /app
RUN npm install --global pnpm@12.21.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/relay/package.json packages/relay/

FROM base AS build
COPY tsconfig.base.json ./
COPY packages/relay/tsconfig.json packages/relay/
RUN pnpm install --frozen-lockfile --filter . --filter @gomsoon/relay
COPY packages/relay/src packages/relay/src
RUN pnpm --filter @gomsoon/relay build

FROM base AS dependencies
RUN pnpm install --frozen-lockfile --prod --filter @gomsoon/relay

FROM node:22-alpine
WORKDIR /app
COPY --from=dependencies /app ./
COPY --from=build /app/packages/relay/dist packages/relay/dist
RUN mkdir -p /var/lib/gomsoon-relay && chown node:node /var/lib/gomsoon-relay
ARG GOMSOON_RELAY_VERSION
ENV NODE_ENV=production \
  GOMSOON_RELAY_VERSION=$GOMSOON_RELAY_VERSION \
  GOMSOON_RELAY_STATE_DIR=/var/lib/gomsoon-relay \
  GOMSOON_RELAY_PID_FILE=/tmp/gomsoon-relay.pid
USER node
HEALTHCHECK --interval=30s --timeout=20s --start-period=10s --retries=1 \
  CMD ["node", "packages/relay/dist/healthcheck.js"]
CMD ["node", "packages/relay/dist/bin.js"]
