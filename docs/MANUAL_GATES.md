# Manual Gates

All commands in this runbook are self-contained within the Tauri repository.
Generated logs, screenshots, models, packages, and build outputs belong under
ignored `target` paths unless an explicit output path is supplied.

## Fast Project Gate

```powershell
npm run verify -- -SkipFrontend -SkipRelease
```

Use this after narrow Rust or script changes.

The verifier includes `npm run audit:project-contract`, which checks Tauri
command registration, static DOM IDs, script entrypoints, and documented npm
commands without using any external project.

## Full Project Gate

```powershell
npm run verify
```

This includes frontend production build and a lite no-bundle Tauri release.

## Desktop Backend Gates

Run the ignored real desktop tests on an interactive Windows desktop:

```powershell
npm run verify -- -SkipRelease -IncludeDesktopSmoke
```

These cover monitor capture, window capture, profile scans, monitoring sessions,
remembered windows, template capture, app-window enumeration, and DWM thumbnails.

## Packaged Smoke

Build first to exit any running copy from this checkout and replace the fixed
`release-single\ScreenWatchOCRTauri.exe` in place. Then verify and smoke-test
the same executable:

```powershell
npm run tauri:build:lite
npm run verify -- -SkipRelease -RequireDeliveryArtifact
npm run packaged:smoke -- -ExePath release-single/ScreenWatchOCRTauri.exe
```

Expected coverage:

- Windows GUI executable
- isolated app data and single-instance port
- start minimized
- non-destructive `app_data` migration
- close to tray
- second-instance wake
- placement save and two restart cycles

## Tray Smoke

```powershell
npm run tray:smoke
```

Verify show, monitoring presentation, icon availability, and explicit exit.

## WebView Smoke

```powershell
npm run webview:visual:smoke
```

Focused variants:

```powershell
npm run webview:clipboard:smoke
npm run webview:scan:smoke
npm run webview:ocr-lite:smoke
npm run webview:profile-compat:smoke
npm run webview:late-window:smoke
npm run webview:monitoring:smoke
npm run webview:monitoring:soak
npm run webview:layout:smoke
```

Pass `--record` only when ignored Markdown evidence under
`target\webview-visual-smoke-evidence` is useful. The default run does not write
tracked documentation.

## OCR Gates

Missing-model contract:

```powershell
npm run ocr:smoke -- -SelfTestMissingModels
```

Real model initialization and recognition:

```powershell
npm run ocr:smoke -- -ModelDir "D:\Models\rapidocr"
npm run ocr:smoke -- -ModelDir "D:\Models\rapidocr" -Image ".\smoke.png" -Expect "READY"
```

Generated English and Chinese corpus:

```powershell
npm run ocr:corpus:smoke
```

## Template Performance

Synthetic large-frame benchmarks:

```powershell
npm run template:benchmark
```

Production profile benchmark:

```powershell
npm run production:template:smoke
```

Use `-DataDir` or `-ProfilePath` to select an alternate dataset. The production
gate is Rust-only and does not invoke another implementation.

## Portable Packages

```powershell
npm run package:portable:lite
npm run package:portable:full
```

The package verifier checks executable identity, build-info hash, flavor, and
the external OCR model boundary.

## Evidence Checklist

For manual runs, record only what is needed for the current decision:

- command and exit code
- executable SHA-256 and PE subsystem
- test counts
- relevant screenshot or result path under `target`
- cleanup performed
- remaining risk
