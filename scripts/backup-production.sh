#!/usr/bin/env sh
set -eu
umask 077

APP_DIRECTORY="${APP_DIRECTORY:-/opt/call-app}"
BACKUP_DIRECTORY="${BACKUP_DIRECTORY:-/opt/call-app-backups}"
VOLUME_NAME="${CHAT_VOLUME_NAME:-call-app_chat-data}"
KEEP_BACKUPS="${KEEP_BACKUPS:-3}"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
staging_directory="$(mktemp -d /tmp/call-app-backup.XXXXXX)"
archive_path="$BACKUP_DIRECTORY/call-app-$timestamp.tar.gz"

cleanup() {
  rm -rf "$staging_directory"
}
trap cleanup EXIT INT TERM

mkdir -p "$BACKUP_DIRECTORY" "$staging_directory/config" "$staging_directory/data"
chmod 700 "$BACKUP_DIRECTORY"

cp "$APP_DIRECTORY/docker-compose.production.yml" "$staging_directory/config/"
cp -R "$APP_DIRECTORY/deploy" "$staging_directory/config/deploy"
if [ -f "$APP_DIRECTORY/.env" ]; then
  cp "$APP_DIRECTORY/.env" "$staging_directory/config/.env"
fi

volume_path="$(docker volume inspect "$VOLUME_NAME" --format '{{ .Mountpoint }}')"
cp -a "$volume_path/." "$staging_directory/data/"

tar -C "$staging_directory" -czf "$archive_path" config data
chmod 600 "$archive_path"
ls -1t "$BACKUP_DIRECTORY"/call-app-*.tar.gz 2>/dev/null | tail -n "+$((KEEP_BACKUPS + 1))" | xargs -r rm -f

echo "Backup created: $archive_path"
