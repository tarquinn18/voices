# Контекст проекта Call

Этот файл — рабочая документация проекта. Обновлять его после каждого завершённого этапа и при изменении архитектурных решений.

## Цель

Минимальное браузерное приложение для конференц-звонков, похожее на упрощённый Discord/KTalk. Android-клиент появится позже; он должен подключаться к тем же комнатам и API.

## Границы первого релиза

- не более пяти одновременно активных комнат;
- не более девяти участников в комнате;
- вход по ссылке и отображаемому имени, без регистрации;
- камеры и микрофоны всех участников;
- плиточная сетка, увеличение выбранного участника;
- обычный микрофон с быстрым переключением по `Space`;
- одна одновременная демонстрация экрана на комнату;
- временный чат: сообщения существуют, пока активна комната;
- без записи звонков, пользовательских аккаунтов, постоянной истории и мобильного приложения.

## Принятые решения

| Область | Решение | Причина |
| --- | --- | --- |
| Транспорт медиа | LiveKit self-hosted | Не разрабатывать SFU/WebRTC-сервер самостоятельно. |
| Клиент | React + TypeScript + Vite | Быстрая разработка браузерного MVP. |
| API | Node.js + Express + TypeScript | API нужен для выпуска токенов, секрет LiveKit нельзя передавать в браузер. |
| Развёртывание | Docker Compose, один репозиторий и VPS | На старте это один поставляемый проект, хотя внутри несколько контейнеров. Caddy обеспечивает локальный HTTPS и позже будет использоваться на VPS. |
| Хранилище на MVP | Без БД и Redis на этапе 0 | Одна тестовая комната и временные данные. Redis/БД добавляются, когда появятся комнаты и лимиты. |
| Качество видео | Камеры 360p/480p; экран — приоритетно до 1080p | Экономит исходящий трафик; экраном одновременно делится только один участник. |
| Экран | Один активный publisher screen share на комнату | Упрощает UX и прогнозирует нагрузку. |
| Адаптация видео | `adaptiveStream` + `dynacast`; до 500 Кбит/с, 15 fps для камеры | WebRTC при потере канала в первую очередь уменьшает видеопоток. Звук не отключается и имеет приоритет транспорта. Разрешение захвата камеры не фиксируется: это вызвало тайм-аут на части устройств. |

## План и критерии готовности

### Этап 0 — локальная основа

Статус: **собрано, проходит ручную проверку**.

Состав: браузерный клиент, API выдачи временных токенов, локальный LiveKit в Docker, одна комната. Тестируется в одной локальной сети.

Проверено 26.08.2026: Docker Desktop и WSL 2 установлены; `docker compose up --build -d` успешно запускает `app` и `livekit`; `http://localhost:3000` отвечает 200; API выпускает токен, и браузер успешно входит в комнату.

26.08.2026: при Wi-Fi тесте два участника успешно подключились к LiveKit, однако треки камеры и микрофона не опубликованы из-за обычного HTTP по локальному IP. Добавлен Caddy с локальным HTTPS для устранения этого ограничения. Также зафиксирована тёмная подложка меню выбора устройств.

26.08.2026: раскладка комнаты использует фиксированную высоту видимого окна (`100dvh`); область видео ограничена доступным пространством, а нижняя панель управления всегда остаётся в кадре.

Остаётся ручная проверка: два ноутбука в одной Wi-Fi сети входят по локальному HTTPS-адресу, дают разрешение на камеру/микрофон и видят/слышат друг друга. Для этого добавлен Caddy с собственной локальной CA; второй ноутбук принимает или доверяет её сертификату. Обычный `http://<локальный IP>` не подходит для камеры/микрофона.

### Этап 1 — одна полноценная комната

Статус: **готово и проверено**.

Состав: до 9 участников, камеры и микрофоны, сетка, выбранная большая плитка, лента остальных участников, управление своей камерой/микрофоном, индикаторы речи и ошибки доступа к устройствам.

26.08.2026: стандартная плиточная сетка заменена собственной раскладкой. По умолчанию отображается сетка; клик по плитке открывает выбранного участника крупно, а остальных — в прокручиваемой ленте. Есть возврат к сетке. Локальный пользователь показывается первым, если камера включена. Раскладка адаптирована для узкого экрана: лента становится горизонтальной.

26.08.2026: production-сборка этапа 1 успешно прошла (`vite build` и TypeScript); локальные контейнеры запущены, `http://localhost:3000` отвечает 200. Нужна следующая ручная проверка минимум в двух браузерах: сетка, выбор крупной плитки и возврат к сетке.

