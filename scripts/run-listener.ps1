$ErrorActionPreference = "Continue"

$projectDir = "C:\Users\IN\.gemini\antigravity\scratch\clip-scout-bot"
$logPath = Join-Path $projectDir "listener.log"
$prevLogPath = Join-Path $projectDir "listener.prev.log"

# Ensure Node.js and WinGet Links (yt-dlp, ffmpeg) are on PATH
$extraPaths = @(
    "C:\Program Files\nodejs",
    (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links")
)
foreach ($p in $extraPaths) {
    if ((Test-Path $p) -and ($env:PATH -notlike "*$p*")) {
        $env:PATH = "$p;$env:PATH"
    }
}

if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 524288)) {
    Move-Item -Path $logPath -Destination $prevLogPath -Force
}

$started = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
"`r`n================ [$started] Telegram Listener Started ================" | Out-File -FilePath $logPath -Append -Encoding utf8

Set-Location $projectDir
& "C:\Program Files\nodejs\npm.cmd" run listener 2>&1 | Out-File -FilePath $logPath -Append -Encoding utf8
