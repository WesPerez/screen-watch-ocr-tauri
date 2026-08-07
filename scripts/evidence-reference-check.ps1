param(
    [string]$ProjectRoot = "",
    [switch]$SelfTest
)

$ErrorActionPreference = "Stop"
$PSDefaultParameterValues["Get-Content:Encoding"] = "UTF8"

$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ProjectRoot) {
    $ProjectRoot = Join-Path $ScriptRoot ".."
}
$ProjectRootPath = (Resolve-Path $ProjectRoot).Path

$HistoryManifestRelativePath = "docs/evidence-reference-history.json"
$ReferencePatterns = @(
    # Evidence records are produced on Windows and use explicit backslash
    # paths. Keep the grammar narrow so prose such as "target/settings" is
    # not mistaken for a local artifact reference.
    "docs\\manual-gate-evidence\\logs\\[^`\s;,]+",
    "target\\[^`\s;,]+",
    "release-single\\ScreenWatchOCRTauri\.exe"
)

function Normalize-DocumentPath {
    param([string]$Value)

    if ($null -eq $Value) {
        return ""
    }
    return (($Value.Trim() -replace "\\", "/").TrimStart("/"))
}

function Normalize-Reference {
    param([string]$Value)

    if ($null -eq $Value) {
        return ""
    }
    return ($Value.Trim() -replace "/", "\")
}

function Get-EvidenceDocuments {
    param([string]$Root)

    $documents = @()
    $manualEvidenceDir = Join-Path $Root "docs\manual-gate-evidence"
    if (Test-Path -LiteralPath $manualEvidenceDir -PathType Container) {
        foreach ($file in Get-ChildItem -LiteralPath $manualEvidenceDir -Filter "*.md" -File) {
            $documents += [pscustomobject]@{
                FullPath = $file.FullName
                RelativePath = "docs/manual-gate-evidence/$($file.Name)"
            }
        }
    }

    $docsDir = Join-Path $Root "docs"
    if (Test-Path -LiteralPath $docsDir -PathType Container) {
        foreach ($file in Get-ChildItem -LiteralPath $docsDir -Filter "VERIFICATION_RUN_*.md" -File) {
            $documents += [pscustomobject]@{
                FullPath = $file.FullName
                RelativePath = "docs/$($file.Name)"
            }
        }
    }

    return @($documents | Sort-Object RelativePath)
}

function Get-DocumentReferences {
    param(
        [string]$DocumentPath,
        [string]$Text
    )

    $references = @{}
    foreach ($pattern in $ReferencePatterns) {
        foreach ($match in [regex]::Matches($Text, $pattern)) {
            $reference = Normalize-Reference $match.Value
            $reference = $reference.TrimEnd(".", ",", ";", ")", ":", [char]0x60)

            # A glob in the runbook describes a family of temporary outputs,
            # rather than naming a local path that the contract can validate.
            if ($reference -eq "target\installer-smoke*") {
                continue
            }
            if ($reference) {
                $references[$reference] = $true
            }
        }
    }

    return [pscustomobject]@{
        Document = (Normalize-DocumentPath $DocumentPath)
        References = @($references.Keys | Sort-Object)
    }
}

function Test-SupportedReference {
    param([string]$Reference)

    if (-not $Reference -or
        $Reference.StartsWith("\") -or
        $Reference -match "^[A-Za-z]:") {
        return $false
    }
    if ($Reference -match "(^|\\)\.\.(\\|$)") {
        return $false
    }

    return (
        $Reference -match "^docs\\manual-gate-evidence\\logs\\[^`\s;,]+$" -or
        $Reference -match "^target\\[^`\s;,]+$" -or
        $Reference -match "^release-single\\ScreenWatchOCRTauri\.exe$"
    )
}

function Test-SupportedHistoricalReference {
    param([string]$Reference)

    if (-not (Test-SupportedReference $Reference)) {
        return $false
    }
    return (
        $Reference -match "^docs\\manual-gate-evidence\\logs\\[^`\s;,]+$" -or
        $Reference -match "^target\\[^`\s;,]+$"
    )
}

function Read-HistoryManifest {
    param([string]$Root)

    $manifestPath = Join-Path $Root ($HistoryManifestRelativePath -replace "/", "\")
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "Evidence history manifest is missing: $manifestPath"
    }

    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    } catch {
        throw "Evidence history manifest is not valid JSON: $manifestPath. $($_.Exception.Message)"
    }

    if ($null -eq $manifest -or [int]$manifest.version -ne 1) {
        throw "Evidence history manifest must declare version 1: $manifestPath"
    }
    if ([string]::IsNullOrWhiteSpace([string]$manifest.status) -or
        [string]$manifest.status -ne "historical-cleaned") {
        throw "Evidence history manifest status must be historical-cleaned: $manifestPath"
    }
    if ([string]::IsNullOrWhiteSpace([string]$manifest.recordedOn) -or
        [string]$manifest.recordedOn -notmatch "^\d{4}-\d{2}-\d{2}$") {
        throw "Evidence history manifest recordedOn must be an ISO date: $manifestPath"
    }
    if ([string]::IsNullOrWhiteSpace([string]$manifest.reason)) {
        throw "Evidence history manifest reason must be non-empty: $manifestPath"
    }
    if (@($manifest.entries).Count -eq 0) {
        throw "Evidence history manifest must contain at least one entry: $manifestPath"
    }

    return $manifest
}

function Test-EvidenceReferenceContract {
    param([string]$Root)

    $documents = @(Get-EvidenceDocuments $Root)
    $documentMap = @{}
    $parsedReferences = @{}
    foreach ($document in $documents) {
        $documentKey = Normalize-DocumentPath $document.RelativePath
        if ($documentMap.ContainsKey($documentKey)) {
            throw "Duplicate evidence document path: $documentKey"
        }
        $documentMap[$documentKey] = $document
        $parsed = Get-DocumentReferences $documentKey (Get-Content -LiteralPath $document.FullPath -Raw)
        $referenceMap = @{}
        foreach ($reference in @($parsed.References)) {
            $referenceMap[$reference] = $true
        }
        $parsedReferences[$documentKey] = $referenceMap
    }

    $manifest = Read-HistoryManifest $Root
    $allowlisted = @{}
    foreach ($entry in @($manifest.entries)) {
        if ($null -eq $entry) {
            throw "Evidence history manifest contains a null entry"
        }
        $documentKey = Normalize-DocumentPath ([string]$entry.document)
        if (-not $documentMap.ContainsKey($documentKey)) {
            throw "Evidence history entry names an unscanned document: $documentKey"
        }
        $references = @($entry.references)
        if ($references.Count -eq 0) {
            throw "Evidence history entry has no references: $documentKey"
        }
        foreach ($rawReference in $references) {
            if ($rawReference -isnot [string]) {
                throw "Evidence history reference must be a string: $documentKey"
            }
            $reference = Normalize-Reference $rawReference
            if (-not (Test-SupportedReference $reference) -or
                -not (Test-SupportedHistoricalReference $reference)) {
                throw "Evidence history entry contains an unsupported historical reference: $documentKey -> $reference"
            }
            if (-not $parsedReferences[$documentKey].ContainsKey($reference)) {
                throw "Evidence history entry is not present in its document: $documentKey -> $reference"
            }
            $key = "$documentKey|$reference"
            if ($allowlisted.ContainsKey($key)) {
                throw "Duplicate evidence history entry: $documentKey -> $reference"
            }
            $allowlisted[$key] = $true
        }
    }

    $unresolved = @()
    $historicalMissing = @()
    $optionalMissing = @()
    $referenceCount = 0
    foreach ($documentKey in ($parsedReferences.Keys | Sort-Object)) {
        foreach ($reference in ($parsedReferences[$documentKey].Keys | Sort-Object)) {
            $referenceCount++
            $fullPath = Join-Path $Root $reference
            if (Test-Path -LiteralPath $fullPath) {
                continue
            }

            $item = [pscustomobject]@{
                Doc = $documentKey
                Reference = $reference
                Path = $fullPath
            }
            $key = "$documentKey|$reference"
            if ($allowlisted.ContainsKey($key)) {
                $historicalMissing += $item
            } elseif ($reference -eq "release-single\ScreenWatchOCRTauri.exe") {
                # The single-file executable is an ignored local delivery
                # artifact. Validate it when present, but do not make a clean
                # source checkout fail before a release is built.
                $optionalMissing += $item
            } else {
                $unresolved += $item
            }
        }
    }

    if (@($unresolved).Count -gt 0) {
        $unresolved |
            Sort-Object Doc, Reference -Unique |
            Format-Table -AutoSize |
            Out-String |
            Write-Host
        throw "evidenceReferenceCheck found $(@($unresolved).Count) unresolved current local reference(s)"
    }

    return [pscustomobject]@{
        DocumentCount = $documents.Count
        ReferenceCount = $referenceCount
        HistoricalMissingCount = @($historicalMissing).Count
        OptionalMissingCount = @($optionalMissing).Count
    }
}

function Invoke-EvidenceReferenceSelfTest {
    $tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("screen-watch-evidence-reference-" + [Guid]::NewGuid().ToString("N"))
    try {
        if (-not (Test-SupportedHistoricalReference "target\old\artifact.txt") -or
            (Test-SupportedHistoricalReference "target\..\escape.txt") -or
            (Test-SupportedHistoricalReference "release-single\ScreenWatchOCRTauri.exe")) {
            throw "Self-test expected only target/log references to support historical cleanup"
        }

        $manualDir = Join-Path $tempRoot "docs\manual-gate-evidence"
        $currentArtifact = Join-Path $tempRoot "target\current\artifact.txt"
        New-Item -ItemType Directory -Path $manualDir -Force | Out-Null
        New-Item -ItemType Directory -Path (Split-Path -Parent $currentArtifact) -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $manualDir "current.md") -Value "target\current\artifact.txt" -Encoding UTF8
        Set-Content -LiteralPath (Join-Path $manualDir "historical.md") -Value "target\old\artifact.txt" -Encoding UTF8
        Set-Content -LiteralPath (Join-Path $manualDir "deliverable.md") -Value "release-single\ScreenWatchOCRTauri.exe" -Encoding UTF8
        Set-Content -LiteralPath $currentArtifact -Value "current" -Encoding UTF8

        $manifest = [ordered]@{
            version = 1
            status = "historical-cleaned"
            recordedOn = "2026-08-07"
            reason = "self-test historical output"
            entries = @(
                [ordered]@{
                    document = "docs/manual-gate-evidence/historical.md"
                    references = @("target\old\artifact.txt")
                }
            )
        }
        $manifestPath = Join-Path $tempRoot ($HistoryManifestRelativePath -replace "/", "\")
        New-Item -ItemType Directory -Path (Split-Path -Parent $manifestPath) -Force | Out-Null
        $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

        Test-EvidenceReferenceContract $tempRoot | Out-Null

        Remove-Item -LiteralPath $currentArtifact -Force
        $missingCurrentFailed = $false
        try {
            Test-EvidenceReferenceContract $tempRoot 6>$null | Out-Null
        } catch {
            $missingCurrentFailed = $true
        }
        if (-not $missingCurrentFailed) {
            throw "Self-test expected an unallowlisted missing current reference to fail"
        }

        New-Item -ItemType File -Path $currentArtifact -Force | Out-Null
        $manifest.entries = @(
            [ordered]@{
                document = "docs/manual-gate-evidence/historical.md"
                references = @("target\old\artifact.txt")
            },
            [ordered]@{
                document = "docs/manual-gate-evidence/historical.md"
                references = @("target\old\artifact.txt")
            }
        )
        $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
        $duplicateEntryFailed = $false
        try {
            Test-EvidenceReferenceContract $tempRoot 6>$null | Out-Null
        } catch {
            $duplicateEntryFailed = $true
        }
        if (-not $duplicateEntryFailed) {
            throw "Self-test expected a duplicate history entry to fail"
        }

        $manifest.entries = @(
            [ordered]@{
                document = "docs/manual-gate-evidence/historical.md"
                references = @(
                    "target\old\artifact.txt",
                    "target\not-present-in-document.txt"
                )
            }
        )
        $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
        $orphanEntryFailed = $false
        try {
            Test-EvidenceReferenceContract $tempRoot 6>$null | Out-Null
        } catch {
            $orphanEntryFailed = $true
        }
        if (-not $orphanEntryFailed) {
            throw "Self-test expected an orphaned history entry to fail"
        }

        $manifest.entries = @(
            [ordered]@{
                document = "docs/manual-gate-evidence/deliverable.md"
                references = @("release-single\ScreenWatchOCRTauri.exe")
            }
        )
        $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
        $currentArtifactAllowlistFailed = $false
        try {
            Test-EvidenceReferenceContract $tempRoot 6>$null | Out-Null
        } catch {
            $currentArtifactAllowlistFailed = $true
        }
        if (-not $currentArtifactAllowlistFailed) {
            throw "Self-test expected a current deliverable reference to be rejected by the history manifest"
        }

        Write-Host "evidenceReferenceSelfTest: passed"
    } finally {
        if (Test-Path -LiteralPath $tempRoot) {
            Remove-Item -LiteralPath $tempRoot -Recurse -Force
        }
    }
}

if ($SelfTest) {
    Invoke-EvidenceReferenceSelfTest
    exit 0
}

$result = Test-EvidenceReferenceContract $ProjectRootPath
$message = (
    "evidenceReferenceCheck: passed ({0} documents, {1} parsed local references, {2} " +
    "historical cleaned references allowlisted"
) -f $result.DocumentCount, $result.ReferenceCount, $result.HistoricalMissingCount
if ($result.OptionalMissingCount -gt 0) {
    $message += ", $($result.OptionalMissingCount) optional current deliverable reference(s) absent"
}
$message += ")"
Write-Host $message
