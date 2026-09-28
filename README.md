# Screen Watch OCR Tauri

Standalone Windows screen and window monitoring application built with Rust,
Tauri, and a small web frontend. It can watch selected regions or application
windows, match image templates, save evidence, and optionally run OCR with
external model files.

The repository is self-contained. Building, testing, packaging, and smoke
verification do not require any sibling project or external source checkout.

## Features

- Screen-region and application-window capture.
- Template matching with scale ranges and configurable thresholds.
- One-shot scans and persistent monitoring sessions.
- Evidence screenshots and JSONL event history.
- Remembered application windows and late-start window recovery.
- System tray operation, close-to-tray, single-instance wake, and startup link.
- Versioned window placement persistence with DPI and monitor-aware restore.
- Optional native OCR feature with external PP-OCRv5-style model assets.
- Lite and full build flavors.

## Data Directory

For measured CPU changes, long-running monitoring limits and reproduction commands,
see the [2026-09-28 performance audit](docs/PERFORMANCE_AUDIT_20260928.md).

Application data is stored under `ScreenWatchOCR`:

- Windows: `%LOCALAPPDATA%\ScreenWatchOCR`
- macOS: `~/Library/Application Support/ScreenWatchOCR`
- Linux: `$XDG_DATA_HOME/ScreenWatchOCR` or `~/.local/share/ScreenWatchOCR`

Existing profile, state, template, and evidence formats remain supported. The
startup migration from a colocated `app_data` directory is non-destructive and
never overwrites an existing destination file.

## Requirements

- Windows 10 or Windows 11
- Microsoft Edge WebView2 Runtime
- Node.js and npm
- Rust stable toolchain with the MSVC target

Install frontend dependencies:

```powershell
npm install
```

## Development

```powershell
npm run tauri:dev
```

Frontend-only development:

```powershell
npm run dev
```

## Verification

Run the self-contained project gate:

```powershell
npm run verify
```

For a faster loop without frontend and release rebuilding:

```powershell
npm run verify -- -SkipFrontend -SkipRelease
```

The gate checks formatting, zero-warning Clippy, Rust workspace tests, OCR
feature tests, frontend tests/build, lite/full OCR dependency boundaries,
external model assets, the 15 MiB lite executable limit, build-info integrity,
the Windows GUI PE subsystem, frontend-to-Tauri command registration, static
DOM IDs, package script entrypoints, and documented npm commands.

Current automated baselines:

- Rust core: at least 146 passing tests.
- Tauri shell/backend: at least 122 passing tests.
- OCR feature subset: at least 28 passing tests.
- Frontend behavior: at least 112 passing tests.

Additional self-contained gates:

```powershell
npm run packaged:smoke
npm run tray:smoke
npm run webview:visual:smoke
npm run template:benchmark
npm run production:template:smoke
npm run ocr:smoke -- -SelfTestMissingModels
```

Detailed commands are listed in [docs/MANUAL_GATES.md](docs/MANUAL_GATES.md).

## Builds

Lite application and NSIS installer:

```powershell
npm run tauri:build:lite
```

This also refreshes the delivery executable at
`release-single\ScreenWatchOCRTauri.exe` and its SHA-256 build-info sidecar.
If that executable is running, choose a separate delivery directory for both
the build and its verification:

```powershell
$env:SCREENWATCH_DELIVERY_DIR = "release-single/performance-20260928"
npm run tauri:build:lite
npm run verify -- -SkipRelease -RequireDeliveryArtifact
```

Full application with the optional OCR module linked:

```powershell
npm run tauri:build:full
```

Portable packages:

```powershell
npm run package:portable:lite
npm run package:portable:full
```

The normal release executable is generated at:

```text
target\release\screen-watch-ocr-tauri.exe
```

The retained single-file delivery artifact is:

```text
release-single\ScreenWatchOCRTauri.exe
```

After packaging, require it to match the current lite release:

```powershell
npm run verify -- -SkipRelease -RequireDeliveryArtifact
```

The lite build keeps OCR models external and does not compile the OCR inference
dependency. The full build enables the `ocr` Cargo feature but still loads model
assets from disk.

## OCR Models

Default model directory:

```text
%LOCALAPPDATA%\ScreenWatchOCR\models\rapidocr
```

Override it with:

```powershell
$env:SCREENWATCH_OCR_MODEL_DIR = "D:\Models\rapidocr"
```

Required files for the native backend:

- `det.onnx`
- `rec.onnx`
- `ppocrv5_dict.txt`

Model readiness and backend initialization are visible in the application and
can be checked from the command line:

```powershell
npm run ocr:smoke -- -ModelDir "D:\Models\rapidocr"
npm run ocr:smoke -- -ModelDir "D:\Models\rapidocr" -Image ".\smoke.png" -Expect "READY"
```

## Current Delivery

The current performance release and its validation limits are documented in
[docs/PERFORMANCE_AUDIT_20260928.md](docs/PERFORMANCE_AUDIT_20260928.md).
