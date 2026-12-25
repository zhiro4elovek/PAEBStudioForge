param(
  [Parameter(Mandatory=$true)][string]$AppDir,
  [Parameter(Mandatory=$true)][string]$StageDir,
  [Parameter(Mandatory=$true)][string]$OldDir,
  [string]$TempDir = '',
  [string]$LogFile = '',
  [int]$Port = 4387,
  [string]$Version = ''
)
$ErrorActionPreference = 'Stop'
$AppDir = (Resolve-Path $AppDir).Path
$parent = Split-Path $AppDir -Parent
if (!$LogFile) { $LogFile = Join-Path $env:LOCALAPPDATA 'Forge\update.log' }
function Log([string]$m) {
  try {
    $dir = Split-Path $LogFile -Parent
    if ($dir -and !(Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Add-Content -LiteralPath $LogFile -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
  } catch {}
}
$keep = @('node','git','tools','node_modules')
function PortOpen {
  $c = New-Object Net.Sockets.TcpClient
  try { $c.Connect('127.0.0.1', $Port); return $true } catch { return $false } finally { $c.Close() }
}
function WaitPort([bool]$up, [int]$seconds) {
  for ($i = 0; $i -lt $seconds * 2; $i++) {
    if ((PortOpen) -eq $up) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}
function Stop-Forge {
  $node = Join-Path $AppDir 'node\node.exe'
  if (!(Test-Path $node)) { $node = 'node.exe' }
  $launch = Join-Path $AppDir 'launch.mjs'
  if (Test-Path $launch) {
    try {
      & $node $launch '--stop' 2>$null | Out-Null
    } catch { Log ("stop error: " + $_.Exception.Message) }
  }
  try {
    Get-Process -Name 'Forge' -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and $_.Path.StartsWith($AppDir, [StringComparison]::OrdinalIgnoreCase) } |
      Stop-Process -Force -ErrorAction SilentlyContinue
  } catch {}
  if (!(WaitPort $false 20)) { throw 'Server did not stop' }
}
function Start-Forge {
  $node = Join-Path $AppDir 'node\node.exe'
  if (!(Test-Path $node)) { $node = 'node.exe' }
  Start-Process -FilePath $node -ArgumentList @('launch.mjs','--restart','--no-browser') -WorkingDirectory $AppDir -WindowStyle Hidden | Out-Null
}
function Wait-Forge([int]$seconds) {
  for ($i = 0; $i -lt $seconds; $i++) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/" -TimeoutSec 2
      if ($r.Content -match '<title>Forge</title>') { return $true }
    } catch {}
    Start-Sleep -Seconds 1
  }
  return $false
}
function Restore-Old {
  if (!(Test-Path $OldDir)) {
    if (!(PortOpen)) { try { Start-Forge } catch {} }
    return $false
  }
  try {
    foreach ($name in $keep) {
      $cur = Join-Path $AppDir $name
      $dest = Join-Path $OldDir $name
      if ((Test-Path $cur) -and !(Test-Path $dest)) {
        Move-Item -LiteralPath $cur -Destination $dest -ErrorAction SilentlyContinue
      }
    }
    if (Test-Path $AppDir) {
      $failed = Join-Path $parent ('app-failed-' + [guid]::NewGuid().ToString('N').Substring(0,6))
      try { Move-Item -LiteralPath $AppDir -Destination $failed -ErrorAction SilentlyContinue } catch {}
    }
    Move-Item -LiteralPath $OldDir -Destination $AppDir
    Start-Forge
    if (Wait-Forge 35) { Log 'Rollback OK'; return $true }
    Log 'Rollback failed'
  } catch { Log ("Rollback error: " + $_.Exception.Message) }
  return $false
}
Log ("Update to " + $Version + " started. App: " + $AppDir)
try {
  if (!(Test-Path $StageDir)) { throw 'Stage folder not found' }
  if (!(Test-Path (Join-Path $AppDir 'node\node.exe'))) { throw 'Old node runtime not found' }
  Stop-Forge
  $moved = $false
  for ($attempt = 0; $attempt -lt 12; $attempt++) {
    try {
      if (Test-Path $OldDir) { Remove-Item -LiteralPath $OldDir -Recurse -Force -ErrorAction SilentlyContinue }
      Move-Item -LiteralPath $AppDir -Destination $OldDir
      $moved = $true
      break
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if (!$moved) { throw 'Cannot move old app folder' }
  Move-Item -LiteralPath $StageDir -Destination $AppDir
  foreach ($name in $keep) {
    $src = Join-Path $OldDir $name
    if (Test-Path $src) {
      $dst = Join-Path $AppDir $name
      if (Test-Path $dst) { Remove-Item -LiteralPath $dst -Recurse -Force -ErrorAction SilentlyContinue }
      Move-Item -LiteralPath $src -Destination $dst
    }
  }
  Start-Forge
  if (!(Wait-Forge 45)) { throw 'New Forge did not start' }
  Log ("Update to " + $Version + " OK")
  try { Remove-Item -LiteralPath $OldDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  try { if ($TempDir -and (Test-Path $TempDir)) { Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
} catch {
  Log ("Update failed: " + $_.Exception.Message)
  Restore-Old | Out-Null
}
