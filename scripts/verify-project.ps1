param(
    [switch]$SkipFrontend,
    [switch]$SkipRelease,
    [switch]$IncludeDesktopSmoke,
    [switch]$IncludePackagedSmoke,
    [switch]$IncludePortablePackage,
    [switch]$IncludeFullPortablePackage,
    [switch]$IncludeOcrSmoke,
    [string]$OcrModelDir = "",
    [string]$OcrSmokeImage = "",
    [string]$OcrSmokeExpect = "",
    [switch]$IncludeTemplateBenchmark,
    [int]$TemplateBenchmarkMaxMs = 0,
    [int]$PackagedSmokeStartupWaitSeconds = 18,
    [switch]$RequireDeliveryArtifact
)

$ErrorActionPreference = "Stop"
$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRootPath = (Resolve-Path (Join-Path $ScriptRoot "..")).Path
$TauriExe = Join-Path $ProjectRootPath "target\release\screen-watch-ocr-tauri.exe"
$deliveryDirectory = if ($env:SCREENWATCH_DELIVERY_DIR) { $env:SCREENWATCH_DELIVERY_DIR } else { "release-single" }
$ReleaseSingleDir = if ([IO.Path]::IsPathRooted($deliveryDirectory)) {
    [IO.Path]::GetFullPath($deliveryDirectory)
} else {
    [IO.Path]::GetFullPath((Join-Path $ProjectRootPath $deliveryDirectory))
}
$ReleaseSingleExe = Join-Path $ReleaseSingleDir "ScreenWatchOCRTauri.exe"
$expectedDeliveryExe = ""

$MinimumRustCoreTests = 146
$MinimumTauriTests = 122
$MinimumOcrFeatureTests = 28
$MinimumFrontendTests = 112
$MaxTauriLiteExeBytes = 15728640

$desktopSmokeGates = @(
    @{ Name = "Desktop smoke: screen capture"; Filter = "captures_tiny_screen_region_on_windows_desktop" },
    @{ Name = "Desktop smoke: monitor listing"; Filter = "real_windows_monitor_listing_matches_python_mss_indexing_on_desktop" },
    @{ Name = "Desktop smoke: one-shot screen scan"; Filter = "one_shot_scan_captures_screen_region_and_writes_evidence" },
    @{ Name = "Desktop smoke: profile screen workflow"; Filter = "profile_screen_scan_workflow_records_template_hit_on_windows_desktop" },
    @{ Name = "Desktop smoke: profile screen capture template"; Filter = "profile_screen_capture_template_writes_real_desktop_frame_on_windows_desktop" },
    @{ Name = "Desktop smoke: profile window capture template"; Filter = "profile_window_capture_template_writes_real_window_frame_on_windows_desktop" },
    @{ Name = "Desktop smoke: profile remembered window capture template"; Filter = "profile_remembered_window_capture_template_resolves_and_writes_frame_on_windows_desktop" },
    @{ Name = "Desktop smoke: profile monitoring workflow"; Filter = "profile_monitoring_session_records_template_hit_on_windows_desktop" },
    @{ Name = "Desktop smoke: profile window workflow"; Filter = "profile_window_scan_workflow_records_template_hit_on_windows_desktop" },
    @{ Name = "Desktop smoke: one-shot window scan"; Filter = "one_shot_scan_captures_window_and_writes_evidence" },
    @{ Name = "Desktop smoke: monitoring session"; Filter = "session_start_runs_ticks_and_stop_joins_worker" },
    @{ Name = "Desktop smoke: window monitoring session"; Filter = "session_start_scans_window_source_and_writes_evidence" },
    @{ Name = "Desktop smoke: app-window enumeration"; Filter = "list_app_windows_enumerates_without_panic_on_windows_desktop" },
    @{ Name = "Desktop smoke: app-window preview capture"; Filter = "capture_first_app_window_preview_on_windows_desktop" },
    @{ Name = "Desktop smoke: app-window frame capture"; Filter = "capture_first_app_window_frame_on_windows_desktop" },
    @{ Name = "Desktop smoke: real DWM thumbnail"; Filter = "real_dwm_thumbnail_registers_updates_and_clears_on_windows_desktop" }
)
$desktopSmokeGateFilters = @($desktopSmokeGates | ForEach-Object { [string]$_.Filter })
$requiredWorkspaceGateTests = @(
    "benchmark_large_frame_many_template_scan",
    "benchmark_large_frame_textured_template_scan",
    "benchmark_production_profile_template_scan"
) + $desktopSmokeGateFilters
$requiredOcrFeatureGateTests = @(
    "native_ocr_real_model_probe_initializes_from_external_assets",
    "native_ocr_real_model_recognizes_smoke_png",
    "native_ocr_real_model_keeps_results_after_plan_eviction",
    "native_ocr_real_model_measures_recognition_plan_churn"
)
$ocrDependencyTreeCrates = @("pure-onnx-ocr", "tract-onnx")

