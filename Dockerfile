FROM node:24-bookworm-slim AS node
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@12.6.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY frontend/package.json ./frontend/

FROM node AS dependencies
RUN pnpm install --frozen-lockfile
COPY frontend ./frontend

FROM dependencies AS web-build
RUN pnpm --dir frontend lint && DLUT_STANDALONE=1 pnpm build

FROM node:24-bookworm-slim AS frontend
ARG GIT_SHA
LABEL org.opencontainers.image.source="https://github.com/aimmetal-tech/dlut-all-in-one" \
      org.opencontainers.image.revision="${GIT_SHA}" dlut.role="frontend"
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3001 \
    DLUT_API_ORIGIN=http://dlut-api:8000
WORKDIR /app
COPY --from=web-build /app/frontend/.next/standalone ./
COPY --from=web-build /app/frontend/.next/static ./frontend/.next/static
COPY --from=web-build /app/frontend/public ./frontend/public
RUN test -f frontend/server.js && install -d -m 0700 -o node -g node /app/frontend/.next/cache
USER node
EXPOSE 3001
CMD ["node","frontend/server.js"]

FROM node AS adapters
RUN pnpm --filter dlut-devzone-aio install --prod --frozen-lockfile

FROM python:3.12-slim-bookworm AS python
WORKDIR /app/backend
ENV UV_NO_PROGRESS=1 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 UV_LINK_MODE=copy
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN pip install --no-cache-dir uv==0.13.5
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

FROM python AS build
RUN uv sync --frozen --no-install-project
WORKDIR /app
COPY --from=dependencies /app /app
COPY backend ./backend
COPY tests ./tests
COPY scripts ./scripts
RUN node node_modules/typescript/bin/tsc -p backend/runtime && node scripts/backend.mjs check && \
    sha256sum backend/openapi.json frontend/src/api/codes.ts frontend/src/api/schema.d.ts > /tmp/contract && \
    node scripts/backend.mjs export && \
    node frontend/node_modules/openapi-typescript/bin/cli.js backend/openapi.json -o frontend/src/api/schema.d.ts && \
    sha256sum -c /tmp/contract
CMD ["node","scripts/test.mjs"]

FROM python:3.12-slim-bookworm AS backend
ARG GIT_SHA
LABEL org.opencontainers.image.source="https://github.com/aimmetal-tech/dlut-all-in-one" \
      org.opencontainers.image.revision="${GIT_SHA}" dlut.role="backend"
ENV NODE_ENV=production PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    HOME=/home/node ATTACHMENT_DIR=/files PATH=/app/backend/.venv/bin:$PATH
WORKDIR /app/backend
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=adapters /app/node_modules /app/node_modules
COPY --from=python /app/backend/.venv ./.venv
COPY backend/runtime ./runtime
COPY backend/app ./app
COPY backend/migrations ./migrations
RUN groupadd -g 1000 node && useradd -u 1000 -g node -m node && \
    install -d -m 0700 -o node -g node /files /home/node/.local/share/DLUT-DevZone-AIO
USER node
RUN node --input-type=module -e "await import('pg');await import('sharp');await import('@xberg-io/xberg')" \
    && python -c "from app.main import app"
EXPOSE 8000
CMD ["python","-m","uvicorn","app.main:app","--host","0.0.0.0","--port","8000","--no-access-log","--no-proxy-headers"]

FROM nginx:stable-alpine AS gateway
ARG GIT_SHA
LABEL org.opencontainers.image.source="https://github.com/aimmetal-tech/dlut-all-in-one" \
      org.opencontainers.image.revision="${GIT_SHA}" dlut.role="gateway"
COPY deploy/nginx.conf /etc/nginx/nginx.conf
USER nginx
EXPOSE 3000
ENTRYPOINT ["nginx","-g","daemon off;"]
