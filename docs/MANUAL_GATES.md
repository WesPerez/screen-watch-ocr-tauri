# Manual Gates Runbook

These gates cover the remaining checks that need real desktop state, real OCR
assets, installer tooling, or visual evidence. Keep this file aligned with
`docs\FUNCTIONAL_ACCEPTANCE.md` and `scripts\verify-migration.ps1`.

Before running any manual gate, record:

- Date/time and machine name.
- Git/worktree note, or "screen-watch-ocr-tauri is not a git repository".
- Actual packaged exe hash. When a gate launches a supplied exe outside
  `target\release`, also record whether `target\release` build-info matches the
  supplied exe. Do not treat the target build-info sidecar as proof for
  `release-single\ScreenWatchOCRTauri.exe` when `buildInfoMatchesActual=false`.
- Exact commands run and their exit codes.
- Screenshots/video/log excerpts proving the observed UI state.
- Any temporary model/image/evidence directories used.
- Cleanup performed, or a note that cleanup was intentionally not performed.

## Evidence Record Template

Copy this block for every manual gate result. Keep the evidence files beside the
gate notes, or record absolute paths if the files stay elsewhere.

To create the standard record files under `docs\manual-gate-evidence`, run:

```powershell
npm run manual:evidence -- -New
```

To inspect the current manual-gate completion state without changing records,
run:

```powershell
npm run manual:evidence -- -Status
```

The status output includes a `manualGateEvidenceStatus:` summary line.

After filling the records, validate that every manual gate is marked `pass` and
has all required evidence fields:

```powershell
npm run manual:evidence
```

To verify that current evidence records do not point at missing local result
files, screenshots, or logs, and that the delivered exe is valid when present,
run:

```powershell
npm run evidence:references
```

The ignored `release-single\ScreenWatchOCRTauri.exe` is treated as an optional
local delivery artifact in a clean source checkout. When it is present, the
single-file verifier checks its size, SHA-256, and Windows GUI subsystem; it is
never eligible for a historical cleanup exemption.

During partial work, use `-AllowNonPass` to check field completeness without
claiming all gates have passed.

```text
Gate:
Completion status: pass | fail | blocked
Date/time:
Machine:
Worktree note:
Command(s) and exit code(s):
Release build-info hash:
Model/image/evidence dirs:
Observed result:
Evidence files:
Cleanup performed:
Remaining risk:
```

## Baseline Before Manual Gates

Run the fast automated migration gate first:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\verify-migration.ps1 -SkipPython -SkipFrontend -SkipRelease
```

When changing frontend behavior, also run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\verify-migration.ps1 -SkipPython -SkipRelease
```

Expected evidence:

- `rustCoreTests`, `tauriTests`, and `ocrFeatureTests` meet current baselines.
- `liteSizeGate: passed`.
- `requiredRealGates: 19 workspace gates, 2 OCR gates`.
- `manualGateEvidenceStatus:` includes the profile clipboard paste, profile
  one-shot scan, legacy profile end-to-end, legacy late-start window, profile
  monitoring restart, profile monitoring soak, Python-read-Tauri profile
  compatibility, and WebView layout resize gates plus packaged app and packaged
  tray gates when validating final evidence.

## Desktop Backend Smoke

Run on an interactive Windows desktop:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\verify-migration.ps1 -SkipPython -SkipFrontend -SkipRelease -IncludeDesktopSmoke
```

Expected evidence:

- `desktopSmoke: 16 gates`.
- Real screen capture, monitor listing, window capture, monitoring, profile
  scan, profile monitoring, and DWM API gates pass.
- No app process remains after the command exits.

## Real OCR Model Smoke

Prerequisites:

- External model directory containing `det.onnx`, `rec.onnx`, and
  `ppocrv5_dict.txt`.
- For recognition smoke, a PNG image containing known text and the expected
  text substring.

Probe-only command:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\verify-migration.ps1 -SkipRelease -IncludeOcrSmoke -OcrModelDir "D:\Models\rapidocr"
```

