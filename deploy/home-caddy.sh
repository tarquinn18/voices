#!/bin/sh
set -eu
cert="/etc/letsencrypt/live/$PUBLIC_IP/fullchain.pem"
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
caddy_pid=$!
trap 'kill "$caddy_pid" 2>/dev/null || true; exit 0' TERM INT
previous=$(sha256sum "$cert")
while kill -0 "$caddy_pid" 2>/dev/null; do
  sleep 600 &
  wait $!
  current=$(sha256sum "$cert")
  if [ "$current" != "$previous" ]; then
    if caddy reload --force --config /etc/caddy/Caddyfile --adapter caddyfile; then
      previous=$current
    fi
  fi
done
wait "$caddy_pid"
