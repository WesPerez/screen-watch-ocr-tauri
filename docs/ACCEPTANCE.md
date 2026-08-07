# Acceptance

This document defines the current acceptance boundary for the standalone Tauri
application.

## Automated Gate

Run:

```powershell
npm run verify
```

The command must complete with exit code `0` and enforce:

- `cargo fmt --all -- --check`
- `npm run audit:project-contract`
- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo clippy -p screen-watch-core -p screen-watch-ocr-tauri --features ocr --all-targets -- -D warnings`
- Rust workspace tests with at least 139 core and 112 Tauri passing tests
- OCR feature tests with at least 28 passing tests
- Frontend tests with at least 105 passing tests
- Frontend production build
- Lite dependency tree excludes `pure-onnx-ocr` and `tract-onnx`
- Full dependency tree includes `pure-onnx-ocr` and `tract-onnx`
- No OCR model asset is tracked or referenced by the Tauri bundle config
- Lite release executable is no larger than 15 MiB
- Release executable uses the Windows GUI PE subsystem
- Release build-info hash matches the executable
- Frontend invokes, Tauri handler registration, static DOM IDs, script
  entrypoints, and documented npm commands remain internally consistent

## Functional Acceptance

- Profiles can select screen regions, concrete windows, and remembered app windows.
- One-shot scans and persistent monitoring write evidence and update hit counts.
- Missing or late-start remembered windows are reported without losing configuration.
- Template import, clipboard paste, reorder, enable/disable, delete, and capture work.
- Close hides to the tray; explicit exit terminates the application.
- A second instance wakes the existing main window.
- Window position, logical client size, maximized state, monitor, and scale persist.
- Restored placement is clamped to the available monitor work area.
- Lite builds reject OCR targets with an explicit unavailable reason.
- Full builds keep OCR models external and report per-file readiness.

## Packaged Acceptance

Run after a lite release build:

```powershell
npm run packaged:smoke
npm run tray:smoke
npm run webview:visual:smoke
npm run verify -- -SkipRelease -RequireDeliveryArtifact
```

The packaged smoke must verify start-minimized, data migration, close-to-tray,
single-instance wake, placement persistence, and two process restart cycles.
WebView smoke output stays under ignored `target` paths and does not modify
tracked documentation.

The delivery directory must contain only `ScreenWatchOCRTauri.exe`, and its
hash must match the current lite target release.

## Current Deliverable

- File: `release-single\ScreenWatchOCRTauri.exe`
- Flavor: lite
- Size: 5,970,944 bytes
- SHA-256: `65834BBA2080771104FC44719EB1FC81B242A602C39738378FF9F70F24E0139D`
- PE subsystem: WindowsGui (2)

## Remaining Manual Boundaries

- Broad third-party window-class compatibility
- Multi-monitor hot-plug during login and restore
- Long production monitoring soak under representative workloads
- Real OCR accuracy across the intended image corpus and model set
- Actual speaker output and user-selected volume on target hardware
