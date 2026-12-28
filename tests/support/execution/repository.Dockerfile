FROM hyperbot-sandbox:python3.12
# Dependencies for the pinned source snapshots. Do not install the projects under test.
RUN python -m pip --isolated --disable-pip-version-check install --only-binary=:all: --no-cache-dir \
    asgiref==3.8.1 sqlparse==0.5.3 tzdata==2025.2 pytz==2025.2 setuptools==75.8.0 \
    pytest==8.3.5 mpmath==1.3.0 numpy==1.26.4 pandas==2.2.3 python-dateutil==2.9.0.post0 \
    docutils==0.17.1 Jinja2==3.0.3 Pygments==2.19.2 alabaster==0.7.12 imagesize==1.4.1 \
    requests==2.32.5 babel==2.17.0 snowballstemmer==2.2.0 packaging==24.2 \
    sphinxcontrib-applehelp==1.0.2 sphinxcontrib-devhelp==1.0.2 sphinxcontrib-htmlhelp==1.0.3 \
    sphinxcontrib-jsmath==1.0.1 sphinxcontrib-qthelp==1.0.3 sphinxcontrib-serializinghtml==1.1.4
