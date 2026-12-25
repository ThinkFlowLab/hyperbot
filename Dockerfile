# Official Hyperbot server image: the Node API and the Python openJiuwen Worker in one container.
#
# The image is generic. It runs as a non-root user under tini (PID 1), declares an empty CMD,
# and is configured only through environment variables and mounted files, so orchestrators that
# cannot add command arguments can run it unchanged. It does not need a Docker socket: Docker
# based sandboxes and desktops stay optional and are simply unavailable without one.
#
#   docker build -t hyperbot-server .
#   docker run --rm -p 127.0.0.1:8701:8701 -v hyperbot-data:/data \
#     -e HYPERBOT_API_TOKEN=... -e DEEPSEEK_API_KEY=... hyperbot-server
#
# Configuration (see docs/operations.md):
#   HYPERBOT_API_TOKEN     required, at least 24 printable characters
#   HYPERBOT_WORKER_TOKEN  optional, generated per start when unset
#   model settings         DEEPSEEK_API_KEY, or HYPERBOT_MODEL_URL + HYPERBOT_MODEL + HYPERBOT_MODEL_KEY
#   HYPERBOT_ALLOW_INSECURE_MODEL_HTTP=1  opt in to a plain-HTTP model gateway on a private network
#   HYPERBOT_HOST=0.0.0.0  listen address of the API (image default; the code default is 127.0.0.1)
#   HYPERBOT_PORT=8701     API port
#   HYPERBOT_DATA_DIR=/data  one persistent volume for the SQLite database, artifacts/ and github.key
#   HYPERBOT_DB            optional explicit database path (wins over HYPERBOT_DATA_DIR)
#
# Probes: GET /health/live (process is listening) and GET /health/ready (database, Worker and
# model are usable). Both are unauthenticated and return only a status word.
# Stop with SIGTERM: the API stops admitting work, drains active runs, checkpoints the SQLite WAL
# and releases the data directory lock. Give the container a stop grace period of at least 30s.

FROM node:24-bookworm-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /src
COPY . .
ENV CI=true
RUN pnpm install --frozen-lockfile \
 && pnpm build \
 && pnpm prune --prod

FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 hyperbot \
 && useradd --uid 10001 --gid hyperbot --home-dir /home/hyperbot --create-home --shell /usr/sbin/nologin hyperbot \
 && install -d -o hyperbot -g hyperbot -m 0700 /data

WORKDIR /opt/hyperbot
COPY packages/agent-core/worker/requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/hyperbot/.venv \
 && /opt/hyperbot/.venv/bin/python -m pip install --no-cache-dir -r /tmp/requirements.txt \
 && rm /tmp/requirements.txt

COPY --from=build --chown=root:root /src /opt/hyperbot
COPY --chmod=0755 deploy/hyperbot-entrypoint.sh /usr/local/bin/hyperbot-entrypoint

ENV NODE_ENV=production \
    HYPERBOT_PYTHON=/opt/hyperbot/.venv/bin/python \
    HYPERBOT_HOST=0.0.0.0 \
    HYPERBOT_PORT=8701 \
    HYPERBOT_DATA_DIR=/data \
    HOME=/home/hyperbot
VOLUME ["/data"]
EXPOSE 8701
USER 10001:10001
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/hyperbot-entrypoint"]
CMD []
