param(
  [string]$LogDirectory = (Join-Path (Split-Path $PSScriptRoot -Parent) 'artifacts\home-network-logs'),
  [int]$SyslogPort = 5514,
  [long]$MaxLogBytes = 100000000,
  [int]$RetentionDays = 7,
  [switch]$Once,
  [switch]$LibraryOnly
)
$ErrorActionPreference = 'Stop'
$artifactRoot = [IO.Path]::GetFullPath((Join-Path (Split-Path $PSScriptRoot -Parent) 'artifacts'))
$LogDirectory = [IO.Path]::GetFullPath($LogDirectory)
if (-not $LogDirectory.StartsWith($artifactRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Diagnostic logs must stay inside this workspace artifacts directory.'
}
if ($MaxLogBytes -lt 4096 -or $RetentionDays -lt 1) { throw 'Invalid retention limits.' }
[IO.Directory]::CreateDirectory($LogDirectory) | Out-Null
$script:logFiles = @{}
$script:sequence = 0
$script:logBudget = $MaxLogBytes - [Math]::Min(8192, [Math]::Floor($MaxLogBytes / 10))
$script:utf8 = [Text.UTF8Encoding]::new($false)

function Get-DiagnosticFiles {
  @(Get-ChildItem -LiteralPath $LogDirectory -File | Where-Object {
    $_.Name -match '^(network|router|service)-\d{8}-\d+-\d+\.jsonl$'
  } | Sort-Object CreationTimeUtc, Name)
}

function Remove-ExpiredDiagnosticFiles([long]$RequiredBytes = 0) {
  $cutoff = [DateTime]::UtcNow.AddDays(-$RetentionDays)
  $files = Get-DiagnosticFiles
  foreach ($file in $files) {
    # Only individually identified, recorder-owned files; never recursive deletion.
    if ($file.CreationTimeUtc -lt $cutoff) { Remove-Item -LiteralPath $file.FullName }
  }
  $files = Get-DiagnosticFiles
  $total = ($files | Measure-Object -Property Length -Sum).Sum
  foreach ($file in $files) {
    if ($total + $RequiredBytes -le $script:logBudget) { break }
    $total -= $file.Length
    Remove-Item -LiteralPath $file.FullName
  }
}

function Write-DiagnosticLog([string]$Category, [object]$Data) {
  if ($Category -notin @('network', 'router', 'service')) { throw 'Unknown log category.' }
  $line = (@{ at = [DateTime]::UtcNow.ToString('o'); data = $Data } | ConvertTo-Json -Depth 8 -Compress) + "`n"
  $bytes = $script:utf8.GetByteCount($line)
  if ($bytes -gt $script:logBudget) { return }
  Remove-ExpiredDiagnosticFiles -RequiredBytes $bytes
  $day = [DateTime]::UtcNow.ToString('yyyyMMdd')
  $active = $script:logFiles[$Category]
  if (-not $active -or -not [IO.File]::Exists($active) -or
      [IO.Path]::GetFileName($active) -notlike "$Category-$day-*" -or
      ([IO.FileInfo]::new($active)).Length + $bytes -gt 1000000) {
    $script:sequence++
    $active = Join-Path $LogDirectory "$Category-$day-$PID-$($script:sequence).jsonl"
    $script:logFiles[$Category] = $active
  }
  [IO.File]::AppendAllText($active, $line, $script:utf8)
}

function Test-DiagnosticPing([string]$Address) {
  $ping = [Net.NetworkInformation.Ping]::new()
  try {
    $reply = $ping.Send($Address, 700)
    return @{ target = $Address; status = $reply.Status.ToString(); milliseconds = $reply.RoundtripTime }
  } catch { return @{ target = $Address; status = 'Error' } }
  finally { $ping.Dispose() }
}

function Test-DiagnosticDns([string]$Resolver) {
  $client = [Net.Sockets.UdpClient]::new()
  try {
    $client.Client.ReceiveTimeout = 800
    $client.Connect($Resolver, 53)
    $id = Get-Random -Minimum 1 -Maximum 65535
    $packet = [Collections.Generic.List[byte]]::new()
    $packet.AddRange([byte[]]@(($id -shr 8), ($id -band 255), 1, 0, 0, 1, 0, 0, 0, 0, 0, 0))
    foreach ($label in @('example', 'com')) {
      $packet.Add([byte]$label.Length)
      $packet.AddRange([Text.Encoding]::ASCII.GetBytes($label))
    }
    $packet.AddRange([byte[]]@(0, 0, 1, 0, 1))
    $payload = $packet.ToArray()
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $client.Send($payload, $payload.Length) | Out-Null
    $source = [Net.IPEndPoint]::new([Net.IPAddress]::Any, 0)
    $reply = $client.Receive([ref]$source)
    $valid = $reply.Length -ge 12 -and (([int]$reply[0] -shl 8) -bor [int]$reply[1]) -eq $id -and ($reply[2] -band 128) -ne 0
    $rcode = if ($valid) { $reply[3] -band 15 } else { -1 }
    return @{ resolver = $Resolver; status = $(if ($valid -and $rcode -eq 0) { 'Success' } else { 'InvalidResponse' }); rcode = $rcode; milliseconds = $timer.ElapsedMilliseconds }
  } catch { return @{ resolver = $Resolver; status = 'TimeoutOrError' } }
  finally { $client.Dispose() }
}

if ($LibraryOnly) { return }
$mutex = [Threading.Mutex]::new($false, 'Local\VoicesHomeNetworkDiagnostics')
$locked = $false
$receiver = $null
try {
  try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
  if (-not $locked) { return }
  Write-DiagnosticLog 'service' @{ event = 'started'; pid = $PID; intervalSeconds = 10; retentionDays = $RetentionDays; maxBytes = $MaxLogBytes }
  $nextSample = [DateTime]::UtcNow
  $lastBindFailure = [DateTime]::MinValue
  $lastUdpWindow = [DateTime]::UtcNow
  $udpCount = 0
  $sampleCount = 0
  while ($true) {
    $now = [DateTime]::UtcNow
    if (($now - $lastUdpWindow).TotalSeconds -ge 1) { $lastUdpWindow = $now; $udpCount = 0 }
    if ($receiver) {
      # Bounded receive buffer and processing rate even if the router emits a burst.
      for ($received = 0; $received -lt 50 -and $receiver.Available -gt 0; $received++) {
        $sender = [Net.IPEndPoint]::new([Net.IPAddress]::Any, 0)
        $payload = $receiver.Receive([ref]$sender)
        if ($sender.Address.ToString() -ne '192.168.1.1' -or $udpCount -ge 100) { continue }
        $udpCount++
        $message = [Text.Encoding]::UTF8.GetString($payload)
        if ($message.Length -gt 2048) { $message = $message.Substring(0, 2048) }
        Write-DiagnosticLog 'router' @{ sender = '192.168.1.1'; message = $message }
      }
    }
    if ($now -ge $nextSample) {
      if (-not $receiver) {
        try {
          $receiver = [Net.Sockets.UdpClient]::new([Net.IPEndPoint]::new([Net.IPAddress]::Parse('192.168.1.10'), $SyslogPort))
          $receiver.Client.ReceiveBufferSize = 65536
          Write-DiagnosticLog 'service' @{ event = 'syslog-listening'; address = '192.168.1.10'; port = $SyslogPort }
        } catch {
          if (($now - $lastBindFailure).TotalSeconds -ge 60) {
            Write-DiagnosticLog 'service' @{ event = 'syslog-bind-failed'; message = $_.Exception.Message }
            $lastBindFailure = $now
          }
          $receiver = $null
        }
      }
      $sample = @{
        router = Test-DiagnosticPing '192.168.1.1'
        internet = @((Test-DiagnosticPing '1.1.1.1'), (Test-DiagnosticPing '8.8.8.8'))
        dns = @((Test-DiagnosticDns '192.168.1.1'), (Test-DiagnosticDns '1.1.1.1'))
      }
      $sampleCount++
      if ($sampleCount % 6 -eq 1) {
        try {
          $adapter = Get-NetAdapter -Name 'Ethernet'
          $stats = Get-NetAdapterStatistics -Name 'Ethernet'
          $sample.ethernet = @{ status = $adapter.Status.ToString(); linkSpeed = $adapter.LinkSpeed;
            rxErrors = $stats.ReceivedPacketErrors; txErrors = $stats.OutboundPacketErrors; rxDiscarded = $stats.ReceivedDiscardedPackets }
        } catch { $sample.ethernet = @{ status = 'Unavailable' } }
      }
      Write-DiagnosticLog 'network' $sample
      $state = @{ at = [DateTime]::UtcNow.ToString('o'); pid = $PID; receiverReady = [bool]$receiver;
        intervalSeconds = 10; maxBytes = $MaxLogBytes; retentionDays = $RetentionDays; sample = $sample }
      [IO.File]::WriteAllText((Join-Path $LogDirectory 'status.json'), ($state | ConvertTo-Json -Depth 8), $script:utf8)
      if ($Once) { break }
      $nextSample = $now.AddSeconds(10)
    }
    Start-Sleep -Milliseconds 100
  }
} finally {
  if ($receiver) { $receiver.Dispose() }
  if ($locked) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
