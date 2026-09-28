param(
    [Parameter(Mandatory = $true)][int]$RootProcessId,
    [Parameter(Mandatory = $true)][string]$OutputPath,
    [Parameter(Mandatory = $true)][string]$StopPath,
    [ValidateRange(1000, 60000)][int]$IntervalMs = 5000
)

$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ScreenWatchResourceProbe {
    [DllImport("user32.dll")]
    public static extern uint GetGuiResources(IntPtr process, uint flags);
}
'@

$rootProcess = Get-Process -Id $RootProcessId -ErrorAction Stop
$rootStarted = $rootProcess.StartTime.ToUniversalTime().Ticks
$previousCpu = @{}
$previousThreads = @{}
$sampleClock = [Diagnostics.Stopwatch]::StartNew()
$previousElapsedMs = 0.0
$writer = [IO.StreamWriter]::new($OutputPath, $false, [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
try {
    while (-not (Test-Path -LiteralPath $StopPath)) {
        if ($rootProcess) { $rootProcess.Dispose() }
        $rootProcess = Get-Process -Id $RootProcessId -ErrorAction SilentlyContinue
        if (-not $rootProcess -or $rootProcess.StartTime.ToUniversalTime().Ticks -ne $rootStarted) {
            break
        }
        # Only inspect the tested app's WebView tree, never aggregate unrelated WebViews.
        $webviews = @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'")
        $ownedIds = [Collections.Generic.HashSet[int]]::new()
        [void]$ownedIds.Add($RootProcessId)
        do {
            $added = $false
            foreach ($webview in $webviews) {
                if ($ownedIds.Contains([int]$webview.ParentProcessId)) {
                    if ($ownedIds.Add([int]$webview.ProcessId)) { $added = $true }
                }
            }
        } while ($added)

        $now = [DateTime]::UtcNow
        $elapsedMs = $sampleClock.Elapsed.TotalMilliseconds
        $elapsed = ($elapsedMs - $previousElapsedMs) / 1000
        $processSamples = @()
        $currentCpu = @{}
        $currentThreads = @{}
        foreach ($ownedId in $ownedIds) {
            $sampleProcess = Get-Process -Id $ownedId -ErrorAction SilentlyContinue
            if (-not $sampleProcess) { continue }
            try {
                $identity = "$ownedId/$($sampleProcess.StartTime.ToUniversalTime().Ticks)"
                $cpu = $sampleProcess.TotalProcessorTime.TotalSeconds
                $currentCpu[$identity] = $cpu
                $cpuDelta = 0.0
                if ($previousCpu.ContainsKey($identity)) {
                    $cpuDelta = [Math]::Max(0.0, $cpu - $previousCpu[$identity])
                }
                $hotThread = 0.0
                foreach ($sampleThread in $sampleProcess.Threads) {
                        try {
                            $threadIdentity = "$identity/$($sampleThread.Id)/$($sampleThread.StartTime.ToUniversalTime().Ticks)"
                            $threadCpu = $sampleThread.TotalProcessorTime.TotalSeconds
                            $currentThreads[$threadIdentity] = $threadCpu
                            if ($previousThreads.ContainsKey($threadIdentity) -and $elapsed -gt 0) {
                                $threadPercent = 100 * ($threadCpu - $previousThreads[$threadIdentity]) / $elapsed
                                $hotThread = [Math]::Max($hotThread, $threadPercent)
                            }
                        } catch { } finally { $sampleThread.Dispose() }
                }
                $processSamples += [ordered]@{
                    pid = $ownedId
                    role = $(if ($ownedId -eq $RootProcessId) { "app" } else { "webview" })
                    cpuSeconds = $cpu
                    cpuCorePercent = $(if ($elapsed -gt 0) { 100 * $cpuDelta / $elapsed } else { 0 })
                    hotThreadCorePercent = $hotThread
                    privateBytes = $sampleProcess.PrivateMemorySize64
                    workingSetBytes = $sampleProcess.WorkingSet64
                    handles = $sampleProcess.HandleCount
                    threads = $sampleProcess.Threads.Count
                    gdiObjects = [ScreenWatchResourceProbe]::GetGuiResources($sampleProcess.Handle, 0)
                    userObjects = [ScreenWatchResourceProbe]::GetGuiResources($sampleProcess.Handle, 1)
                }
            } catch {
                if ($ownedId -eq $RootProcessId) { throw }
                # A WebView subprocess may exit between enumeration and sampling.
            } finally {
                $sampleProcess.Dispose()
            }
        }
        $sample = [ordered]@{
            timeUtc = $now.ToString("o")
            elapsedMs = $elapsedMs
            intervalMs = $elapsed * 1000
            logicalProcessors = [Environment]::ProcessorCount
            processes = $processSamples
        }
        $writer.WriteLine(($sample | ConvertTo-Json -Depth 5 -Compress))
        $previousCpu = $currentCpu
        $previousThreads = $currentThreads
        $previousElapsedMs = $elapsedMs
        $nextSampleMs = $sampleClock.Elapsed.TotalMilliseconds + $IntervalMs
        while ($sampleClock.Elapsed.TotalMilliseconds -lt $nextSampleMs -and -not (Test-Path -LiteralPath $StopPath)) {
            Start-Sleep -Milliseconds 250
        }
    }
} finally {
    if ($rootProcess) { $rootProcess.Dispose() }
    $writer.Dispose()
}
