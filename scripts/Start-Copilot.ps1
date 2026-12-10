# Start-Copilot.ps1 - bring the whole stack up, env-safe.
# Daemon on :8890 (spawned hidden if not already listening), then the
# Electron console. Sanitises ELECTRON_RUN_AS_NODE - when that var leaks
# into the environment electron.exe runs main.cjs as plain Node and exits
# silently (burned us three times).
# Also restarts the daemon when its build stamp (git SHA at startup)
# differs from HEAD, so pulls take effect on next launch.
param([switch]$NoConsole)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = 8890

function Get-DaemonStatus {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/status" -TimeoutSec 2 -UseBasicParsing
    if ($r.StatusCode -ne 200) { return $null }
    return ($r.Content | ConvertFrom-Json)
  } catch { return $null }
}

function Stop-Daemon {
  $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }
}

function Start-Daemon {
  Write-Host "daemon down - starting node src/server.ts"
  Start-Process -FilePath 'node' -ArgumentList 'src/server.ts' `
    -WorkingDirectory $root -WindowStyle Hidden
  foreach ($i in 1..30) {
    Start-Sleep -Milliseconds 500
    if (Get-DaemonStatus) { return $true }
  }
  return $false
}

$head = $null
try { $head = (git -C $root rev-parse HEAD 2>$null) } catch {}
$daemon = Get-DaemonStatus
$stale = $daemon -and $head -and (
  -not $daemon.build -or
  ($daemon.build -ne 'unknown' -and $daemon.build -ne $head))
if ($stale) {
  Write-Host ("daemon build {0} != HEAD {1} - restarting" -f ($(if ($daemon.build) { $daemon.build.Substring(0,7) } else { 'none' })), $head.Substring(0,7))
  Stop-Daemon
  Start-Sleep -Milliseconds 500
  $daemon = $null
}

if (-not $daemon) {
  if (-not (Start-Daemon)) { Write-Error "daemon did not come up on :$port"; exit 1 }
  Write-Host "daemon up on :$port"
} else {
  $b = if ($daemon.build) { $daemon.build.Substring(0,7) } else { 'unknown' }
  Write-Host "daemon already up on :$port (build $b)"
}

if (-not $NoConsole) {
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  $electron = Join-Path $root 'console\node_modules\electron\dist\electron.exe'
  if (Test-Path $electron) {
    Start-Process -FilePath $electron -ArgumentList (Join-Path $root 'console') -WorkingDirectory (Join-Path $root 'console')
    Write-Host "console launched"
  } else {
    Write-Warning "electron not installed - run 'npm install' in console/"
  }
}
