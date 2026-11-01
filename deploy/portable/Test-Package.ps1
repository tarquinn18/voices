param([Parameter(Mandatory=$true)][string]$PackagePath)
$ErrorActionPreference = 'Stop'
$PackagePath = (Resolve-Path -LiteralPath $PackagePath).Path
$scriptPath = Join-Path $PackagePath 'Control.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$null, [ref]$errors)
if ($errors) { throw ($errors | Out-String) }
$bytes = [IO.File]::ReadAllBytes($scriptPath)
if ($bytes[0] -ne 239 -or $bytes[1] -ne 187 -or $bytes[2] -ne 191) { throw 'Windows PowerShell script needs UTF-8 BOM.' }
$functions = $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]}, $false)
foreach ($definition in $functions) { . ([scriptblock]::Create($definition.Extent.Text)) }
foreach ($invalid in @('127.0.0.1','10.1.2.3','192.168.1.2','172.16.0.1','100.64.0.1','1.2.3.999','1.2.3.4;whoami','example.org','')) {
    if (Test-PublicIPv4 $invalid) { throw "Accepted invalid address: $invalid" }
}
if (-not (Test-PublicIPv4 '203.0.113.10')) { throw 'IPv4 parser failed.' }
$secret = New-Secret
if ($secret -notmatch '^[a-f0-9]{64}$' -or $secret -eq (New-Secret)) { throw 'Random secret generator failed.' }
$probe = Get-DockerProbe -Arguments @('image','inspect','voices-package-nonexistent-probe:missing')
if ($probe.Code -eq 0) { throw 'Missing-image probe unexpectedly succeeded.' }
$manifest = Get-Content -LiteralPath (Join-Path $PackagePath 'manifest.json') -Raw | ConvertFrom-Json
if ($manifest.images.Count -ne 4) { throw 'Expected four images.' }
if ((Get-FileHash -LiteralPath (Join-Path $PackagePath 'images.tar')).Hash -ne $manifest.imagesSha256) { throw 'Export checksum mismatch.' }
foreach ($entry in $manifest.images) {
    Invoke-Docker -Arguments @('image','inspect','--format','{{.Os}}/{{.Architecture}}',$entry.tag)
}
foreach ($forbidden in @('.env','.env.home','.keys','data','artifacts','home-local-root.crt')) {
    if (Test-Path -LiteralPath (Join-Path $PackagePath $forbidden)) { throw "Private file in package: $forbidden" }
}
$env:PUBLIC_IP = '203.0.113.10'
$env:LIVEKIT_API_KEY = 'package_smoke_test'
$env:LIVEKIT_API_SECRET = 'test-only-not-a-production-secret-1234567890'
$env:ADMIN_PIN = '123456'
Invoke-Docker -Arguments @('compose','-p','voices-package-check','-f',(Join-Path $PackagePath 'compose.yml'),'config','--quiet')
Invoke-Docker -Arguments @('compose','-p','voices-package-check','-f',(Join-Path $PackagePath 'compose.yml'),'-f',(Join-Path $PackagePath 'bootstrap.yml'),'config','--quiet')
Invoke-Docker -Arguments @('run','--rm','--env','PUBLIC_IP=203.0.113.10','--mount',"type=bind,source=$PackagePath,target=/package,readonly",'caddy:2.10-alpine','caddy','adapt','--config','/package/Caddyfile','--adapter','caddyfile')
Write-Host 'Package checks passed: PS 5.1 encoding, validation, secrets, image checksum, compose and Caddy config.'