26.08.2026: для проверки визуальной раскладки без нескольких устройств добавлен скрытый debug-контрол `Тест +`. Он виден только участнику с точным отображаемым именем `Андрей Сергеевич`, создаёт до общего лимита 9 плитки с уникальными именами и копией видеотрека локального пользователя; такие плитки помечены `тест`. При попытке превысить лимит или до включения камеры выводится понятная ошибка.

26.08.2026: реальные участники теперь отображаются и с выключенной камерой — с инициалами и явной подписью. Ошибки получения камеры/микрофона от LiveKit показаны в комнате. Пользователь подтвердил успешный звонок через VPS с двух устройств.

26.08.2026: закрывающая production-сборка этапа 1 прошла успешно и развёрнута на VPS; публичная страница отвечает 200. Следующий этап — пять комнат и push-to-talk.

Готовность: 5–10 участников проводят звонок по одной ссылке, интерфейс остаётся понятным и стабильным.

### Этап 2 — комнаты и управление звуком

Статус: **реализован, ожидает общей ручной проверки**.

26.08.2026: реализованы и развёрнуты пять фиксированных комнат `Room 1`–`Room 5`: выбор перед входом и переход по прямым ссылкам. API выдаёт токены только для этих пяти ID. Для обычного микрофона включены стандартные browser-ограничения WebRTC: шумоподавление, эхоподавление и автоматическая регулировка усиления; шумоподавление можно включать и выключать в верхней панели. По решению пользователя режим рации убран: `Space` переключает микрофон, пока окно браузера активно. На плитке видны красные значки выключенных камеры и микрофона, а при речи рамка подсвечивается зелёным.

Состав: пять предсозданных комнат, экран выбора и переключение между ними, обычный микрофон с переключением по `Space`, отображение состояний камеры/микрофона и индикатор речи. Шумоподавление, эхоподавление и автоматическая регулировка усиления через стандартные WebRTC-ограничения браузера, с переключателем шумоподавления в верхней панели.

Готовность: пользователь может войти в любую из пяти комнат по выбору или прямой ссылке, корректно вернуться к выбору комнат и управлять звуком.

### Этап 3 — экран и чат

Статус: **прототип реализован и развёрнут, ожидает общей ручной проверки**.

26.08.2026: добавлены демонстрация экрана и чат. Перед началом демонстрации клиент резервирует право на показ у API комнаты, поэтому второй участник получает отказ, пока первый не остановит показ. При активном экране он занимает главную сцену, а камеры остаются в ленте; камера ведущего не дублируется в этой ленте. При 6–9 участниках лента использует две колонки. Вертикальный разделитель между главной сценой и лентой можно перетаскивать мышью на десктопе. В увеличенном виде камеры используется `object-fit: contain`, поэтому картинка целиком помещается в узкую область без обрезания.

Чат сохраняется на VPS в отдельном Docker volume. Data-канал LiveKit используется только как сигнал немедленно перечитать авторитетное состояние с API: содержимое сообщения, удаления и реакции клиентам больше не доверяются. При входе подгружается история комнаты за последние 24 часа; сервер удаляет сообщения старше 24 часов раз в час. В нём нет учётных записей, редактирования или постоянного архива.

26.08.2026: чат вынесен в отдельную регулируемую правую колонку. Его открывает круглая иконка справа внизу; если чат закрыт, новые сообщения увеличивают счётчик и запускают мягкое мигание иконки. Поддерживается вставка PNG/JPEG/WebP/GIF из буфера обмена до 5 МБ: PNG/JPEG/WebP перед отправкой перекодируются в WebP (качество 82%, максимум 1600 px по большей стороне), GIF не перекодируются для сохранения анимации. Файл хранится в persistent volume вместе с историей и удаляется при очистке старого сообщения. На плитке каждого удалённого участника есть локальный регулятор громкости; настройка не передаётся в комнату.

26.08.2026: добавлена диагностика отключений: клиент отправляет в журнал приложения технические события `joined`, `reconnecting`, `reconnected`, `disconnected`, `browser-offline`, `browser-online`, ошибки устройств и смену качества собственного соединения. Записываются комната, анонимизированный ID участника и короткая причина; содержимое чата и медиа не записываются. Журнал контейнера приложения хранится с ротацией: максимум 3 файла по 10 МБ.

26.08.2026: плитка участника — интерактивный `div`, а не кнопка: это исключает недопустимое вложение кнопки изменения имени внутрь кнопки плитки и связанное с ним автоматическое исправление DOM браузером. Локальная камера зеркалится стилем только для реальной локальной плитки, не для тестовых копий.

