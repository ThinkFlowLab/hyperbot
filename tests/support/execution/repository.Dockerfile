FROM hyperbot-sandbox:python3.12
# Dependencies for the pinned source snapshots. Do not install the projects under test.
RUN python -m pip --isolated --disable-pip-version-check install --only-binary=:all: --no-cache-dir \
    asgiref==3.8.1 sqlparse==0.5.3 tzdata==2025.2 pytz==2025.2 setuptools==75.8.0
