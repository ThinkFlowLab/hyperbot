#!/bin/sh
# Starts the headless launcher, which supervises the Python Worker and the Node API.
# Configuration comes only from the environment; extra arguments are rejected.
set -eu
if [ "$#" -ne 0 ]; then
  echo "hyperbot-entrypoint takes no arguments; configure the server with environment variables" >&2
  exit 64
fi
cd /opt/hyperbot
exec node apps/server/dist/headless.js serve