26.08.2026: камера и микрофон автоматически включаются при входе; пользовательский выбор их состояния не сохраняется между сессиями. Камера не получает фиксированных constraints, поскольку это вызывало тайм-аут на части устройств.

26.08.2026: имя на экране входа восстанавливается как подсказка по хешу клиентского IP через Caddy. Запись обновляется при входе и смене имени, хранится в отдельном JSON-файле до 30 суток и не содержит исходный IP. Это не учётная запись: при общем внешнем IP подсказка может относиться к другому человеку, а смена IP сбрасывает совпадение.

26.08.2026: добавлен скрипт `scripts/backup-production.sh`: архивирует только продакшен-конфигурацию и том данных чата, оставляет три последние копии. В `docs/OPERATIONS.md` описано безопасное обновление LiveKit с резервной копией и возможностью отката; обновление LiveKit нужно проводить вне активных звонков.

26.08.2026, этап 4: ссылка с `?room=room-N` автоматически подключает пользователя, если найдено имя для его IP-хеша. В верхней панели появился индикатор качества собственного канала, а на плитках других участников — их оценка качества, полученная через LiveKit. Внизу есть кнопка «Звук» для выбора устройства вывода; если браузер не поддерживает переключение, используется системное устройство. Свои сообщения, созданные в текущем подключении, можно удалить через подтверждение; сервер дополнительно проверяет технический ID автора и удаляет приложенную картинку, а удаление сразу передаётся подключённым участникам. Экспериментальное размытие фона временно убрано из-за нестабильного качества результата.

26.08.2026: кнопка «Звук» расположена слева от стандартных кнопок микрофона/камеры и оформлена как их выпадающий контрол. Для стандартного выхода показывается системное браузерное имя (обычно `Default - …`). Зеркалирование локальной камеры выполняется без масштабирования: это исключает периодически возникавшую справа дублирующуюся полосу.

26.08.2026: сообщения об ошибках устройств и демонстрации в комнате автоматически скрываются через 5 секунд. Зеркалирование локального видео выполняется через `scaleX(-1)` без масштабирования; вариант с `rotateY` несовместим с текущим рендером LiveKit. Дублирующийся фрагмент иногда возникает в Chromium при инициализации зеркального видео и исчезает после перезагрузки; стандартного браузерного API для надёжного распознавания такого визуального артефакта нет.

31.08.2026: имя участника должно содержать 2–32 символа; это правило проверяется в браузере, API и при загрузке сохранённых имён. Поэтому старое однобуквенное имя не вызывает автоподключение. Плитка отображает видео только при активной камере участника (`isCameraEnabled`), что исключает локальный стоп-кадр после её выключения. Переключатель шумоподавления также меняет эхоподавление и автоматическую регулировку усиления и передаёт эти значения в настройки будущего захвата микрофона.

31.08.2026: индивидуальная громкость удалённого участника хранится в памяти текущей вкладки по его техническому ID, поэтому не сбрасывается при переключении между сеткой и увеличенной плиткой.

31.08.2026: состояние собственной камеры сохраняется в `localStorage` браузера. При следующем входе на том же устройстве камера включается или остаётся выключенной в соответствии с последним ручным выбором; настройка не отправляется на сервер.

31.08.2026: добавлена резервная синхронизация состояния камеры по `isCameraEnabled` с задержкой 1,2 с. Она покрывает браузеры, в которых стандартный контрол камеры не генерирует ожидаемое событие публикации/снятия публикации трека.

31.08.2026: автоподключение по прямой ссылке запускается только для имени, восстановленного по IP-хешу. Вновь введённое имя, даже из двух и более символов, требует явного нажатия кнопки входа.

26.08.2026: отображаемые имена шести комнат изменены на пользовательские; неизменяемые технические ID ссылок остаются `room-1`…`room-6`.

Состав: одна демонстрация экрана на комнату, экран на крупной сцене, камеры в ленте, временный чат в реальном времени.

Готовность: участник делится экраном, второй не может запустить параллельную демонстрацию, чат получают все подключённые пользователи.

### Этап 4 — эксплуатационная готовность

Состав: ссылки со случайными идентификаторами, не более 5 активных комнат, автозакрытие пустых комнат, лимиты API, короткие токены, мобильный UX, логирование и мониторинг, нагрузочные и внешнесетевые проверки, деплой на VPS.

Готовность: сервис развёрнут на VPS с HTTPS/TURN, проверен из разных сетей и имеет инструкции эксплуатации.

## Текущая структура