function Invoke-CheckedStep {
    param([string]$Name, [string]$WorkingDirectory, [scriptblock]$Script)
    Write-Host ""
    Write-Host "==> $Name"
    Push-Location $WorkingDirectory
    $oldErrorActionPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        & $Script
        if ($LASTEXITCODE -ne 0) { throw "$Name failed with exit code $LASTEXITCODE" }
    } finally {
        $ErrorActionPreference = $oldErrorActionPreference
        Pop-Location
    }
}

function Invoke-CapturedStep {
    param([string]$Name, [string]$WorkingDirectory, [scriptblock]$Script, [switch]$SuppressOutput)
    Write-Host ""
    Write-Host "==> $Name"
    Push-Location $WorkingDirectory
    $oldErrorActionPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $output = & $Script 2>&1
        $exitCode = $LASTEXITCODE
        if (-not $SuppressOutput -or $exitCode -ne 0) { $output | ForEach-Object { Write-Host $_ } }
        if ($exitCode -ne 0) { throw "$Name failed with exit code $exitCode" }
        return ($output | Out-String)
    } finally {
        $ErrorActionPreference = $oldErrorActionPreference
        Pop-Location
    }
}

function Assert-MinimumCount {
    param([string]$Name, [int]$Actual, [int]$Minimum)
    if ($Actual -lt $Minimum) { throw "$Name count $Actual is below required baseline $Minimum" }
}

function Assert-OutputContainsNames {
    param([string]$Name, [string]$Output, [string[]]$RequiredNames)
    $missing = @($RequiredNames | Where-Object { -not $Output.Contains($_) })
    if ($missing.Count -gt 0) { throw "$Name output is missing required gate test names: $($missing -join ', ')" }
}

function Get-CargoLibTestCounts {
    param([string]$Output, [string]$CrateExeName)
    $escaped = [regex]::Escape($CrateExeName)
    $pattern = "(?s)Running unittests src[\\/]lib\.rs \(target[\\/]debug[\\/]deps[\\/]$escaped-[^)]*\.exe\).*?test result: ok\. (\d+) passed; \d+ failed; (\d+) ignored;"
    $match = [regex]::Match($Output, $pattern)
    if (-not $match.Success) { throw "Could not find cargo test summary for $CrateExeName" }
    return [pscustomobject]@{ Passed = [int]$match.Groups[1].Value; Ignored = [int]$match.Groups[2].Value }
}

function Get-FirstCargoPassedCount {
    param([string]$Output)
    $match = [regex]::Match($Output, "test result: ok\. (\d+) passed;")
    if ($match.Success) { return [int]$match.Groups[1].Value }
    $failed = [regex]::Match($Output, "test result: FAILED\. (\d+) passed; (\d+) failed;")
    if ($failed.Success) { throw "Cargo tests failed: $($failed.Groups[1].Value) passed, $($failed.Groups[2].Value) failed" }
    throw "Could not find cargo passed test count"
}

function Get-NodeTestPassedCount {
    param([string]$Output)
    $matches = [regex]::Matches($Output, "(?m)^\S*\s*pass\s+(\d+)\s*$")
    if ($matches.Count -eq 0) { throw "Could not find frontend passed test count (expected node --test TAP '# pass N' summary)" }
    return [int]$matches[$matches.Count - 1].Groups[1].Value
}

function Get-BuildInfoPath {
    param([string]$ExePath)
    return [IO.Path]::ChangeExtension($ExePath, ".build-info.json")
}

