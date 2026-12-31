param(
    [Parameter(Mandatory)][string] $InstallDir,
    [Parameter(Mandatory)][int] $InstallerPid,
    [int] $WorkerPid = 0
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
if ($root -eq [IO.Path]::GetPathRoot($root)) { exit 2 }

# The updater runs a temporary copy of Delepi.exe inside the target directory.
$exclude = @($PID, $InstallerPid, $WorkerPid)
# Escape the directory as a literal WQL LIKE prefix. Inaccessible images have a null path.
$prefix = $root.Replace('\', '\\').Replace("'", "\'") -replace '([\[%_])', '[$1]'
function Get-InstalledProcesses {
    try {
        $matchesInDir = Get-CimInstance -ClassName Win32_Process -Property ProcessId,ExecutablePath -Filter "ExecutablePath LIKE '$prefix%'"
    } catch {
        if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.Exception.StatusCode -eq 'AccessDenied' -or
            $_.Exception -is [UnauthorizedAccessException]) { return }
        throw
    }
    foreach ($item in $matchesInDir) {
        try {
            if ($exclude -contains $item.ProcessId -or !$item.ExecutablePath -or
                !$item.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { continue }
            $proc = [Diagnostics.Process]::GetProcessById($item.ProcessId)
            $exe = $proc.MainModule.FileName
            if ($exe -and $exe -eq $item.ExecutablePath) { $proc }
        } catch {
            # Exited or inaccessible processes have no verifiable executable path.
        }
    }
}

function Stop-InstalledProcess($proc, [switch] $Force) {
    try {
        # Pin the process before acting on it, then verify the path again in case its PID was reused.
        $exe = $proc.MainModule.FileName
        [void] $proc.Handle
        $proc.Refresh()
        if ($proc.HasExited -or $proc.MainModule.FileName -ne $exe) { return }
        if ($Force) { $proc.Kill() } else { [void] $proc.CloseMainWindow() }
    } catch {
        # Only the next scan determines whether the installation is still in use.
    }
}

# Poll only the matched processes. Recheck the directory before forcing exit or reporting a blocker.
foreach ($force in @($false, $true)) {
    $running = @(Get-InstalledProcesses)
    if (!$running.Count) { exit 0 }
    foreach ($proc in $running) { Stop-InstalledProcess $proc -Force:$force }
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        Start-Sleep -Milliseconds 250
        $alive = $false
        foreach ($proc in $running) {
            try {
                if (!$proc.HasExited) { $alive = $true; break }
            } catch { continue }
        }
        if (!$alive) { break }
    }
}
if (@(Get-InstalledProcesses).Count) { exit 10 }
exit 0