```text
.
├── src/                 # React-клиент
├── server/              # Express API
├── livekit.yaml         # настройки локального LiveKit
├── docker-compose.yml   # локальная инфраструктура
├── docker-compose.production.yml # запуск на VPS
├── deploy/              # Caddy и обновление IP-сертификата для VPS
├── Dockerfile           # сборка единого web/API контейнера
├── README.md            # запуск для разработчика
└── docs/PROJECT_CONTEXT.md
```

## Безопасность

- `LIVEKIT_API_SECRET` хранится только в окружении приложения. Нельзя добавлять рабочий секрет в React-клиент, Git или URL. Текущий ключ — учебный, только для локального этапа 0; до внешнего развёртывания его заменить случайным значением не короче 32 символов и перенести в `.env`.
- Токен выдается на конкретную комнату, участника и короткое время.
- 02.09.2026: после входа API выдаёт отдельный HMAC-подписанный токен приложения на 12 часов. Все операции участника — чат, реакции, удаление, телеметрия, смена сохранённого имени, демонстрация и режим Кенку — сверяются с этим токеном; `identity` из тела запроса не считается доказательством личности.
- 02.09.2026: введены ограничения частоты запросов, 500 сообщений на комнату, 100 МБ картинок на комнату и 500 МБ суммарно. Формат изображения проверяется по сигнатуре; GIF ограничен 1 МБ. `.dockerignore` исключает секреты и локальные данные из Docker build context.
- 02.09.2026: отображаемое имя автора нового сообщения сервер получает из текущего участника LiveKit, а не из переданного браузером поля. Production-контейнер приложения имеет HTTP healthcheck `/api/health`.
- На self-hosted LiveKit не полагаться на отзыв токена сервером: при дальнейшей реализации выдавать короткие токены и не перевыпускать их удалённому участнику.
- До выхода за локальную сеть обязательны HTTPS и TURN.

## Внешнее развёртывание

02.09.2026: VPS развёрнут: Ubuntu 24.04, Docker, production Compose, Caddy, LiveKit и приложение. HTTPS работает с краткоживущим публичным IP-сертификатом Let’s Encrypt. Исправлен порядок маршрутов Caddy: ACME HTTP-01 больше не перенаправляется на приложение. Расписание `/etc/cron.d/call-app-cert-renewal` запускает `deploy/renew-ip-certificate.sh` в 03:17 и 15:17 UTC без случайной задержки Certbot и пишет журнал в `/var/log/call-app-cert-renewal.log`. Caddy использует IP как `default_sni`, поскольку браузеры обычно не отправляют SNI при соединении с IP-адресом.

Для доступа к этому VPS создан отдельный локальный deploy-ключ в `.keys/call-app-deploy`; каталог исключён из Git. На VPS открыт UFW только для SSH и нужных портов приложения; UDP-буфер ядра повышен до 7.5 МБ для LiveKit.

## Текущие ограничения этапа 0

- комната жёстко задана как `prototype-room`;
- нет регистрации, ссылок и хранилища;
- нет лимита пяти комнат, чата, рации и screen share;
- для локального доступа с другого устройства IP компьютера задаётся в `.env`; текущий адрес привязан к данной Wi-Fi сети и при смене сети его надо обновить;
- локальный Wi-Fi звонок использует `https://call.lan:8443` и `wss://call.lan:8444`; на каждом ноутбуке `call.lan` должен быть привязан к IP сервера через файл `hosts`. Caddy хранит свою CA в `.caddy-data`, исключённой из Git;
- Docker Desktop и WSL 2 установлены и запускают проект; Node.js на хост-системе не нужен, поскольку сборка выполняется в Docker.

## Следующие действия

31.08.2026: в чате добавлены реакции на сообщения: набор из 24 эмодзи, счётчик и выделение собственной реакции. Реакции сохраняются вместе с сообщением на срок его жизни (до 24 часов) и мгновенно передаются подключённым участникам по data-каналу LiveKit.

31.08.2026: включённость камеры и микрофона сохраняется локально в браузере. При следующем подключении приложение использует последнее выбранное пользователем состояние; это не передаётся на сервер и не влияет на других участников.

31.08.2026: уровни громкости удалённых участников сохраняются локально по отображаемому имени. При повторном входе участник с тем же именем получает ранее установленную громкость; смена имени создаёт новую запись.

31.08.2026: добавлен «Режим Кенку» для одного участника комнаты. Он отключает обработку речи (шумоподавление, эхоподавление и автогромкость), принудительно пересоздаёт аудиотрек и публикует его в Opus 128 кбит/с со стерео; временно резервируется API комнаты. Второму участнику включение недоступно, пока первый не выключит режим или не истечёт защита после аварийного выхода.

31.08.2026: «Режим Кенку» запоминает состояние шумодава до включения и восстанавливает его после выключения.

