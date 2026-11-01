$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script as Administrator.'
}
$workspace = Split-Path -Parent $PSScriptRoot
$hostsPath = 'C:\Windows\System32\drivers\etc\hosts'
$hostsText = [IO.File]::ReadAllText($hostsPath)
if ($hostsText -match '(?m)^\s*[^#\r\n]+\s+gus\.call(?:\s|$)') {
  if ($hostsText -notmatch '(?m)^\s*192\.168\.1\.10\s+gus\.call(?:\s|$)') {
    throw 'An existing gus.call entry points elsewhere. Resolve it manually; no unrelated hosts entries were changed.'
  }
} else {
  [IO.File]::AppendAllText($hostsPath, "`r`n192.168.1.10 gus.call # Voices home`r`n", [Text.Encoding]::ASCII)
}
$certificatePath = Join-Path $workspace 'artifacts\home-local-root.crt'
$certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new($certificatePath)
if (-not (Test-Path "Cert:\CurrentUser\Root\$($certificate.Thumbprint)")) {
  Import-Certificate -FilePath $certificatePath -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null
}
Clear-DnsClientCache
@{ hostname = 'gus.call'; address = '192.168.1.10'; trustedRoot = $certificate.Thumbprint; completedAt = (Get-Date).ToString('o') } |
  ConvertTo-Json | Set-Content -LiteralPath (Join-Path $workspace 'artifacts\home-local-setup.json') -Encoding utf8
