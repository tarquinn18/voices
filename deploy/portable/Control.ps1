param([ValidateSet('Start','Stop','Status')][string]$Action = 'Start')
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Invoke-Docker {
    param([string[]]$Arguments)
    & docker @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Docker завершился с ошибкой ($LASTEXITCODE): $($Arguments -join ' ')" }
}
function New-Secret {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return ([BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
}
function Get-DockerProbe([string[]]$Arguments) {
    # Windows PowerShell 5.1 treats native stderr as an error even for expected probes.
    $ErrorActionPreference = 'Continue'
    $output = & docker @Arguments 2>$null
    return @{ Code=$LASTEXITCODE; Output=$output }
}
function Test-PublicIPv4([string]$Value) {
    if ($Value -notmatch '^(\d{1,3}\.){3}\d{1,3}$') { return $false }
    $parts = @($Value.Split('.') | ForEach-Object { [int]$_ })
    if (@($parts | Where-Object { $_ -gt 255 }).Count) { return $false }
    if ($parts[0] -in @(0,10,127) -or $parts[0] -ge 224) { return $false }
    if ($parts[0] -eq 169 -and $parts[1] -eq 254) { return $false }
    if ($parts[0] -eq 172 -and $parts[1] -ge 16 -and $parts[1] -le 31) { return $false }
    if ($parts[0] -eq 192 -and $parts[1] -eq 168) { return $false }
    if ($parts[0] -eq 100 -and $parts[1] -ge 64 -and $parts[1] -le 127) { return $false }
    return $true
}
try {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        throw 'Установите Docker Desktop с docker.com, запустите его и повторите запуск. Нужны Linux containers.'
    }
    $probe = Get-DockerProbe -Arguments @('info','--format','{{.OSType}}')
    if ($probe.Code -ne 0 -and $Action -eq 'Start') {
        $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
        if (Test-Path -LiteralPath $desktop) { Start-Process -FilePath $desktop -WindowStyle Hidden }
        Write-Host 'Ожидаю запуска Docker Desktop (до двух минут)...'
        $deadline = (Get-Date).AddMinutes(2)
        do {
            Start-Sleep -Seconds 3
            $probe = Get-DockerProbe -Arguments @('info','--format','{{.OSType}}')
        } while ($probe.Code -ne 0 -and (Get-Date) -lt $deadline)
    }
    Invoke-Docker -Arguments @('info','--format','{{.OSType}}')
    $engine = & docker info --format '{{.OSType}}'
    if ($engine -ne 'linux') { throw 'Переключите Docker Desktop на Linux containers.' }
    if (-not (Test-Path -LiteralPath '.env')) {
        if ($Action -ne 'Start') { Write-Host 'Сервер ещё не настроен.'; exit 0 }
        Write-Host 'Нужен белый статический IPv4 и проброшенные порты. См. ИНСТРУКЦИЯ.txt.'
        $ip = (Read-Host 'Введите ВНЕШНИЙ IPv4 сервера (не 192.168...)').Trim()
        if (-not (Test-PublicIPv4 $ip)) { throw 'Это не публичный IPv4. Уточните белый IP у провайдера.' }
        $pin = (New-Secret).Substring(0,12)
        @("PUBLIC_IP=$ip", "LIVEKIT_API_KEY=voices_$(New-Secret)", "LIVEKIT_API_SECRET=$(New-Secret)", "ADMIN_PIN=$pin") |
            Set-Content -LiteralPath '.env' -Encoding ASCII
        Write-Host 'Настройки сохранены в .env. Не отправляйте этот файл посторонним.'
    }
    $settings = @{}
    Get-Content -LiteralPath '.env' | ForEach-Object {
        if ($_ -match '^([A-Z_]+)=(.*)$') { $settings[$matches[1]] = $matches[2] }
    }
    if (-not (Test-PublicIPv4 $settings.PUBLIC_IP)) { throw 'Некорректный PUBLIC_IP в .env.' }
    $compose = @('compose','-p','voices-friend','--env-file','.env','-f','compose.yml')
    if ($Action -eq 'Stop') {
        Invoke-Docker -Arguments ($compose + @('stop'))
        Write-Host 'Сервер остановлен. Чат, сертификаты и настройки сохранены. Другие контейнеры не затронуты.'
        exit 0
    }
    if ($Action -eq 'Status') {
        Invoke-Docker -Arguments ($compose + @('ps'))
        Write-Host "Адрес: https://$($settings.PUBLIC_IP)/"
        exit 0
    }
    $running = @(& docker @compose ps --status running --services)
    if ($LASTEXITCODE -ne 0) { throw 'Не удалось проверить работающие контейнеры.' }
    if (@('app','livekit','caddy','certbot') | Where-Object { $_ -notin $running }) {
        # Continue first-time startup or recovery of a stopped/failed service.
    } else {
        Write-Host "Сервер уже работает: https://$($settings.PUBLIC_IP)/. Звонки не прерывались."
        exit 0
    }
    if (-not (Test-Path -LiteralPath 'images.tar')) { throw 'В архиве нет images.tar с готовыми образами. Запросите полный комплект.' }
    $manifest = Get-Content -LiteralPath 'manifest.json' -Raw | ConvertFrom-Json
    $needsLoad = $false
    foreach ($entry in $manifest.images) {
        $probe = Get-DockerProbe -Arguments @('image','inspect','--format','{{.Id}}',$entry.tag)
        if ($probe.Code -ne 0 -or $probe.Output -ne $entry.id) { $needsLoad = $true }
    }
    if ($needsLoad) {
        Write-Host 'Проверяю и загружаю готовые образы. Это займёт несколько минут...'
        if ((Get-FileHash -LiteralPath 'images.tar' -Algorithm SHA256).Hash -ne $manifest.imagesSha256) {
            throw 'images.tar повреждён. Скачайте архив заново.'
        }
        Invoke-Docker -Arguments @('load','--input','images.tar')
    }
    # Check config before starting anything; never print resolved config (contains keys).
    Invoke-Docker -Arguments ($compose + @('config','--quiet'))
    & docker compose -p voices-friend --env-file .env -f compose.yml run --rm --no-deps --entrypoint /bin/sh certbot -c "test -s /etc/letsencrypt/live/$($settings.PUBLIC_IP)/fullchain.pem"
    $hasCertificate = $LASTEXITCODE -eq 0
    if (-not $hasCertificate) {
        Write-Host 'Первый запуск: получаю HTTPS-сертификат. TCP 80 должен быть доступен из интернета.'
        Invoke-Docker -Arguments ($compose + @('-f','bootstrap.yml','up','-d','--no-build','--pull','never','app','livekit','caddy'))
        Invoke-Docker -Arguments ($compose + @('run','--rm','--no-deps','--entrypoint','certbot','certbot','certonly','--webroot','-w','/var/www/certbot','--ip-address',$settings.PUBLIC_IP,'--cert-name',$settings.PUBLIC_IP,'--required-profile','shortlived','--agree-tos','--register-unsafely-without-email','--non-interactive'))
    } else {
        # Renew synchronously after a long shutdown before serving an expired certificate.
        Invoke-Docker -Arguments ($compose + @('-f','bootstrap.yml','up','-d','--no-build','--pull','never','caddy'))
        Invoke-Docker -Arguments ($compose + @('run','--rm','--no-deps','--entrypoint','certbot','certbot','renew','--webroot','-w','/var/www/certbot','--non-interactive','--no-random-sleep-on-renew'))
    }
    Invoke-Docker -Arguments ($compose + @('up','-d','--no-build','--pull','never','--wait','--wait-timeout','90'))
    $url = "https://$($settings.PUBLIC_IP)/"
    Write-Host "Сервер запущен! Адрес для друзей: $url"
    Write-Host 'Проверьте звонок с телефона через МОБИЛЬНЫЙ интернет. Локальный доступ зависит от роутера.'
    Write-Host 'Для остановки используйте Stop.cmd. Не выключайте компьютер и Docker во время звонка.'
} catch {
    Write-Host "ОШИБКА: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host 'Ничего не удалено. Сохраните текст ошибки; после устранения причины повторите Start.cmd.'
    exit 1
}
