$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
docker compose -p voices-home --env-file .env.home -f docker-compose.home.yml stop
if ($LASTEXITCODE -ne 0) { throw 'Home server stop failed.' }
