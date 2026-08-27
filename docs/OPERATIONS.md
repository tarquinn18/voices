# Эксплуатация

## Резервные копии

Скрипт `scripts/backup-production.sh` сохраняет конфигурацию продакшена, секреты из `.env` и данные чата (история за сутки, картинки и сохранённые имена). Он не копирует Docker-образы и кэш сборки.

На VPS:

```sh
cd /opt/call-app
chmod +x scripts/backup-production.sh
./scripts/backup-production.sh
```

Архивы создаются в `/opt/call-app-backups`. По умолчанию остаются три последних архива. Плановый еженедельный запуск: воскресенье в 04:30 UTC.

## Обновление LiveKit

1. Сначала создать резервную копию.
2. Изменить закреплённый тег образа `livekit/livekit-server` в `docker-compose.production.yml` на нужную проверенную версию.
3. Выполнить `docker compose -f docker-compose.production.yml pull livekit` и затем `docker compose -f docker-compose.production.yml up -d livekit`.
4. Проверить `docker ps`, тестовый звонок и журналы `docker logs --since 10m call-app-livekit-1`.
5. При проблеме вернуть предыдущий тег и снова выполнить пункт 3. Конфигурация, чат и имена хранятся вне контейнера и при откате не теряются.

Обновление LiveKit кратко разрывает активные звонки, поэтому его следует делать вне конференций.
