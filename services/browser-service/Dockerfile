# syntax=docker/dockerfile:1.7
#
# Price Track Browser Service
# ---------------------------
# Multi-stage image:
#   deps    -> production node_modules (no dev dependencies, no scripts)
#   build   -> TypeScript compile to dist/
#   runtime -> Playwright Chromium + compiled JS, non-root, healthcheck
#
# The runtime stage is based on the official Playwright image so the Chromium
# build and all of its shared libraries match the `playwright` npm version
# exactly (the tag below is pinned to playwright 1.63.0).
#
# Build (from services/browser-service):
#   docker build -t price-track-browser-service:1.0.0 .
#
# Run (against an existing PostgreSQL):
#   docker run --rm -p 8080:8080 --env-file .env price-track-browser-service:1.0.0

# ---------- base: shared Node + Chromium libraries ---------------------------
FROM mcr.microsoft.com/playwright:v1.63.0-noble AS base

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

WORKDIR /app

# ---------- deps: production dependencies only --------------------------------
FROM base AS deps

COPY package.json package-lock.json ./
# `npm ci` installs exactly the lockfile. Playwright's own postinstall is
# skipped because the base image already contains the matching browsers.
RUN npm ci --omit=dev --ignore-scripts

# ---------- build: TypeScript -> dist ------------------------------------------
FROM base AS build

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---------- runtime ------------------------------------------------------------
FROM mcr.microsoft.com/playwright:v1.63.0-noble AS runtime

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PORT=8080 \
    HOST=0.0.0.0 \
    BROWSER_STORAGE_DIR=/tmp/browser-state

# The image ships a non-root user `pwuser`; run as that user.
# Chromium's sandbox is disabled in-container by default (BROWSER_SANDBOX=false)
# because the default seccomp profile blocks the syscalls it needs. The
# container is hardened instead (no-new-privileges, cap_drop: ALL, read-only fs).
USER pwuser

WORKDIR /app

COPY --from=deps  --chown=pwuser:pwuser /app/node_modules ./node_modules
COPY --from=build --chown=pwuser:pwuser /app/dist ./dist
COPY --chown=pwuser:pwuser package.json ./
COPY --chown=pwuser:pwuser migrations ./migrations

# Writable scratch space for Chromium profile data.
RUN mkdir -p /tmp/browser-state

EXPOSE 8080

# Liveness/readiness: /health returns 503 when PostgreSQL is unreachable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Migrations run automatically on start when RUN_MIGRATIONS_ON_START=true
# (the default). Set it to false and run `docker compose run --rm migrate`
# instead if you prefer an explicit migration step.
CMD ["node", "dist/main.js"]
