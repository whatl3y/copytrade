FROM node:22-slim

RUN corepack enable && corepack prepare pnpm@10.28.1 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/
COPY apps/workers/package.json ./apps/workers/

RUN pnpm install --frozen-lockfile

COPY packages/core/ ./packages/core/
COPY apps/workers/ ./apps/workers/

RUN pnpm --filter @copytrade/core build && pnpm --filter @copytrade/workers build

CMD ["node", "apps/workers/dist/resqueWorker.js"]
