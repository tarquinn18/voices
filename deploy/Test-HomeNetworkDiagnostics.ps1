$ErrorActionPreference = 'Stop'
$testDirectory = Join-Path (Split-Path $PSScriptRoot -Parent) ('artifacts\network-diagnostics-test-' + [guid]::NewGuid().ToString('N'))
. (Join-Path $PSScriptRoot 'Home-NetworkDiagnostics.ps1') -LibraryOnly -LogDirectory $testDirectory -MaxLogBytes 10000
for ($index = 0; $index -lt 30; $index++) {
  Write-DiagnosticLog 'router' @{ message = ('x' * 900); index = $index }
}
$total = ((Get-DiagnosticFiles) | Measure-Object -Property Length -Sum).Sum
if ($total -gt $script:logBudget) { throw 'Size limit failed.' }
$old = (Get-DiagnosticFiles)[0]
$old.CreationTimeUtc = [DateTime]::UtcNow.AddDays(-8)
$oldPath = $old.FullName
Write-DiagnosticLog 'network' @{ test = 'expiry' }
if (Test-Path -LiteralPath $oldPath) { throw 'Retention failed.' }
foreach ($file in Get-DiagnosticFiles) {
  foreach ($line in [IO.File]::ReadAllLines($file.FullName)) { $line | ConvertFrom-Json | Out-Null }
}
Write-Host 'PASS: size cap, 7-day retention, valid JSON lines.'