function Get-ExeSha256 {
    param([string]$ExePath)
    if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) {
        return (Get-FileHash -Algorithm SHA256 -LiteralPath $ExePath).Hash.ToLowerInvariant()
    }
    $stream = [IO.File]::OpenRead($ExePath)
    try {
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            return -join ($sha256.ComputeHash($stream) | ForEach-Object { $_.ToString("x2") })
        } finally { $sha256.Dispose() }
    } finally { $stream.Dispose() }
}

function Write-ReleaseBuildInfo {
    param([string]$ExePath, [string]$Flavor)
    $exeItem = Get-Item -LiteralPath $ExePath
    [ordered]@{
        executable = $exeItem.Name
        flavor = $Flavor
        executableBytes = $exeItem.Length
        executableSha256 = Get-ExeSha256 $exeItem.FullName
        builtUtc = (Get-Date).ToUniversalTime().ToString("o")
        buildFlavorEnv = "SCREENWATCH_BUILD_FLAVOR"
        compiledBuildFlavorEnv = "SCREENWATCH_COMPILED_BUILD_FLAVOR"
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Get-BuildInfoPath $exeItem.FullName) -Encoding UTF8
}

function Assert-ReleaseBuildInfo {
    param([string]$ExePath, [string]$Flavor = "")
    $buildInfoPath = Get-BuildInfoPath $ExePath
    if (-not (Test-Path -LiteralPath $buildInfoPath)) { throw "release build info is missing at $buildInfoPath" }
    $exeItem = Get-Item -LiteralPath $ExePath
    $buildInfo = Get-Content -LiteralPath $buildInfoPath -Raw | ConvertFrom-Json
    if ($Flavor -and $buildInfo.flavor -ne $Flavor) { throw "release build info flavor '$($buildInfo.flavor)' does not match expected '$Flavor'" }
    if ($buildInfo.executable -ne $exeItem.Name) { throw "release build info executable mismatch" }
    if ([int64]$buildInfo.executableBytes -ne $exeItem.Length) { throw "release build info executableBytes mismatch" }
    if ([string]$buildInfo.executableSha256 -ne (Get-ExeSha256 $exeItem.FullName)) { throw "release build info hash does not match current executable" }
    return $buildInfo
}

function Assert-LiteExeSize {
    param([long]$TauriBytes, [long]$MaxBytes)
    if ($MaxBytes -gt 0 -and $TauriBytes -gt $MaxBytes) {
        throw "Tauri lite exe size $TauriBytes bytes exceeds guardrail $MaxBytes bytes (15 MiB)"
    }
}

function Get-PeSubsystem {
    param([string]$Path)
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $reader = [IO.BinaryReader]::new($stream)
        $stream.Seek(0x3c, [IO.SeekOrigin]::Begin) | Out-Null
        $peOffset = $reader.ReadInt32()
        if ($peOffset -le 0 -or $peOffset -gt ($stream.Length - 96)) { throw "invalid PE header offset $peOffset" }
        $stream.Seek($peOffset, [IO.SeekOrigin]::Begin) | Out-Null
        if ($reader.ReadUInt32() -ne 0x00004550) { throw "invalid PE signature" }
        $optionalHeaderOffset = $peOffset + 24
        $stream.Seek($optionalHeaderOffset, [IO.SeekOrigin]::Begin) | Out-Null
        $magic = $reader.ReadUInt16()
        if ($magic -ne 0x10b -and $magic -ne 0x20b) { throw "unsupported PE optional-header magic" }
        $stream.Seek($optionalHeaderOffset + 68, [IO.SeekOrigin]::Begin) | Out-Null
        return [int]$reader.ReadUInt16()
    } finally { $stream.Dispose() }
}

function Get-PeSubsystemName {
    param([int]$Subsystem)
    switch ($Subsystem) { 2 { "WindowsGui"; break }; 3 { "WindowsConsole"; break }; default { "Other($Subsystem)" } }
}

function Assert-WindowsGuiSubsystem {
    param([string]$Path, [string]$Label)
    $subsystem = Get-PeSubsystem $Path
    if ($subsystem -ne 2) { throw "$Label must be Windows GUI subsystem, got $(Get-PeSubsystemName $subsystem) ($subsystem)" }
    return [pscustomobject]@{ Path = $Path; Subsystem = $subsystem; Name = Get-PeSubsystemName $subsystem }
}

