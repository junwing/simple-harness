FROM node:24-bookworm-slim

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.30.1 --activate

COPY . .
RUN pnpm install --frozen-lockfile \
    && pnpm build \
    && pnpm --filter @harness/web-contract build \
    && pnpm --filter @harness/web-server build \
    && pnpm --filter @harness/web-client build

ENV NODE_ENV=production \
    WEB_HOST=0.0.0.0 \
    WEB_PORT=8787 \
    WEB_STATIC_DIR=/app/web/dist

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server/dist/server.js"]
