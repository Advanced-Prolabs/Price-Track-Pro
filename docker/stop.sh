#!/usr/bin/env sh
cd "$(dirname "$0")" && docker compose -f app/docker/compose.yaml down && echo Stopped.
