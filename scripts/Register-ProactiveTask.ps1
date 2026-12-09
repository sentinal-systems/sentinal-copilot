# Registers the hourly sentinal-copilot proactive task.
# Run once: powershell -File scripts/Register-ProactiveTask.ps1
$action = New-ScheduledTaskAction -Execute 'C:\Program Files\nodejs\node.exe' `
  -Argument 'C:\Users\htsou\CascadeProjects\sentinal-copilot\src\proactive_once.ts' `
  -WorkingDirectory 'C:\Users\htsou\CascadeProjects\sentinal-copilot'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) `
  -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName 'SentinalCopilot-Proactive' -Action $action -Trigger $trigger `
  -Description 'Hourly sentinal-copilot proactive estate checks (drift/github/ops findings)' `
  -Force | Select-Object TaskName, State