Probe plus recognition command:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\verify-migration.ps1 -SkipRelease -IncludeOcrSmoke -OcrModelDir "D:\Models\rapidocr" -OcrSmokeImage ".\smoke.png" -OcrSmokeExpect "READY"
```

Example direct model-recognition commands used for current evidence:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\ocr-smoke.ps1 -ModelDir target\ocr-model-smoke\monkt-ppocrv5-english -Image target\ocr-model-smoke\ready-smoke.png -Expect READY
powershell -ExecutionPolicy Bypass -File scripts\ocr-smoke.ps1 -ModelDir target\ocr-model-smoke\monkt-ppocrv5-chinese -Image target\ocr-model-smoke\zh-ready-smoke.png -Expect 准备
```

Repeatable generated corpus smoke used to broaden current OCR evidence:

```powershell
npm run ocr:corpus:smoke
```

Python-vs-Rust OCR text matching parity command:

```powershell
npm run ocr:text:parity
```

Expected evidence:

- `ocrSmoke: probe` or `ocrSmoke: probe and recognition`.
- `native_ocr_real_model_probe_initializes_from_external_assets` passes.
- `native_ocr_real_model_recognizes_smoke_png` passes when image/expect are
  supplied.
- `ocrCorpusSmoke: passed`, with generated English `READY`, `ALERT 42`,
  `OCR TEST`, `SCAN COMPLETE`, `ERROR 100%`, Chinese `准备好了`,
  `开始监控`, `屏幕监控`, and `发现异常` PNG cases passing against external
  PP-OCRv5-style model directories.
- `ocrTextParitySmoke: passed`, with Python baseline `Detector._ocr` supplied-row
  cases and Rust OCR text detection/ScanEngine cases passing in the result JSON.
- The run does not copy or embed OCR model files into the app package.

## WebView Source Preview Visual Smoke

Run the app:

```powershell
npm run tauri:dev
```

Repeatable automated evidence can also be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:visual:smoke -- --gate source
```

For final single-file signoff, pass the delivered exe explicitly:

```powershell
node scripts\webview-visual-smoke.mjs --exe-path .\release-single\ScreenWatchOCRTauri.exe --gate source
```

Manual steps:

- Select at least one physical screen source and at least one visible app-window
  source.
- Click `刷新来源预览`.
- Scroll and resize so one source card becomes partially offscreen, then returns
  onscreen.
- Confirm bitmap previews remain visible and DWM-backed window previews do not
  leave black or stale overlays.
- Start and stop monitoring, then confirm preview cards still refresh.

Expected evidence:

- Screenshot or video of screen and window source cards.
- Screenshot or video after scroll/resize restore.
- Main status text shows preview counts without unexpected failed previews.
- No stale DWM overlay remains after closing/minimizing/restoring the window.

## Template Gallery Visual Workflow Smoke

Run the app:

```powershell
npm run tauri:dev
```

Repeatable automated evidence can also be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:visual:smoke -- --gate gallery
```

Manual steps:

- Import several PNG/JPG images into a profile.
- Toggle one target off and use select-all/invert.
- Drag/drop reorder targets.
- Use up/down row buttons.
- Right-click a target with hit count and clear the hit count.
- Delete one target and then clear all.
- Capture current source as a template.

Expected evidence:

- Gallery selection remains on the intended target after each backend edit.
- Thumbnails have stable dimensions and no bottom-border clipping.
- Drag/drop and row-button reorder produce the expected order.
- Only template files under `templates\` are removed by delete/clear actions.

## Profile Clipboard Paste Smoke

Repeatable automated evidence can be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:clipboard:smoke
```

Manual fallback steps:

- Save or note the current clipboard content before the test.
- Copy a bitmap image from a screenshot tool or image editor.
- Click `粘贴图片` and confirm a selected template card appears.
- Clear the profile targets.
- Copy one supported image file as a Windows file-list clipboard item.
- Press `Ctrl+V` while the app is focused and confirm a selected template card
  appears.
- Restore the previous clipboard content if it was changed.

Expected evidence:

- Result JSON proving CF_DIB bitmap paste and CF_HDROP image-file paste both
  created template cards.
- Screenshot or video after each paste.
- Thumbnail dimensions remain compact and non-zero.
- Cleanup notes state whether the previous clipboard object was restored.

## Profile One Shot Scan Smoke

