# Unreleased

## SQLite compatibility

Upgrades are supported from v0.0.1 onward. Back up the data directory before
upgrading. A new database starts with schema 69, then applies later migrations.
Development databases at versions 1 through 68 are rejected. Keep a copy and
use a fresh database for development. Changing the version number by hand
does not update the schema.