function Assert-OcrDependencyTrees {
    param([string]$LiteTreeOutput, [string]$FullTreeOutput, [string[]]$OcrCrateNames)
    foreach ($crateName in $OcrCrateNames) {
        if ($LiteTreeOutput.Contains($crateName)) { throw "Tauri lite dependency tree must not include OCR crate '$crateName'" }
        if (-not $FullTreeOutput.Contains($crateName)) { throw "Tauri full dependency tree must include OCR crate '$crateName'" }
    }
}

function Assert-ExternalOcrAssetBoundary {
    param([string]$ProjectRoot)
    $trackedAssets = @(& git -C $ProjectRoot ls-files -- "*.onnx" "ppocrv5_dict.txt")
    if ($LASTEXITCODE -ne 0) { throw "git ls-files failed while checking tracked OCR assets" }
    $trackedAssets = @($trackedAssets | Where-Object { $_ })
    if ($trackedAssets.Count -gt 0) {
        throw "OCR model assets must stay external; tracked assets found: $($trackedAssets -join ', ')"
    }

    $configPath = Join-Path $ProjectRoot "src-tauri\tauri.conf.json"
    $configText = Get-Content -LiteralPath $configPath -Raw
    if ($configText -match "(?i)\.onnx|ppocrv5_dict\.txt") {
        throw "Tauri bundle config must not reference OCR model assets"
    }
    $config = $configText | ConvertFrom-Json
    foreach ($propertyName in @("resources", "externalBin")) {
        $property = $config.bundle.PSObject.Properties[$propertyName]
        if ($null -eq $property) { continue }
        $values = @($property.Value) | Where-Object { $null -ne $_ -and [string]$_ -ne "" }
        if ($values.Count -gt 0) {
            throw "Tauri bundle.$propertyName must stay empty for the external OCR asset boundary"
        }
    }
}

function Assert-DeliveryArtifact {
    param(
        [string]$DeliveryDir,
        [string]$DeliveryExe,
        [string]$ExpectedExePath = "",
        [switch]$Required
    )
    if (-not (Test-Path -LiteralPath $DeliveryDir)) {
        if ($Required) { throw "Required delivery directory is missing at $DeliveryDir" }
        return $null
    }

    # Versioned delivery subdirectories can coexist with an executable still in use.
    $allowedFiles = @("ScreenWatchOCRTauri.exe", "ScreenWatchOCRTauri.build-info.json", "ScreenWatchOCRTauri-lite-setup.exe")
    $unexpectedFiles = @(Get-ChildItem -LiteralPath $DeliveryDir -Force -File | Where-Object { $_.Name -notin $allowedFiles })
    $deliveryItem = if (Test-Path -LiteralPath $DeliveryExe) { Get-Item -LiteralPath $DeliveryExe } else { $null }
    if ($null -eq $deliveryItem -or $deliveryItem.PSIsContainer) {
        throw "Delivery executable is missing at $DeliveryExe"
    }
    if ($unexpectedFiles.Count -gt 0) {
        throw "Unexpected delivery files in ${DeliveryDir}: $($unexpectedFiles.Name -join ', ')"
    }
    if ($Required -or (Test-Path -LiteralPath (Get-BuildInfoPath $DeliveryExe))) {
        $null = Assert-ReleaseBuildInfo -ExePath $DeliveryExe -Flavor "lite"
    }

    Assert-LiteExeSize -TauriBytes $deliveryItem.Length -MaxBytes $MaxTauriLiteExeBytes
    $subsystem = Assert-WindowsGuiSubsystem -Path $deliveryItem.FullName -Label "release-single delivery exe"
    $hash = Get-ExeSha256 $deliveryItem.FullName
    if ($ExpectedExePath) {
        if (-not (Test-Path -LiteralPath $ExpectedExePath)) {
            throw "Expected lite release executable is missing at $ExpectedExePath"
        }
        $expectedHash = Get-ExeSha256 $ExpectedExePath
        if ($hash -ne $expectedHash) {
            throw "release-single delivery hash does not match the current lite release executable"
        }
    }
    return [pscustomobject]@{
        Path = $deliveryItem.FullName
        Bytes = $deliveryItem.Length
        Sha256 = $hash
        Subsystem = $subsystem.Name
    }
}

