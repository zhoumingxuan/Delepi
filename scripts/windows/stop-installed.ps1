param(
    [Parameter(Mandatory)][string] $InstallDir,
    [Parameter(Mandatory)][int] $InstallerPid,
    [int] $WorkerPid = 0
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
if ($root -eq [IO.Path]::GetPathRoot($root)) { exit 2 }

# Never stop the installer, its worker or this check.
$exclude = @($PID, $InstallerPid, $WorkerPid)
function Get-InstalledProcesses {
    # Compare literal paths, including the directory separator. No WMI service or WQL pattern.
    foreach ($proc in [Diagnostics.Process]::GetProcesses()) {
        $matched = $false
        try {
            if ($exclude -contains $proc.Id) { continue }
            $exe = $proc.MainModule.FileName
            if (!$exe -or !$exe.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { continue }
            # Pin the process while rechecking the path, in case the PID was reused.
            [void] $proc.Handle
            $proc.Refresh()
            if ($proc.HasExited -or $proc.MainModule.FileName -ne $exe) { continue }
            $matched = $true
            $proc
        } catch {
            # Exited or inaccessible processes have no verifiable executable path.
        } finally {
            if (!$matched) { $proc.Dispose() }
        }
    }
}

function Stop-InstalledProcess($proc, [switch] $Force) {
    try {
        # Verify the path again just before acting.
        $exe = $proc.MainModule.FileName
        $proc.Refresh()
        if ($proc.HasExited -or !$exe.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or
            $proc.MainModule.FileName -ne $exe) { return }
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
    foreach ($proc in $running) { $proc.Dispose() }
}
if (@(Get-InstalledProcesses).Count) { exit 10 }
exit 0