02.09.2026: RNNoise/WASM (Apache-2.0) изолированно проверяется в «Комнате отдыха в ярости». Обработка переведена с устаревшего `ScriptProcessor` на `AudioWorklet + Worker`: realtime-поток только собирает и воспроизводит 480-сэмпловые кадры, а тяжёлый WASM не блокирует интерфейс и Web Audio callback. Между ними оставлен буфер 20 мс, кадры после прогрева переиспользуются. Нормализованный Web Audio переводится в ожидаемую RNNoise амплитуду 16-битного PCM и обратно. После успешного подключения RNNoise на исходном треке отключаются браузерные `noiseSuppression` и `autoGainControl`, но сохраняется `echoCancellation`; это делается без пересоздания микрофона. Фильтр включается только при 48 кГц; при другой частоте или ошибке остаётся штатный WebRTC-шумодав браузера. «Режим Кенку» отключает обработку речи.

02.09.2026: исправлена смена микрофона при активном RNNoise. LiveKit вызывает `restart()` процессора без нового `AudioContext`; процессор теперь сохраняет контекст и не пересоздаёт Worker/WASM, а подключает новый микрофон к существующему AudioWorklet. Успешная смена устройства и ошибки браузера записываются отдельными событиями телеметрии.

02.09.2026: блокировки демонстрации и режима Кенку переведены с двухчасового тайм-аута на двухминутную аренду. Клиент продлевает её раз в минуту, а сервер проверяет фактическое присутствие владельца в LiveKit. Переключение режима Кенку откатывает локальные настройки при частичной ошибке.

02.09.2026: production build теперь обязательно запускает TypeScript-проверку клиента и сервера до Vite. Удалено повторное переключение микрофона на `default` сразу после входа: устройство уже выбирается в параметрах первоначального захвата.

04.09.2026: установлено, что мерцание удалённой камеры воспроизводится только в Firefox и всегда на пятом видео независимо от участника. Изменение `adaptiveStream` оказалось ложным направлением и полностью отменено. Проверка с отключённым для Firefox `singlePeerConnection` также не устранила дефект и была отменена. Для удалённых камер в Firefox добавлен точечный обход известной проблемы отрисовки нескольких WebRTC-видео LiveKit в CSS Grid: полноразмерный исходный `<video>` остаётся подключённым к LiveKit и участвует в `adaptiveStream`, а видимый кадр выводится через `<canvas>`. Остальные браузеры используют обычный `<video>`.
04.09.2026: повторяющийся артефакт с дублирующей полосой локального видео связан с отрицательным CSS-масштабированием в GPU-композиторе. CSS-зеркалирование локальной камеры удалено: локальный кадр теперь зеркально рисуется через `<canvas>`, а исходный `<video>` остаётся полноразмерным и невидимым. Первое подключение микрофона семантически закреплено за системным `default`; внутренние перезапуски при смене шумодава или режима Кенку сохраняют выбранное устройство. В LiveKit проверено, что у каждого участника публикуется ровно один аудиотрек; двойная зелёная отметка могла появляться из-за англоязычной проверки метки `Default` в компоненте LiveKit при локализованном названии устройства, для неё добавлена визуальная дедупликация.
11.09.2026: дублирующая полоса воспроизвелась и при зеркалировании отрицательной матрицей непосредственно во время `drawImage`. Локальный canvas переведён на software-backed 2D-контекст, кадр рисуется без преобразования, а зеркалирование применяется только к готовому canvas-элементу. Исходный live-video остаётся невидимым и не трансформируется.

31.08.2026: скрытая админ-панель открывается пятью быстрыми кликами по названию комнаты и требует PIN из переменной окружения VPS `ADMIN_PIN`. Она показывает технические подключения комнаты и позволяет принудительно отключить выбранное. Сервер ограничивает неверные попытки: после пяти — блокировка на 15 минут для сети.

1. Перезапустить `docker compose up -d` после изменения `.env`.
2. Подтвердить звонок между двумя браузерами на компьютере через `localhost`.
3. Зафиксировать результат теста в этом файле.
4. Протестировать этап 1 с двумя и более участниками; затем добавить отображение участников с выключенной камерой и явные ошибки доступа к устройствам.
### 11.09.2026 — двухступенчатая отрисовка локальной камеры без CSS transform

