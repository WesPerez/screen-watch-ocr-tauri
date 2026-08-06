Gate: Profile Monitoring Restart Smoke
Completion status: pass
Date/time: 2026-07-25T21:05:58.055Z
Machine: DESKTOP-9FRQ8VV
Worktree note: Tauri repo present; smoke used isolated LOCALAPPDATA and did not modify the Python baseline
Command(s) and exit code(s): node scripts/webview-visual-smoke.mjs --gate monitoring --exe-path E:\Project\Common\screen-watch-ocr-tauri\target\release\screen-watch-ocr-tauri.exe; exit 0
Release build-info hash: actualExeSha256=832106a9092353db628ffcfc43115fcf41486d410db806f76c5403d3a48889fa; exePath=target\release\screen-watch-ocr-tauri.exe; buildInfoExecutableSha256=832106a9092353db628ffcfc43115fcf41486d410db806f76c5403d3a48889fa; buildInfo=target\release\screen-watch-ocr-tauri.build-info.json; buildInfoMatchesActual=true
Model/image/evidence dirs: generated input fixture and isolated localAppData run directory were removed during cleanup; evidenceLogDir=E:\Project\Common\screen-watch-ocr-tauri\docs\manual-gate-evidence\logs
Observed result: automated real WebView2/CDP smoke selected only the generated helper app-window source, captured that source as a template, started profile monitoring, observed ticking progress log rows and positive hit counts, stopped monitoring through the main run button, started monitoring again, observed a second running session, and stopped cleanly with the button restored to start
Evidence files: docs\manual-gate-evidence\logs\webview-visual-smoke-20260726-050549-result.json; docs\manual-gate-evidence\logs\webview-visual-smoke-20260726-050549-app.log; docs\manual-gate-evidence\logs\profile-monitoring-prepared-20260726-050549.png; docs\manual-gate-evidence\logs\profile-monitoring-running-20260726-050549.png
Cleanup performed: stopped the test-owned app process and helper window process; removed the isolated target/webview-visual-smoke run directory; retained evidence screenshots/logs for audit
Remaining risk: proves start/stop/restart and progress logging on this Windows interactive desktop with a generated stable window source; it does not prove every third-party window capture implementation or every long-running production workload
