$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as Administrator.' }
if ((Get-NetConnectionProfile -InterfaceAlias 'Ethernet').NetworkCategory -ne 'Private') { throw 'Ethernet must be Private.' }
$workspace = Split-Path $PSScriptRoot -Parent
$serviceScript = Join-Path $PSScriptRoot 'Home-NetworkDiagnostics.ps1'
$rule = Get-NetFirewallRule -Name 'VoicesHome-RouterSyslog' -ErrorAction SilentlyContinue
if (-not $rule) {
  New-NetFirewallRule -Name 'VoicesHome-RouterSyslog' -DisplayName 'Voices router diagnostic syslog LAN only' `
    -Direction Inbound -Action Allow -Protocol UDP -LocalPort 5514 -LocalAddress 192.168.1.10 `
    -RemoteAddress 192.168.1.1 -InterfaceAlias 'Ethernet' -Profile Private | Out-Null
}
$taskName = 'Voices Home Network Diagnostics'
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask -and $existingTask.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
  -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$serviceScript`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $taskPrincipal `
  -Description 'Local network checks every 10 seconds and router syslog, 7 days / 100 MB. No public syslog port.' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
$proofDirectory = Join-Path $workspace 'artifacts'
[IO.Directory]::CreateDirectory($proofDirectory) | Out-Null
@{ task = $taskName; user = $userId; port = 5514; remoteAddress = '192.168.1.1'; installedAt = (Get-Date).ToString('o') } |
  ConvertTo-Json | Set-Content -LiteralPath (Join-Path $proofDirectory 'home-network-diagnostics-install.json') -Encoding UTF8