- Повторяющаяся вертикальная полоса на правом краю локального превью пережила прямой `<video>`, зеркальный `drawImage` и зеркалирование готового canvas через CSS.
- Для локальной камеры кадр теперь сначала без преобразований копируется в отдельный буферный canvas, а затем зеркалится во второй, видимый canvas.
- На видимом элементе больше нет `transform: scaleX(-1)`, а зеркальная матрица никогда не применяется напрямую к живой MediaStream-видеотекстуре. Это обход для артефакта Chromium/видеодрайвера, при котором край текстуры заворачивается полосой на противоположную сторону.
### 11.09.2026 — RNNoise включён в комнатах 1–5

- Наш локальный RNNoise теперь доступен во всех комнатах, кроме `room-6` («Зеленая дверь в белой стене»).
- В шестой комнате переключатель шумодава продолжает управлять только встроенными средствами браузера (`noiseSuppression`, `echoCancellation`, `autoGainControl`).
- В комнатах 1–5 после фоновой готовности и подключения процессора подпись переключателя получает `(Р)`.
### 11.09.2026 — качественный локальный рендер и сохранение выбранного микрофона

- Двухступенчатый 2D canvas для локальной камеры оказался слишком тяжёлым и ухудшал плавность/качество превью; он заменён одним WebGL canvas.
- Зеркалирование выполняется координатами текстуры за один проход, без CSS-transform. Для краёв текстуры используется `CLAMP_TO_EDGE`, чтобы не допустить повторения противоположного края полосой.
- Выбранный пользователем микрофон сохраняется в `localStorage` под ключом `call-app.microphone-device-id` и применяется при следующем подключении.
- `default` остаётся первоначальным выбором, но больше не перезаписывает вручную выбранное устройство после публикации трека или перезапуска шумодава.
### 11.09.2026 — строгое восстановление сохранённого микрофона

- События подтвердили сохранение конкретного `audioinput`, но строковый `deviceId` при новом `getUserMedia` трактовался браузером как предпочтение и мог уступить системному устройству.
- Для вручную сохранённого ID при следующем подключении теперь передаётся ограничение `{ exact: deviceId }`; для `default` сохраняется системная семантика.
### 11.09.2026 — переключение шумодава без перезапуска микрофона

- При обычном включении/выключении шумоподавления браузерные `noiseSuppression`, `echoCancellation` и `autoGainControl` теперь меняются через `MediaStreamTrack.applyConstraints()` на действующем микрофонном треке.
- Микрофон больше не закрывается и не публикуется заново при каждом переключении, поэтому пауза в 1–2 секунды должна исчезнуть.
- Полный `setMicrophoneEnabled(false/true)` сохранён как fallback для браузеров и устройств, которые отклоняют изменение ограничений на лету.
- В fallback вручную выбранный микрофон тоже открывается со строгим `{ exact: deviceId }`, чтобы не откатываться на системное устройство.
### 11.09.2026 — RNNoise больше не обрезает начало речи при underrun

- AudioWorklet раньше заполнял выход нулями, пока не накоплены два обработанных RNNoise-кадра, и снова переходил к нулям при кратком опустошении очереди Worker.
- Теперь каждый realtime-блок сначала содержит исходный сигнал, а доступные обработанные семплы RNNoise перезаписывают его.
- В нормальном режиме публикуется обработанный звук; во время первых ~20 мс прогрева или краткой задержки Worker временно проходит исходный звук вместо полной тишины. Это сохраняет начало фразы.
### 11.09.2026 — выбранный микрофон сохраняется при повторном входе в той же вкладке

- Ранее новый ID записывался в `localStorage`, но корневой `App` держал первоначальный `default` в React state до полного перезапуска страницы.
- `Conference` теперь передаёт каждое подтверждённое изменение `audioinput` в корневой компонент; `App` хранит актуальный ID в ref.
- После выхода в список комнат и повторного входа в этой же вкладке новый `LiveKitRoom` получает последнее выбранное устройство со строгим `exact`.
### 11.09.2026 — единый анонимный профиль браузера

- Сервер выдаёт случайную `HttpOnly`, `Secure`, `SameSite=Lax` cookie `call_app_profile` сроком на год. Имя теперь хранится по хешу этого профиля, а не по IP.
- При первом обращении существующее имя по IP автоматически копируется в новый профиль, поэтому переход не требует повторного ввода имени.
- В LiveKit-токен добавляется публичный необратимый идентификатор профиля `call.profile`; секрет cookie в комнату не передаётся.
- Индивидуальная громкость удалённого участника теперь привязана к `call.profile`, поэтому сохраняется после смены его имени и переподключения. Для старых участников/значений остаётся fallback по имени.
- Локальные настройки сведены в `localStorage` `call-app.browser-profile-v1`: включение камеры, микрофона, общего звука и шумодава; выбранные камера, микрофон и устройство вывода; индивидуальные громкости.
- Старые разрозненные ключи автоматически мигрируются. Режим Кенку намеренно не сохраняется, поскольку его серверная блокировка эксклюзивна и должна запрашиваться заново.
- Профиль относится к конкретному браузеру и origin. Инкогнито, другой браузер/устройство или очистка cookie/localStorage создают отдельный профиль — это ожидаемо без регистрации.
### 11.09.2026 — сохранённый выключенный микрофон и одиночный запуск RNNoise