$summary = [ordered]@{
    projectRoot = $ProjectRootPath
    projectContract = $null
    fmt = $null
    clippyDefault = $null
    clippyOcr = $null
    rustCoreTests = $null
    tauriTests = $null
    ocrFeatureTests = $null
    ocrDependencyTree = $null
    externalOcrAssets = $null
    frontendTests = if ($SkipFrontend) { "skipped" } else { $null }
    frontendBuild = if ($SkipFrontend) { "skipped" } else { $null }
    releaseBuild = if ($SkipRelease) { "skipped" } else { $null }
    releaseBuildInfo = $null
    liteExeBytes = $null
    liteSizeGate = if ($SkipRelease) { "skipped" } else { $null }
    windowsGuiSubsystem = $null
    desktopSmoke = $null
    ocrSmoke = $null
    templateBenchmark = $null
    packagedSmoke = $null
    portablePackage = $null
    fullPortablePackage = $null
    deliveryArtifact = $null
    verifyProject = "passed"
}

Invoke-CheckedStep -Name "Cargo fmt --check" -WorkingDirectory $ProjectRootPath -Script { cargo fmt --all -- --check }
$summary.fmt = "passed"

Invoke-CheckedStep -Name "Self-contained project contract audit" -WorkingDirectory $ProjectRootPath -Script {
    npm run audit:project-contract
}
$summary.projectContract = "passed"

Invoke-CheckedStep -Name "Clippy workspace default (all targets, -D warnings)" -WorkingDirectory $ProjectRootPath -Script {
    cargo clippy --workspace --all-targets -- -D warnings
}
$summary.clippyDefault = "passed"

Invoke-CheckedStep -Name "Clippy workspace OCR features (all targets, -D warnings)" -WorkingDirectory $ProjectRootPath -Script {
    cargo clippy -p screen-watch-core -p screen-watch-ocr-tauri --features ocr --all-targets -- -D warnings
}
$summary.clippyOcr = "passed"

$rustWorkspaceOutput = Invoke-CapturedStep -Name "Rust workspace tests" -WorkingDirectory $ProjectRootPath -Script { cargo test --workspace }
$coreCounts = Get-CargoLibTestCounts $rustWorkspaceOutput "screen_watch_core"
$tauriCounts = Get-CargoLibTestCounts $rustWorkspaceOutput "screen_watch_ocr_tauri"
Assert-MinimumCount "Rust core test" $coreCounts.Passed $MinimumRustCoreTests
Assert-MinimumCount "Tauri shell/backend test" $tauriCounts.Passed $MinimumTauriTests
Assert-OutputContainsNames "Rust workspace manual/real gate" $rustWorkspaceOutput $requiredWorkspaceGateTests
$summary.rustCoreTests = "$($coreCounts.Passed) passed, $($coreCounts.Ignored) ignored"
$summary.tauriTests = "$($tauriCounts.Passed) passed, $($tauriCounts.Ignored) ignored"

$ocrOutput = Invoke-CapturedStep -Name "Rust OCR feature tests" -WorkingDirectory $ProjectRootPath -Script {
    cargo test -p screen-watch-core --features ocr ocr
}
$ocrPassed = Get-FirstCargoPassedCount $ocrOutput
Assert-MinimumCount "Rust OCR feature test" $ocrPassed $MinimumOcrFeatureTests
Assert-OutputContainsNames "Rust OCR real-model gate" $ocrOutput $requiredOcrFeatureGateTests
$summary.ocrFeatureTests = "$ocrPassed passed"

Invoke-CheckedStep -Name "Compile vendored OCR plan cache tests" -WorkingDirectory $ProjectRootPath -Script {
    rustc --edition=2021 --test vendor/pure-onnx-ocr/src/plan_cache.rs -o target/ocr-plan-cache-tests.exe
}
Invoke-CheckedStep -Name "Bounded OCR plan cache and eviction tests" -WorkingDirectory $ProjectRootPath -Script {
    & (Join-Path $ProjectRootPath "target/ocr-plan-cache-tests.exe")
}
$summary.ocrPlanCacheTests = "passed"

