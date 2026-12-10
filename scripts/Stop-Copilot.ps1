# Stop-Copilot.ps1 — stop the Electron console and the daemon on :8890.
# The Task Scheduler proactive job is untouched — it runs standalone by design.
param([switch]$KeepConsole)

$port = 8890
if (-not $KeepConsole) {
  Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
  Write-Host "electron console stopped"
}
$conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty OwningProcess
if ($conn) {
  Stop-Process -Id $conn -Force
  Write-Host "daemon (pid $conn) stopped"
} else {
  Write-Host "no daemon listening on :$port"
}