- При `audio=false` сохранённый `deviceId` раньше не попадал в `RoomOptions`; включение микрофона после загрузки использовало системный `default`. Теперь `audioCaptureDefaults` всегда содержит сохранённое устройство и параметры обработки, независимо от начального состояния микрофона.
- Аналогично сохранённая камера записывается в `videoCaptureDefaults`, даже если при входе она выключена.
- RNNoise мог одновременно запускаться из эффекта состояния и события `LocalTrackPublished`. Второй запуск повторно загружал WASM/Worker и мог задержать рабочий звук примерно на 10 секунд.
- Все параллельные запросы запуска теперь используют один `rnnoiseStartPromise`; остановка ожидает незавершённый запуск и затем гарантированно снимает процессор.
# RNNoise test-room isolation (2026-09-11)

- Custom RNNoise is enabled only in `room-5` (`Комната отдыха в ярости`) after the affected headset itself was found to have become unreliable when discharged and switched to a wired connection.
- Rooms 1–4 and 6 use browser-native `noiseSuppression`, `echoCancellation`, and `autoGainControl` through the regular `Шумодав` toggle.
- Room 5 retains the single-flight startup guard and dry-audio fallback during Worker warm-up, but RNNoise should still be treated as experimental until output-signal monitoring is implemented.
- The RNNoise implementation remains in the source tree for a later fail-open redesign: the processed stream must be checked for live output before it replaces the already-published microphone track.

# Reaction details (2026-09-11)

- New chat reactions store the participant display name and exact reaction timestamp alongside the LiveKit identity.
- Hovering or keyboard-focusing a reaction shows a compact tooltip with the last ten reactions in chronological order. If the total is greater than ten, the tooltip ends with an ellipsis while the reaction counter remains complete.
- Legacy reactions are accepted and migrated lazily; because their original timestamps were never stored, they use the parent message timestamp as a compatibility fallback.
- Reaction details are rendered once at the left edge of the complete reaction group rather than centered on the hovered button, preventing the tooltip from escaping past the chat panel's right edge.

# Stable LiveKit room options (2026-09-11)

- `LiveKitRoom` creation options are memoized for the lifetime of a connection and rebuilt only for a new connection token.
- This is required because the LiveKit React hook serializes `options` and creates a new `Room` whenever that value changes. A device ref updated by `ActiveDeviceChanged` could otherwise be observed on the next mute-state render, recreating the whole call when the microphone was turned off.
- Current mute and device changes continue to operate directly on the existing `LocalParticipant`; the frozen defaults are only for initial/late track creation.
- Camera and microphone enabled preferences are written synchronously in their event callbacks rather than a later React effect, so an immediate hard refresh cannot race the profile save.

# Local camera stripe: 2D rendering (2026-09-16)

- The local mirrored preview no longer uploads camera frames as WebGL textures. Some camera/driver combinations expose padded coded-frame columns during WebGL video uploads, producing a persistent duplicated strip along the right edge.
- `CanvasVideo` now uses Canvas 2D for both local and Firefox remote rendering. Local mirroring is performed with a per-frame 2D transform, and the full visible frame is cleared and redrawn each time.

# Native camera capture mode for edge stripes (2026-09-16)

- The attempted outgoing canvas processor was removed because it did not remove the edge artifact and made video less smooth by adding a decode/draw/encode stage.
- Mirroring only moves the affected columns from the source frame's left edge to the local preview's right edge; other participants see the original left-edge defect. LiveKit reports the published camera as 1280x720 VP8, so this happens before room layout rendering.
- Camera capture now requests 1280x720 at 30 fps as an ideal native mode with `resizeMode: none`. Values are deliberately not `exact`: unsupported cameras may choose another native format instead of failing to start. No per-frame processing is used. The camera stays at 30 fps for a smooth local preview while the existing LiveKit publishing limit remains independent.

# Verified Kenku mode and shared button state (2026-09-17)

