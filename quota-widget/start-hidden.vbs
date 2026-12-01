' Quota Widget Hidden Launcher
' Starts the Node dashboard server (if not listening) and floating widget in hidden window mode.

Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")

strScriptDir = objShell.Environment("Process")("AA_QUOTA_WIDGET_DIR")
If strScriptDir = "" Then strScriptDir = objFSO.GetParentFolderName(WScript.ScriptFullName)

strPSCmd = "powershell.exe -WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -Command """ & _
    "$dir = '" & Replace(strScriptDir, "'", "''") & "'; " & _
    "$portOpen = $false; " & _
    "try { $client = New-Object System.Net.Sockets.TcpClient('127.0.0.1', 3470); $portOpen = $true; $client.Close() } catch {}; " & _
    "if (-not $portOpen) { Start-Process node -ArgumentList ('""' + $dir + '\server.mjs"" --port 3470') -WindowStyle Hidden }; " & _
    "Start-Process powershell.exe -ArgumentList ('-NoProfile -STA -WindowStyle Hidden -File ""' + $dir + '\floating.ps1"" -LayoutMode Bar') -WindowStyle Hidden" & _
    """"

objShell.Run strPSCmd, 0, False