Repeatable automated evidence can be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:scan:smoke
```

Manual fallback steps:

- Select one stable app-window source and no screen source.
- Capture that source as a template.
- Click `扫描一次`.
- Confirm the UI reports a positive hit count and appends a scan result row to
  the log table.
- Confirm the target hit badge/profile hit count updates.

Expected evidence:

- Screenshot or video before the scan and after the hit.
- Result JSON proving a positive one-shot `hitCount`, zero skipped selected
  window sources, and at least one window scan result.
- alerts.jsonl plus screenshot evidence written under the isolated
  `ScreenWatchOCR` data directory.
- Profile JSON showing the matching target `hit_count` increased.

## OCR Lite Boundary Smoke

Repeatable automated evidence can be collected against the current packaged
lite release exe on an interactive Windows desktop:

```powershell
npm run webview:ocr-lite:smoke
```

For final single-file signoff, pass the delivered exe explicitly:

```powershell
node scripts\webview-visual-smoke.mjs --exe-path .\release-single\ScreenWatchOCRTauri.exe --gate ocr-lite-boundary
```

Manual fallback steps:

- Fill the hidden raw `scan-config` field with a config containing an
  `ocr_text` target and a stable app-window source.
- Click the raw `扫描一次` dev-only button.
- Confirm the visible status/result shows
  `OCR target requires an available OCR backend` and
  `lite build: OCR module disabled`.
- Click the raw `开始监控` dev-only button.
- Confirm the same OCR error appears before a monitor loop starts, the visible
  run button is restored to `开始监控`, and querying monitor status reports not
  running.

Expected evidence:

- Result JSON proving both raw one-shot scan and raw monitor-start reject the
  OCR target config with the explicit lite OCR backend error.
- Screenshot or video after each rejection.
- Alert evidence counts are unchanged; no `alerts.jsonl` or screenshot is
  written by the rejected OCR config.
- Monitoring status remains stopped after the rejected start.

## Profile Monitoring Restart Smoke

Repeatable automated evidence can be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:monitoring:smoke
```

Manual fallback steps:

- Select one stable app-window source and no screen source.
- Capture that source as a template.
- Click `开始监控`.
- Confirm the log table keeps adding progress rows while monitoring runs.
- Click `停止监控`, then click `开始监控` again.
- Stop the second run and confirm the run button returns to `开始监控`.

Expected evidence:

- Screenshot or video of the prepared template and the running monitor state.
- Log or result JSON proving positive tick count and hit count.
- Evidence that start/stop/restart monitoring restores the button state and does
  not leave an app process running after the smoke exits.

## Legacy Profile End-to-End Smoke

Repeatable automated evidence can be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:legacy-profile:smoke
```

Manual fallback steps:

- Stage a Python-shaped profile_1.json at `ScreenWatchOCR\profiles\profile_1.json` with one
  enabled template target, no selected monitors, one remembered application
  window in `windows`, `region`, and `match` fields.
- Start the Tauri app without changing any visible settings.
- Confirm the old profile loads into the UI: one target appears, no monitor is
  checked, the remembered app window is selected, and match settings such as
  interval, cooldown, beep, and max screenshots match the JSON.
- Click `扫描一次` and confirm a positive hit, alert JSONL/screenshot evidence,
  and profile `hit_count` update.
- Click `开始监控`, confirm progress rows and positive hit/tick counts, then
  stop monitoring cleanly.

Expected evidence:

- Result JSON proving the Python-shaped profile was staged before launch and
  restored without manual reconfiguration.
- Screenshot or video after profile load, one-shot hit, and monitoring run.
- alerts.jsonl plus screenshot evidence written under the isolated
  `ScreenWatchOCR` data directory.
- Profile JSON showing the matching target `hit_count` increased while unknown
  top-level/target fields are preserved.

## Legacy Late-Start Window End-to-End Smoke

Repeatable automated evidence can be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:legacy-late-window:smoke
```

Manual fallback steps:

- Stage a Python-shaped profile_1.json with one remembered app window, but do
  not start that app window before launching Tauri.
- Start the Tauri app and confirm the old profile loads with one enabled target,
  no selected monitors, remembered-window mode enabled, and no visible selected
  app row because the app is still absent.
- Click `扫描一次` before launching the app and confirm it reports the late-start
  remembered app window as missing instead of losing the source or blocking with
  no-source text.
- Start the remembered app window after Tauri has already loaded the profile.
- Without refreshing the window list or reselecting the app, click `扫描一次` and
  confirm a positive window-source hit, alert JSONL/screenshot evidence, and
  profile `hit_count` update.
