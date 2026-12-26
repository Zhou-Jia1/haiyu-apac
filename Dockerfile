FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    NODE_ENV=production \
    PORT=3188 \
    APAC_ROOT_DIR=/app \
    DASHBOARD_STORE_PATH=/var/lib/apac-dashboard/dashboard-data/dashboard-store.json \
    DASHBOARD_SNAPSHOT_ROOT_DIR=/var/lib/apac-dashboard/dashboard-data/snapshots \
    OPENCLAW_ENV_PATH=/var/lib/apac-dashboard/runtime/.env

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip python3-venv ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY pyproject.toml README.md LICENSE ./
COPY examples ./examples
COPY src ./src
COPY config ./config
COPY dashboard/package.json dashboard/package-lock.json ./dashboard/

RUN npm ci --prefix /app/dashboard --omit=dev
RUN python3 -m venv /app/.venv \
  && /app/.venv/bin/python -m pip install .

COPY dashboard ./dashboard
COPY scripts ./scripts
COPY skills ./skills
COPY .env.example ./.env.example

RUN mkdir -p /var/lib/apac-dashboard/dashboard-data /var/lib/apac-dashboard/runtime \
  && chown -R node:node /app /var/lib/apac-dashboard

USER node

EXPOSE 3188

WORKDIR /app/dashboard

CMD ["node", "scripts/preview-fusion.js", "3188"]
