#!/usr/bin/env sh
set -eu

cd /opt/call-app

docker run --rm \
  -v /etc/letsencrypt:/etc/letsencrypt \
  -v /var/lib/letsencrypt:/var/lib/letsencrypt \
  -v /var/log/letsencrypt:/var/log/letsencrypt \
  -v /var/www/certbot:/var/www/certbot \
  certbot/certbot:v5.4.0 \
  renew --webroot -w /var/www/certbot --quiet --no-random-sleep-on-renew

# При отсутствии обновления reload безвреден; при обновлении подхватывает новый cert.
docker compose -f docker-compose.production.yml exec -T caddy \
  caddy reload --force --config /etc/caddy/Caddyfile --adapter caddyfile
