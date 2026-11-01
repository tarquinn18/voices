$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Open PowerShell as Administrator and run this script again.'
}
$profile = Get-NetConnectionProfile -InterfaceAlias 'Ethernet'
if ($profile.NetworkCategory -ne 'Private') { throw 'Ethernet must already be a Private network. This script does not change the network profile.' }
if (-not (Get-NetFirewallRule -Name 'VoicesHome-Ethernet-TCP' -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name 'VoicesHome-Ethernet-TCP' -DisplayName 'Voices home Ethernet TCP' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 80,443,7881 -LocalAddress 192.168.1.10 -InterfaceAlias 'Ethernet' -Profile Private | Out-Null
} else {
  Get-NetFirewallRule -Name 'VoicesHome-Ethernet-TCP' | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -LocalPort 80,443,7881 | Out-Null
}
if (-not (Get-NetFirewallRule -Name 'VoicesHome-Ethernet-UDP' -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name 'VoicesHome-Ethernet-UDP' -DisplayName 'Voices home Ethernet UDP' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 7882 -LocalAddress 192.168.1.10 -InterfaceAlias 'Ethernet' -Profile Private | Out-Null
}
Write-Host 'Home server ports allowed only on private Ethernet at 192.168.1.10.'