$liteDependencyTreeOutput = Invoke-CapturedStep -Name "Tauri default/lite OCR dependency tree" -WorkingDirectory $ProjectRootPath -Script {
    cargo tree -p screen-watch-ocr-tauri
} -SuppressOutput
$fullDependencyTreeOutput = Invoke-CapturedStep -Name "Tauri full OCR dependency tree" -WorkingDirectory $ProjectRootPath -Script {
    cargo tree -p screen-watch-ocr-tauri --features ocr
} -SuppressOutput
Assert-OcrDependencyTrees $liteDependencyTreeOutput $fullDependencyTreeOutput $ocrDependencyTreeCrates
$summary.ocrDependencyTree = "lite excludes, full includes"
Assert-ExternalOcrAssetBoundary -ProjectRoot $ProjectRootPath
$summary.externalOcrAssets = "not tracked or bundled"

if (-not $SkipFrontend) {
    $frontendTestOutput = Invoke-CapturedStep -Name "Frontend unit tests" -WorkingDirectory $ProjectRootPath -Script { npm run test:frontend }
    $frontendPassed = Get-NodeTestPassedCount $frontendTestOutput
    Assert-MinimumCount "Frontend unit test" $frontendPassed $MinimumFrontendTests
    $summary.frontendTests = "$frontendPassed passed"
    Invoke-CheckedStep -Name "Frontend production build" -WorkingDirectory $ProjectRootPath -Script { npm run build }
    $summary.frontendBuild = "passed"
}

if (-not $SkipRelease) {
    Invoke-CheckedStep -Name "Tauri lite app build" -WorkingDirectory $ProjectRootPath -Script {
        $oldFlavor = $env:SCREENWATCH_BUILD_FLAVOR
        try {
            $env:SCREENWATCH_BUILD_FLAVOR = "lite"
            npx tauri build --no-bundle --ci
        } finally {
            $env:SCREENWATCH_BUILD_FLAVOR = $oldFlavor
        }
    }
    if (-not (Test-Path -LiteralPath $TauriExe)) {
        throw "Tauri lite build did not produce release executable at $TauriExe"
    }
    Write-ReleaseBuildInfo -ExePath $TauriExe -Flavor "lite"
    $buildInfo = Assert-ReleaseBuildInfo -ExePath $TauriExe -Flavor "lite"
    $summary.releaseBuild = "passed"
    $summary.releaseBuildInfo = "$($buildInfo.flavor), sha256 recorded"
    $liteExeBytes = (Get-Item -LiteralPath $TauriExe).Length
    Assert-LiteExeSize -TauriBytes $liteExeBytes -MaxBytes $MaxTauriLiteExeBytes
    $subsystemInfo = Assert-WindowsGuiSubsystem -Path $TauriExe -Label "Tauri lite release exe"
    $summary.liteExeBytes = $liteExeBytes
    $summary.liteSizeGate = "passed"
    $summary.windowsGuiSubsystem = "$($subsystemInfo.Name) ($($subsystemInfo.Subsystem))"
    $expectedDeliveryExe = $TauriExe
}

if ($IncludeDesktopSmoke) {
    foreach ($gate in $desktopSmokeGates) {
        $filter = $gate.Filter
        $name = $gate.Name
        Invoke-CheckedStep -Name $name -WorkingDirectory $ProjectRootPath -Script {
            cargo test -p screen-watch-ocr-tauri $filter -- --ignored
        }
    }
    $summary.desktopSmoke = "$($desktopSmokeGates.Count) gates"
}

if ($IncludeOcrSmoke) {
    $ocrSmokeArgs = @("-ExecutionPolicy", "Bypass", "-File", "scripts\ocr-smoke.ps1")
    if ($OcrModelDir) { $ocrSmokeArgs += @("-ModelDir", $OcrModelDir) }
    if ($OcrSmokeImage) { $ocrSmokeArgs += @("-Image", $OcrSmokeImage) }
    if ($OcrSmokeExpect) { $ocrSmokeArgs += @("-Expect", $OcrSmokeExpect) }
    Invoke-CheckedStep -Name "OCR real model smoke" -WorkingDirectory $ProjectRootPath -Script {
        powershell @ocrSmokeArgs
    }
    $summary.ocrSmoke = if ($OcrSmokeImage -and $OcrSmokeExpect) { "probe and recognition" } else { "probe" }
}

if ($IncludeTemplateBenchmark) {
    $templateBenchmarkArgs = @("-ExecutionPolicy", "Bypass", "-File", "scripts\template-benchmark.ps1")
    if ($TemplateBenchmarkMaxMs -gt 0) { $templateBenchmarkArgs += @("-MaxMs", [string]$TemplateBenchmarkMaxMs) }
    Invoke-CheckedStep -Name "Template benchmark" -WorkingDirectory $ProjectRootPath -Script {
        powershell @templateBenchmarkArgs
    }
    $summary.templateBenchmark = if ($TemplateBenchmarkMaxMs -gt 0) { "ran with max ${TemplateBenchmarkMaxMs}ms" } else { "ran" }
}

