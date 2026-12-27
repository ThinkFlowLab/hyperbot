FROM node:24-bookworm-slim AS node
RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@11.25.0

FROM python:3.12-slim-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl file jq poppler-utils ripgrep sqlite3 unzip zip \
    && rm -rf /var/lib/apt/lists/*

RUN python -m pip --isolated --disable-pip-version-check install --no-cache-dir --only-binary=:all: \
    Pillow==13.0.0 openpyxl==3.1.5 et-xmlfile==2.0.0

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/ /usr/local/lib/node_modules/
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/pnpm/bin/pnpm.mjs /usr/local/bin/pnpm \
    && node --version && npm --version && pnpm --version && git --version
