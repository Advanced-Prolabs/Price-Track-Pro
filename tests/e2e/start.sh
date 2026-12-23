#!/usr/bin/env bash
# Starts the tracker and extractor for the end-to-end tests, with a throwaway certificate for the made-up shops.
set -euo pipefail
cd "$(dirname "$0")/../.."
export E2E_CERTS="$(mktemp -d)"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout "$E2E_CERTS/shop.key" -out "$E2E_CERTS/shop.crt" \
  -subj "/CN=fixture-tools.com.au" -addext "subjectAltName=DNS:fixture-tools.com.au,DNS:fixture-hardware.com.au,DNS:fixture-lamps.com.au,DNS:fixture-closed.com.au" 2>/dev/null
export NODE_EXTRA_CA_CERTS="$E2E_CERTS/shop.crt"
exec node --import tsx tests/e2e/stack.ts
