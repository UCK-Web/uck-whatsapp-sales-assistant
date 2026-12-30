[CmdletBinding()]
param([ValidateSet('Install','Status','Test')][string]$Action = 'Status')
$ErrorActionPreference = 'Stop'
$directory = [Environment]::GetFolderPath('Startup')
if (-not $directory -or -not (Test-Path -LiteralPath $directory -PathType Container)) {
    throw 'The current user Startup directory is unavailable.'
}
$shortcutPath = Join-Path $directory 'UCK WhatsApp Server.lnk'
$node = (Get-Command -Name node.exe -CommandType Application | Select-Object -First 1).Source
$control = (Get-Item -LiteralPath (Join-Path $PSScriptRoot 'control.mjs')).FullName
$arguments = '"' + $control + '" start'
$shell = New-Object -ComObject WScript.Shell
function Test-UckStartupShortcut {
    if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {return $false}
    $link = $shell.CreateShortcut($shortcutPath)
    return ($link.TargetPath -eq $node -and $link.Arguments -eq $arguments -and $link.WorkingDirectory -eq $PSScriptRoot)
}
if ($Action -eq 'Install') {
    if (Test-Path -LiteralPath $shortcutPath) {
        if (-not (Test-UckStartupShortcut)) { throw 'A different startup shortcut already has that name. No changes made.' }
    } else {
        $link = $shell.CreateShortcut($shortcutPath)
        $link.TargetPath = $node
        $link.WorkingDirectory = $PSScriptRoot
        $link.Arguments = $arguments
        $link.Description = 'Start UCK WhatsApp local backend when this user signs in'
        $link.WindowStyle = 7
        $link.Save()
    }
    if (-not (Test-UckStartupShortcut)) {throw 'Startup link verification failed.'}
}
if ($Action -eq 'Test') {
    if (-not (Test-UckStartupShortcut)) {throw 'No matching UCK startup shortcut.'}
    Start-Process -FilePath $shortcutPath -WindowStyle Hidden
    $healthy = $false
    for ($i=0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $status = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/local/status' -TimeoutSec 2
            if ($status.service -eq 'uck-whatsapp-local-v1' -and $status.mode -eq 'loopback') { $healthy = $true; break }
        } catch {}
    }
    if (-not $healthy) {throw 'No response from the local backend.'}
}
[pscustomobject]@{
    Installed = Test-UckStartupShortcut
    Shortcut = $shortcutPath
    Program = $node
    Action = $Action
    LocalCheck = $healthy
}