- Click `开始监控`, confirm progress rows and positive hit/tick counts, then stop
  monitoring cleanly.

Expected evidence:

- Result JSON proving the Python-shaped profile was staged before launch while
  the remembered app was absent.
- Evidence that the first scan reports the late-start remembered app window as
  missing.
- Evidence that the app is launched after Tauri load and `uiWindowListRefreshed`
  remains false before the successful scan/monitoring path.
- alerts.jsonl plus screenshot evidence written under the isolated
  `ScreenWatchOCR` data directory.

## Python Read Tauri Profile Compat Smoke

Repeatable automated evidence can be collected through the old Python source
app without using production app data:

```powershell
npm run python:profile:compat
```

Expected evidence:

- Result JSON proving old Python loaded a Tauri-shaped `profile_1.json`,
  `state.json`, and generated template PNG from an isolated `ScreenWatchOCR`
  data root.
- Loaded fields include region, match settings, `max_alerts`, target enabled
  state, target `hit_count`, remembered app-window ordinal, and selected
  monitor state.
- After `save_current_profile()` and `save_state()`, required profile keys
  `targets`, `monitors`, `windows`, `region`, and `match` remain present, and
  required state keys `last_profile`, `layout`, and `max_alerts` remain present.
- The result records whether unknown future fields survived old Python save.
  Current evidence shows old Python drops unknown top-level profile, match,
  state, and layout fields, so Tauri must keep preserving unknown shared fields
  itself when future features add data.
- The result records the stale-save boundary after a simulated Tauri-style disk
  update made after Python load. Current evidence shows old Python overwrites
  post-load target hit count, future fields, and `max_alerts`, so old and new
  apps should not actively write the same profile at the same time.

## Profile Monitoring Soak Smoke

Repeatable automated evidence can be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:monitoring:soak
```

For final single-file signoff with the same 600-second duration used by the
latest audit:

```powershell
node scripts\webview-visual-smoke.mjs --exe-path .\release-single\ScreenWatchOCRTauri.exe --gate monitoring-soak --soak-ms 600000
```

The default soak duration is 60 seconds. For focused local debugging, pass a
shorter bounded duration:

```powershell
npm run webview:monitoring:soak -- --soak-ms 30000
```

Manual fallback steps:

- Select one stable app-window source and no screen source.
- Capture that source as a template.
- Click `开始监控` and leave it running for at least 60 seconds.
- Confirm the log table keeps adding progress rows and the UI remains
  responsive during the run.
- Stop monitoring and confirm the run button returns to `开始监控`.

Expected evidence:

- Result JSON with the soak duration, sampled UI states, positive tick delta,
  positive hit delta, and progress-log delta.
- Screenshot or video near the start, midpoint, and end of the run.
- Evidence that monitoring stops cleanly and no app process remains after the
  smoke exits.
- Remaining-risk note must distinguish this from a multi-hour production soak.

## WebView Layout Resize Smoke

Repeatable automated evidence can be collected against the current packaged
release exe on an interactive Windows desktop:

```powershell
npm run webview:layout:smoke
```

Manual fallback steps:

- Drag the target/settings splitter horizontally.
- Drag the settings/preview splitter horizontally.
- Drag the target-list/log splitter vertically.
- Drag one settings-section splitter vertically, such as the monitor-screen /
  monitor-app divider.
- Confirm the target toolbar, template grid, settings controls, log table, and
  preview panel remain visible without horizontal overflow.

Expected evidence:

- Result JSON showing measured width/height deltas for the target/settings
  splitter, settings/preview splitter, target-list/log splitter, and
  control-panel group splitter.
- Screenshot or video after the resize sequence.
- No horizontal page overflow and no clipped critical controls after the drags.

## Packaged App Smoke

Build or reuse a lite release exe:

```powershell
npm run tauri:build:lite
```

Run packaged baseline smoke:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\packaged-smoke.ps1 -ExePath target\release\screen-watch-ocr-tauri.exe -StartupWaitSeconds 18
```

Manual fallback steps:

- Launch `target\release\screen-watch-ocr-tauri.exe --start-minimized` with an
  isolated `LOCALAPPDATA` and isolated `SCREENWATCH_TAURI_SINGLE_INSTANCE_PORT`.
