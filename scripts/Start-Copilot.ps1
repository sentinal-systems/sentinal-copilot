# Start-Copilot.ps1 - bring the whole stack up, env-safe.
# Daemon on :8890 (spawned hidden if not already listening), then the
# Electron console. Sanitises ELECTRON_RUN_AS_NODE - when that var leaks
# into the environment electron.exe runs main.cjs as plain Node and exits
# silently (burned us three times).
param([switch]$NoConsole)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = 8890

function Test-Daemon {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/status" -TimeoutSec 2 -UseBasicParsing
    return $r.StatusCode -eq 200
  } catch { return $false }
}

if (-not (Test-Daemon)) {
  Write-Host "daemon down - starting node src/server.ts"
  Start-Process -FilePath 'node' -ArgumentList 'src/server.ts' `
    -WorkingDirectory $root -WindowStyle Hidden
  $up = $false
  foreach ($i in 1..30) {
    Start-Sleep -Milliseconds 500
    if (Test-Daemon) { $up = $true; break }
  }
  if (-not $up) { Write-Error "daemon did not come up on :$port"; exit 1 }
  Write-Host "daemon up on :$port"
} else {
  Write-Host "daemon already up on :$port"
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
