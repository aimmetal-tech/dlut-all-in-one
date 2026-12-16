FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

RUN npm install --global pnpm@12.6.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY next.config.ts tsconfig.json postcss.config.mjs eslint.config.mjs ./
COPY public ./public
COPY src ./src
COPY tests ./tests
COPY scripts ./scripts
RUN pnpm lint && DLUT_STANDALONE=1 pnpm build

FROM node:24-bookworm-slim AS runtime
ARG GIT_SHA
LABEL org.opencontainers.image.source="https://github.com/aimmetal-tech/dlut-all-in-one" \
      org.opencontainers.image.revision="${GIT_SHA}"
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    ATTACHMENT_DIR=/files \
    HOME=/home/node
WORKDIR /app

COPY --from=build /app/.next/standalone ./
# 动态解析器使用与构建平台一致的 GNU 原生包。
COPY --from=build /app/node_modules/.pnpm/@xberg-io+xberg@*/node_modules/@xberg-io/xberg/ ./node_modules/@xberg-io/xberg/
COPY --from=build /app/node_modules/.pnpm/@xberg-io+xberg-linux-*-gnu@*/node_modules/@xberg-io/ ./node_modules/@xberg-io/
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY scripts/invite.mjs scripts/migrate.mjs ./scripts/
COPY scripts/migrations ./scripts/migrations
COPY src/lib/database.ts ./src/lib/
COPY src/lib/site/store.ts src/lib/site/paths.ts src/lib/site/credentials.ts ./src/lib/site/
RUN install -d -o node -g node -m 0700 /files /home/node/.local/share/DLUT-DevZone-AIO /app/.next/cache

USER node
RUN node --input-type=module -e "await import('pg'); await import('@xberg-io/xberg'); await import('./src/lib/site/store.ts')"
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=4s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health', {redirect:'error'}).then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"]
CMD ["sh", "-ec", "node scripts/migrate.mjs && exec node server.js"]
