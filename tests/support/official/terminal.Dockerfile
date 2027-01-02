FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev git vim bc \
    && rm -rf /var/lib/apt/lists/*