- LiveKit logs showed that Firefox published a stereo track for Kenku mode while still reporting browser noise suppression, echo cancellation, and automatic gain control. The old button therefore claimed the mode was active even when speech processing remained enabled.
- Kenku mode now requests all three speech processors with strict `{ exact: false }` constraints, verifies the effective `MediaStreamTrack.getSettings()` values after the microphone restart, and rolls back the mode and its server lock if the browser leaves any processor enabled.
- The button remains in a transitional `включается…`/`выключается…` state until capture configuration actually succeeds. Effective settings are recorded as `music-mode-settings` telemetry without audio data.
- The exclusive server lock now exposes authenticated room status. Other participants see `Режим Кенку: включён у <имя>` and cannot claim it until the owner switches it off or the lease expires.

# Chat scroll anchoring (2026-09-17)

- The chat no longer scrolls to the bottom merely because the ten-second history refresh returned a new array or because reactions changed.
- Opening the panel and sending an own message still force the latest message into view. A genuinely new remote message is followed only while the reader is within 64 pixels of the bottom; manually scrolling upward disables following until the bottom is reached again.
- Late image loading keeps the bottom anchored only when the reader was already following the bottom, so image layout changes cannot pull someone away from older messages.

# Participant-volume regression coverage (2026-09-17)

- Per-participant volume is stored by `profile:<public profile id>`. That key is 40 characters long; an obsolete 32-character guard silently discarded it and made the slider return to 100% after a reload.
- Volume-key validation now uses one shared 128-character limit for both writing and loading. Existing name-based values remain valid and are migrated to the profile key when the participant profile becomes available.
- `npm run check`, which is also executed by every production Docker build, now runs regression tests covering profile-key persistence, 0%/100% values, and malformed stored data before building the client and server.

# Experimental RNNoise disabled in production (2026-09-17)

- RNNoise remained too aggressive for quiet speech even after VAD-dependent dry/wet mixing: some voices were classified as confident noise and disappeared.
- `EXPERIMENTAL_RNNOISE_ENABLED` is now `false`; all six rooms use the browser WebRTC processing chain (`noiseSuppression`, `echoCancellation`, and `autoGainControl`).
- The RNNoise worker, 44.1-to-48-kHz conversion, diagnostics, and mixing experiments remain in the source tree for a future local A/B test harness, but are not loaded or attached in production rooms.

# DeepFilterNet room-5 experiment replaces RNNoise (2026-09-17)

- RNNoise has now been removed completely from runtime dependencies and source code. Its historical notes above are retained only to explain earlier decisions.
- `deepfilternet3-noise-filter` 1.3.0 (MIT OR Apache-2.0) provides the LiveKit `TrackProcessor`. Its 48 kHz WASM runtime and DeepFilterNet3 model are self-hosted under `/deepfilternet/v3/`; no third-party CDN is needed by clients.
- The experimental processor is available only in `room-5` (`Комната отдыха в ярости`). Other rooms continue to use browser-native `noiseSuppression`, `echoCancellation`, and `autoGainControl`.
- The model is downloaded and compiled once in the background after joining room 5. Concurrent preparation calls share one promise, and the package is loaded through a dynamic import so users in other rooms do not download its JavaScript.
- Suppression is intentionally capped at a conservative 30 dB. Browser noise suppression is disabled while DeepFilterNet is active, while echo cancellation and automatic gain control stay enabled.
- If model download, WASM compilation, or processor attachment fails, capture constraints are restored to the browser-native processing chain and the button shows `Шумодав (браузер)`.
- Turning suppression off bypasses the already-attached processor rather than destroying and reloading the model. Kenku mode also bypasses DeepFilterNet and retains its strict raw/stereo capture configuration.

# Camera duplicated-edge full-frame workaround (2026-09-18)

- A new screenshot confirmed that the recurring right-hand bands in the mirrored local preview are copies of the source frame's left edge (two repeated finger bands occupying about 8% of the width), not extra DOM/video tiles.
- The temporary 8.5% source-edge crop was rejected and removed: hiding valid image content is not an acceptable fix.
- Windows Chromium now starts the camera normally and then asks the browser capture stack to resample the complete frame to 80% dimensions with `crop-and-scale` (for the observed 1280x720 source this is 1024x576). The target is calculated from the source's exact reduced aspect ratio, so 16:9, 4:3, and other cameras all retain their complete field of view; the deliberately non-native output size forces a tightly packed browser-owned buffer instead of forwarding the camera driver's malformed edge columns.
- This uses `MediaStreamTrack.applyConstraints()` on the already-published track: no call reconnect, no JS per-frame canvas/processor, and no additional encode/decode stage. A rejected constraint is fail-open and leaves the original camera track running.
- Effective before/after dimensions and any rejected constraint are recorded as `camera-buffer-repack` telemetry. The workaround is reapplied when Chromium creates a new camera track or the input device changes.
