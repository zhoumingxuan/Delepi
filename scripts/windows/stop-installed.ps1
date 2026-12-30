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
function Get-InstalledProcesses {
    foreach ($proc in [Diagnostics.Process]::GetProcesses()) {
        if ($exclude -contains $proc.Id) { continue }
        try {
            $exe = $proc.MainModule.FileName
            if ($exe -and $exe.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { $proc }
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

$running = @(Get-InstalledProcesses)
if (!$running.Count) { exit 0 }

foreach ($proc in $running) { Stop-InstalledProcess $proc }
for ($attempt = 0; $attempt -lt 12; $attempt++) {
    Start-Sleep -Milliseconds 250
    $running = @(Get-InstalledProcesses)
    if (!$running.Count) { exit 0 }
    if ($attempt -lt 5) { continue }
    foreach ($proc in $running) { Stop-InstalledProcess $proc -Force }
}
if (@(Get-InstalledProcesses).Count) { exit 10 }
exit 0
