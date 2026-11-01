$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$compose = @('compose', '-p', 'voices-home', '--env-file', '.env.home', '-f', 'docker-compose.home.yml')
& docker info --format '{{.ServerVersion}}'
if ($LASTEXITCODE -ne 0) { throw 'Start Docker Desktop and wait until its engine is ready.' }
$ip = (Get-Content .env.home | Where-Object { $_ -match '^PUBLIC_IP=' }) -replace '^PUBLIC_IP=', ''
& docker run --rm --entrypoint /bin/sh -v voices-home_home-certificates:/etc/letsencrypt certbot/certbot:v5.4.0 -c "test -s /etc/letsencrypt/live/$ip/fullchain.pem"
if ($LASTEXITCODE -ne 0) {
  & docker @compose -f docker-compose.home-bootstrap.yml up -d --build app livekit caddy
  if ($LASTEXITCODE -ne 0) { throw 'Home server bootstrap failed.' }
  & docker @compose run --rm --entrypoint certbot certbot certonly --webroot -w /var/www/certbot --ip-address $ip --cert-name $ip --required-profile shortlived --agree-tos --register-unsafely-without-email --non-interactive
  if ($LASTEXITCODE -ne 0) { throw 'Certificate issuance failed. Check router forwarding for TCP 80 to 192.168.1.10 and retry this script.' }
}
& docker @compose up -d --build
if ($LASTEXITCODE -ne 0) { throw 'Home server startup failed.' }
& docker @compose ps
Write-Host "Home call URL: https://$ip/"
