#!/bin/sh
set -eu
while true; do
  certbot renew --webroot -w /var/www/certbot --non-interactive --no-random-sleep-on-renew || echo 'Certificate renewal failed; retrying in 12 hours.' >&2
  sleep 43200 &
  wait $!
done