- Stage a legacy packaged `app_data` directory and confirm profile/template/state
  files migrate into isolated `ScreenWatchOCR` data.
- Close the visible main window and confirm the process remains alive with no
  visible main window.
- Launch a second instance and confirm it exits after waking the first instance.

Expected evidence:

- `packagedSmokeVerified: True`.
- Legacy app_data migration, start-minimized, legacy geometry restore,
  close-to-tray, and second-instance wake all report verified.
- Cleanup notes prove only smoke-owned processes/temp directories were removed.

## Packaged Tray Menu And Icon Smoke

Build or reuse a lite release exe:

```powershell
npm run tauri:build:lite
```

Run the repeatable tray menu smoke:

```powershell
npm run tray:smoke -- -ExePath target\release\screen-watch-ocr-tauri.exe
```

Manual fallback steps:

- Launch `target\release\screen-watch-ocr-tauri.exe --start-minimized`.
- Confirm the app starts hidden with a tray icon.
- Use the real system tray menu `Show Tauri` item to show the main window.
- Start monitoring and confirm tray tooltip/icon changes.
- Use the real system tray menu `Exit Tauri` item to exit.

Expected evidence:

- `tray:smoke` output proving `Shell_NotifyIconGetRect` found a Tauri
  `tray_icon_app` hidden window, the native `#32768` menu window belongs to the
  Tauri PID, `Show Tauri` reveals the main window, and `Exit Tauri` exits with
  code 0; or screenshot/video of tray menu show and exit actions.
- Screenshot/video or log showing monitoring tooltip/icon state.
- Process exits after the tray exit action.

## Packaged Python Tauri Coexistence Smoke

Build or reuse a lite release exe and keep the old packaged Python exe
available:

```powershell
npm run tauri:build:lite
```

Run the coexistence smoke against the Tauri exe:

```powershell
npm run coexistence:smoke -- -TauriExePath target\release\screen-watch-ocr-tauri.exe
```

Expected evidence:

- Python exe name/process name stays `ScreenWatchOCR.exe` / `ScreenWatchOCR`.
- Tauri exe name/process name stays `screen-watch-ocr-tauri.exe` or the
  delivered `ScreenWatchOCRTauri.exe` / `ScreenWatchOCRTauri`.
- Python port `47627` and Tauri port `47628` are both busy while both primary
  apps run.
- `ScreenWatchOCRTauri:show` is rejected by the Python port, and
  `ScreenWatchOCR:show` is rejected by the Tauri port.
- Each app accepts only its own single-instance command and each second
  instance exits 0.
- Tauri WebView2 child command lines use the smoke-owned user-data folder.
- Cleanup notes prove only smoke-owned Python/Tauri process trees and temp
  roots were removed.

## Installer Repeatability Smoke

Prerequisites:

- NSIS/WiX tooling can be downloaded or is already available.
- Network/proxy setup is documented if required.

Commands:

```powershell
npm run tauri:build:lite
npm run tauri:build:full
```

Expected evidence:

- Lite and full installer artifacts appear under `target\release\bundle`.
- Lite build-info reports `flavor: lite`; full build-info reports
  `flavor: full`.
- Flavor-specific installer and build-info copies are retained so lite/full
  evidence can coexist after both builds finish.
- OCR models are not bundled in either installer.
- Installed lite and full executables pass packaged runtime smoke without OCR
  models; full OCR tests report missing model status until external assets are
  supplied.

## Production Template Performance Smoke

Run the fixed parity script:

```powershell
npm run template:parity
```

Run the fixed flat/textured Rust benchmark gate when you need the lower-level
template detector timings separately:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\template-benchmark.ps1
```

Run the current production profile/template Python-vs-Rust same-frame parity
gate:

```powershell
npm run production:template:parity
```

Then run a representative production template set from the shared compatible
profile/data directory:

```powershell
npm run production:template:smoke
```

Expected evidence:

- Fixed parity output records Python/OpenCV and Rust timings.
- Production same-frame parity records the old Python detector hit IDs, Rust hit
  IDs, Rust extras, and fails if Rust misses any Python hit or expected placed
  template.
- Production dataset description, frame resolution, target count, scale range,
  match counts, placements, and elapsed time are recorded.
- Any Rust-vs-Python slowdown is documented before declaring completion.
