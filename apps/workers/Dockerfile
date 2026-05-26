FROM node:22-slim

RUN corepack enable && corepack prepare pnpm@10.28.1 --activate

# Playwright system deps for Chromium. Required by the eFD scraper
# (Senate eFD is behind Akamai Bot Manager — we need a real browser).
# Same package set as ~/nodejs/jeffreyepstein/Dockerfile.
RUN apt-get update && apt-get install -y \
    libnss3 libnspr4 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 \
    libcups2 libdrm2 libxkbcommon0 libatspi2.0-0 libxcomposite1 \
    libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 \
    libcairo2 libasound2 libwayland-client0 \
    curl unzip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/
COPY apps/workers/package.json ./apps/workers/

RUN pnpm install --frozen-lockfile

# Install Chromium into a stable, writable path that survives runtime.
# Heroku sets HOME=/app at runtime (different from /root at build time), so
# pinning the cache to /app/.cache makes the browser discoverable either way.
ENV PLAYWRIGHT_BROWSERS_PATH=/app/.cache/ms-playwright
RUN cd apps/workers && pnpm exec playwright install --with-deps chromium

COPY packages/core/ ./packages/core/
COPY apps/workers/ ./apps/workers/

RUN pnpm --filter @copytrade/core build && pnpm --filter @copytrade/workers build

# Persist eFD browser session between container restarts so we don't re-warm
# Akamai each time. Mount this directory as a volume in docker-compose if
# you want it shared across container rebuilds.
ENV EFD_SESSION_DIR=/app/.cache/efd
RUN mkdir -p /app/.cache/efd

CMD ["node", "apps/workers/dist/resqueWorker.js"]
