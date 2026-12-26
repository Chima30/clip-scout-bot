Set shell = CreateObject("WScript.Shell")
scriptPath = "C:\Users\IN\.gemini\antigravity\scratch\clip-scout-bot\scripts\run-scheduled-scan.ps1"
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptPath & """"
shell.Run cmd, 0, True
