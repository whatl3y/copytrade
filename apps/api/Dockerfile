FROM node:22-slim

RUN corepack enable && corepack prepare pnpm@10.28.1 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/
COPY apps/api/package.json ./apps/api/

RUN pnpm install --frozen-lockfile

COPY packages/core/ ./packages/core/
COPY apps/api/ ./apps/api/

RUN pnpm --filter @copytrade/core build && pnpm --filter @copytrade/api build

EXPOSE 8000

CMD ["node", "apps/api/dist/index.js"]
