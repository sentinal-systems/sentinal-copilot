# Install-Shortcut.ps1 - one-click launcher on the Desktop.
$ws = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$s = $ws.CreateShortcut((Join-Path $desktop 'Sentinal Copilot.lnk'))
$s.TargetPath = 'powershell.exe'
$s.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\Users\htsou\CascadeProjects\sentinal-copilot\scripts\Start-Copilot.ps1"'
$s.WorkingDirectory = 'C:\Users\htsou\CascadeProjects\sentinal-copilot'
$s.Description = 'Start Sentinal Copilot daemon + console'
$s.Save()
Write-Output "shortcut -> $desktop\Sentinal Copilot.lnk"
