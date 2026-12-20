# syntax=docker/dockerfile:1.7
# Build context: repository root.  docker build -f apps/api/Dockerfile .
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @modelforge/api...
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @modelforge/shared build && pnpm --filter @modelforge/api build \
 && pnpm --filter @modelforge/api deploy --legacy --prod /out \
 && cd /out && node /app/apps/api/node_modules/prisma/build/index.js generate --schema prisma/schema.prisma \
 && rm -rf /out/src /out/test /out/tsconfig*.json /out/vitest.config.ts

# One-off job: `prisma migrate deploy` (needs the Prisma CLI, which is a dev dependency).
FROM build AS migrate
WORKDIR /app/apps/api
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
# The worker uses the same image: command ["node", "dist/src/worker.js"]
CMD ["node", "dist/src/main.js"]
