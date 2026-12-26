$ErrorActionPreference = "Continue"

$projectDir = "C:\Users\IN\.gemini\antigravity\scratch\clip-scout-bot"
$logPath = Join-Path $projectDir "scan.log"
$prevLogPath = Join-Path $projectDir "scan.prev.log"

# Ensure Node.js is on PATH even in non-interactive Task Scheduler sessions
$nodeDir = "C:\Program Files\nodejs"
if ($env:PATH -notlike "*$nodeDir*") {
    $env:PATH = "$nodeDir;$env:PATH"
}

# Rotate log if larger than 512 KB
if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 524288)) {
    Move-Item -Path $logPath -Destination $prevLogPath -Force
}

$started = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
"`r`n================ [$started] Scheduled Scan Started ================" | Out-File -FilePath $logPath -Append -Encoding utf8

Set-Location $projectDir
& "C:\Program Files\nodejs\npm.cmd" run scan 2>&1 | Out-File -FilePath $logPath -Append -Encoding utf8
$exitCode = $LASTEXITCODE

$finished = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
"================ [$finished] Finished (exit=$exitCode) ================" | Out-File -FilePath $logPath -Append -Encoding utf8
exit $exitCode