if ($IncludePackagedSmoke) {
    if (-not (Test-Path -LiteralPath $TauriExe)) {
        throw "Packaged smoke requires a release executable at $TauriExe"
    }
    $packagedSmokeArgs = @(
        "-ExecutionPolicy", "Bypass", "-File", "scripts\packaged-smoke.ps1",
        "-ExePath", $TauriExe, "-StartupWaitSeconds", [string]$PackagedSmokeStartupWaitSeconds
    )
    Invoke-CheckedStep -Name "Packaged tray/start-minimized smoke" -WorkingDirectory $ProjectRootPath -Script {
        powershell @packagedSmokeArgs
    }
    $summary.packagedSmoke = "ran"
}

if ($IncludePortablePackage) {
    $packageOutput = Invoke-CapturedStep -Name "Tauri lite portable package" -WorkingDirectory $ProjectRootPath -Script {
        powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1 -Flavor lite -SkipBuild
    } -SuppressOutput
    if ($packageOutput -notmatch "packagePath:\s*(.+)") { throw "Could not find portable package path in output" }
    $summary.portablePackage = $Matches[1].Trim()
}

if ($IncludeFullPortablePackage) {
    $packageOutput = Invoke-CapturedStep -Name "Tauri full portable package" -WorkingDirectory $ProjectRootPath -Script {
        powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1 -Flavor full
    } -SuppressOutput
    if ($packageOutput -notmatch "packagePath:\s*(.+)") { throw "Could not find full portable package path in output" }
    $summary.fullPortablePackage = $Matches[1].Trim()
}

if ($SkipRelease -and (Test-Path -LiteralPath $TauriExe)) {
    $existingBuildInfo = Assert-ReleaseBuildInfo -ExePath $TauriExe
    if ($existingBuildInfo.flavor -eq "lite") {
        $existingBytes = (Get-Item -LiteralPath $TauriExe).Length
        Assert-LiteExeSize -TauriBytes $existingBytes -MaxBytes $MaxTauriLiteExeBytes
        $existingSubsystem = Assert-WindowsGuiSubsystem -Path $TauriExe -Label "existing release exe"
        $summary.releaseBuildInfo = "$($existingBuildInfo.flavor) (existing), sha256 recorded"
        $summary.liteExeBytes = $existingBytes
        $summary.liteSizeGate = "passed (existing)"
        $summary.windowsGuiSubsystem = "$($existingSubsystem.Name) ($($existingSubsystem.Subsystem))"
        $expectedDeliveryExe = $TauriExe
    } else {
        $existingSubsystem = Assert-WindowsGuiSubsystem -Path $TauriExe -Label "existing release exe"
        $summary.releaseBuildInfo = "$($existingBuildInfo.flavor) (existing); lite size gate skipped"
        $summary.windowsGuiSubsystem = "$($existingSubsystem.Name) ($($existingSubsystem.Subsystem))"
    }
}

if ($RequireDeliveryArtifact -and -not $expectedDeliveryExe) {
    throw "-RequireDeliveryArtifact needs a current lite target release and matching build-info"
}
$deliveryExpectedExe = if ($RequireDeliveryArtifact) { $expectedDeliveryExe } else { "" }
$deliveryArtifact = Assert-DeliveryArtifact `
    -DeliveryDir $ReleaseSingleDir `
    -DeliveryExe $ReleaseSingleExe `
    -ExpectedExePath $deliveryExpectedExe `
    -Required:$RequireDeliveryArtifact
if ($null -ne $deliveryArtifact) {
    $summary.deliveryArtifact = "$($deliveryArtifact.Bytes) bytes, sha256 $($deliveryArtifact.Sha256), $($deliveryArtifact.Subsystem)"
} else {
    $summary.deliveryArtifact = "not present (optional)"
}

Write-Host ""
Write-Host "==> verify-project summary"
$summary.GetEnumerator() | ForEach-Object { Write-Host ("{0}: {1}" -f $_.Key, $_.Value) }
