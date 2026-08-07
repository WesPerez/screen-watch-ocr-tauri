# Verification Run 2026-08-07

This record covers the current `main` delivery candidate after the window
placement fix, monitoring performance work, Clippy cleanup, and historical
evidence-reference contract were combined.

## Deliverable

- Single-file app: `release-single\ScreenWatchOCRTauri.exe`
- Flavor: lite; OCR models remain external
- Size: 5,970,944 bytes
- SHA-256: `B97843DB3129071FC375A7D900B4F92E48BBB9659B641936ADA1A065925608DC`
- PE subsystem: WindowsGui (2)
- NSIS size: 1,975,539 bytes
- NSIS SHA-256: `52AECCD29177E86D078FF6E8CF65FEE98C55F8F4B3F68BD8F3AA2EF66EA8A275`

## Window Placement Regression

`scripts\packaged-smoke.ps1` ran against the rebuilt single-file deliverable
with isolated app data and single-instance ports. It passed start-minimized,
legacy data migration, legacy `1180x740` client geometry restore,
close-to-tray, second-instance wake, v2 placement persistence, and two cold
restart checks. The requested `1320x820+160+120` client geometry quantized once
to `1321x820+160+120` at 1.25x DPI and remained exact on the second restart.
All smoke-owned processes and temporary directories were removed.

## Verification Gates

The lite release was rebuilt from the final source tree, and the no-skip
migration verifier previously ran with Python 3.8.10 and exited `0`:

- Python inventory/baseline: 98 locked, 98 passed
- Rust core: 139 passed, 4 ignored
- Tauri shell/backend: 112 passed, 17 ignored
- OCR feature: 28 passed, 2 real-model tests ignored
- Frontend: 105 passed; production Vite build passed
- Tauri lite no-bundle release build: passed
- Lite size gate and OCR dependency boundary: passed
- Required real/manual gate inventory: 19 workspace gates, 2 OCR gates
- Feature-surface, Python-baseline-coverage, and legacy-CLI audits: passed
- Evidence-reference contract and its negative self-test: passed
- Single-file contract: 5,970,944 bytes, matching the rebuilt SHA-256 above, WindowsGui

Both zero-warning commands passed with `-D warnings`:

- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo clippy -p screen-watch-core --features ocr --all-targets -- -D warnings`

The release build emits Cargo's existing PDB filename-collision notice because
the package exposes both a bin and library target with the same normalized
name. It does not fail compilation, alter the executable identity, or represent
a Clippy diagnostic.

## Cleanup

After verification, the exact ignored paths `target`, `dist`, and
`docs\manual-gate-evidence\logs` were removed. The retained ignored paths are
only `node_modules` and the latest `release-single` application. The evidence
contract then passed with 24 documents, 148 parsed references, and 134 precise
historical target/log references allowlisted; the current single-file EXE
remained present and was not allowlisted.
