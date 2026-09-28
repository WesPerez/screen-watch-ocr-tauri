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
- Rust workspace tests with at least 146 core and 122 Tauri passing tests
- OCR feature tests with at least 28 passing tests
- Frontend tests with at least 112 passing tests
- Vendored OCR plan-cache eviction and 48-hour sample-count stress tests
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

The selected delivery directory contains `ScreenWatchOCRTauri.exe` and its
`ScreenWatchOCRTauri.build-info.json` sidecar. Its hash must match the current
lite target release and the sidecar. The optional `ScreenWatchOCRTauri-lite-setup.exe`
installer is allowed; other top-level files are rejected. Versioned subdirectories
are separate deliveries and are not inspected by this gate. Set
`SCREENWATCH_DELIVERY_DIR` for both the build and verification when the default
executable is still running.

## Current Deliverable

See [the current performance audit](PERFORMANCE_AUDIT_20260928.md) for the
delivery paths, hashes and measured results. The existing running application
can remain in the default directory while a new release is verified separately.

## Remaining Manual Boundaries

- Broad third-party window-class compatibility
- Multi-monitor hot-plug during login and restore
- Long production monitoring soak under representative workloads
- Real OCR accuracy across the intended image corpus and model set
- Actual speaker output and user-selected volume on target hardware
