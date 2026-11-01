param([string]$OutputRoot = '')
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $project
if (-not $OutputRoot) { $OutputRoot = Join-Path $project 'artifacts\friend-packages' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$package = Join-Path $OutputRoot "Voices-$stamp"
New-Item -ItemType Directory -Path $package -ErrorAction Stop | Out-Null
function Invoke-Docker([string[]]$Arguments) {
    & docker @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Docker failed ($LASTEXITCODE): $($Arguments -join ' ')" }
}
Invoke-Docker -Arguments @('info','--format','{{.OSType}}')
Invoke-Docker -Arguments @('build','--tag','voices-app:portable','.')
$tags = @('voices-app:portable','livekit/livekit-server:v1.9','caddy:2.10-alpine','certbot/certbot:v5.4.0')
foreach ($tag in $tags | Select-Object -Skip 1) { Invoke-Docker -Arguments @('pull',$tag) }
$images = @()
foreach ($tag in $tags) {
    $info = (& docker image inspect $tag | ConvertFrom-Json)[0]
    if ($LASTEXITCODE -ne 0) { throw "Cannot inspect $tag" }
    if ($info.Os -ne 'linux' -or $info.Architecture -ne 'amd64') { throw "Expected linux/amd64 image: $tag" }
    $images += [pscustomobject]@{ tag=$tag; id=$info.Id; sizeBytes=$info.Size }
}
# Copy only an explicit allowlist. Never include .env, host certificates or volumes.
$instruction = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'portable') -Filter '*.txt'
if (@($instruction).Count -ne 1) { throw 'Expected exactly one instruction text file.' }
$files = @('compose.yml','Caddyfile','Control.ps1','Start.cmd','Stop.cmd','Status.cmd',$instruction.Name)
$utf8bom = New-Object System.Text.UTF8Encoding($true)
$utf8 = New-Object System.Text.UTF8Encoding($false)
foreach ($file in $files) {
    $source = Join-Path $PSScriptRoot "portable\$file"
    $target = Join-Path $package $file
    $content = [IO.File]::ReadAllText($source)
    # Windows PowerShell 5.1 needs a BOM to read Cyrillic literals correctly.
    if ($file.EndsWith('.ps1')) {
        [IO.File]::WriteAllText($target, ($content -replace '\r?\n', "`r`n"), $utf8bom)
    } else {
        if ($file.EndsWith('.cmd')) { $content = $content -replace '\r?\n', "`r`n" }
        [IO.File]::WriteAllText($target, $content, $utf8)
    }
}
foreach ($file in @('home-caddy.sh','home-renew.sh','Caddyfile.acme')) {
    $content = [IO.File]::ReadAllText((Join-Path $PSScriptRoot $file)) -replace '\r\n', "`n"
    [IO.File]::WriteAllText((Join-Path $package $file), $content, $utf8)
}
Copy-Item -LiteralPath (Join-Path $project 'docker-compose.home-bootstrap.yml') -Destination (Join-Path $package 'bootstrap.yml')
Invoke-Docker -Arguments (@('save','--output',(Join-Path $package 'images.tar')) + $tags)
$archiveBytes = (Get-Item -LiteralPath (Join-Path $package 'images.tar')).Length
$manifest = [ordered]@{
    builtAtUtc = [DateTime]::UtcNow.ToString('o')
    platform = 'linux/amd64'
    images = $images
    imageSizeBytesSum = ($images | Measure-Object sizeBytes -Sum).Sum
    imagesTarBytes = $archiveBytes
    imagesSha256 = (Get-FileHash -LiteralPath (Join-Path $package 'images.tar') -Algorithm SHA256).Hash
    recommendedFreeDiskGB = 20
}
[IO.File]::WriteAllText((Join-Path $package 'manifest.json'), ($manifest | ConvertTo-Json -Depth 5), $utf8)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = "$package.zip"
[IO.Compression.ZipFile]::CreateFromDirectory($package, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
[pscustomobject]@{ Zip=$zip; ZipBytes=(Get-Item -LiteralPath $zip).Length; ImagesTarBytes=$archiveBytes; ImagesSizeSum=$manifest.imageSizeBytesSum } | Format-List
