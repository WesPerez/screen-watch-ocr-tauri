# Verification Run 2026-08-07

This record covers the standalone Tauri application after the window placement
fix, monitoring performance work, zero-warning cleanup, and removal of the old
cross-project migration baseline.

## Deliverable

- Single-file app: `release-single\ScreenWatchOCRTauri.exe`
- Flavor: lite; OCR models remain external
- Size: 5,970,944 bytes
- SHA-256: `65834BBA2080771104FC44719EB1FC81B242A602C39738378FF9F70F24E0139D`
- PE subsystem: WindowsGui (2)
- NSIS size: 1,975,065 bytes
- NSIS SHA-256: `FED1EBC69F1D100F7CA4C0533DDCAAFC4BA00CDAF148F437B8285A8786EEEB13`

## Window Placement Regression

`scripts\packaged-smoke.ps1` ran with isolated app data and single-instance
ports. It passed start-minimized, non-destructive `app_data` migration, legacy
`1180x740` client geometry restore, close-to-tray, second-instance wake,
versioned placement persistence, and two cold restart checks. The requested
`1320x820+160+120` logical client geometry quantized once to
`1321x820+160+120` at 1.25x DPI and remained exact on the second restart.

## Self-Contained Gates

The current verifier is `npm run verify`. It requires no sibling repository,
Python interpreter, old executable, or historical evidence directory. Its
enforced baselines are:

- Rust core: at least 139 passed
- Tauri shell/backend: at least 112 passed
- OCR feature subset: at least 28 passed
- Frontend behavior: at least 105 passed
- Both Clippy configurations pass with `-D warnings`
- Self-contained command/DOM/script/documentation contract audit passes
- Default/lite dependency tree excludes native OCR inference crates
- Full dependency tree includes native OCR inference crates
- OCR models are neither tracked nor bundled
- Lite release is at most 15 MiB, WindowsGui, and covered by matching build-info
- `release-single` contains only the current matching lite executable

The full gate, final delivery-match gate, packaged restart/placement smoke,
tray menu smoke, WebView layout smoke, missing-model OCR contract, and
production template benchmark all exited `0` after the old project directory
was removed.

## Cleanup Boundary

Generated build, smoke, OCR corpus, screenshot, and log output belongs under
ignored `target` or `dist` paths and may be removed after verification. The
retained local ignored paths are `node_modules` and the latest
`release-single\ScreenWatchOCRTauri.exe`.
