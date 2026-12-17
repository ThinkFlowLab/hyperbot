FROM python:3.12-slim-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl file jq poppler-utils ripgrep sqlite3 unzip zip \
    && rm -rf /var/lib/apt/lists/*

RUN python -m pip --isolated --disable-pip-version-check install --no-cache-dir --only-binary=:all: \
    Pillow==13.0.0 openpyxl==3.1.5 et-xmlfile==2.0.0
