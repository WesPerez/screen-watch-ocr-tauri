# Project release requirements

- The fixed Windows Lite delivery is `release-single/ScreenWatchOCRTauri.exe`, with its build-info sidecar in the same directory. Rebuild in place with `npm run tauri:build:lite` for every delivery. Use the fixed directory for verification and avoid separate, dated, or versioned application directories.
- Before rebuilding, close any running instance from this checkout's delivery or release build. Use the tray's `Exit Tauri` action so the app can stop monitoring and flush pending state. Closing the main window only hides it. Wait for the process to exit before replacing the executable.
- After packaging, run `npm run verify -- -SkipRelease -RequireDeliveryArtifact` to check the fixed EXE and its SHA-256 sidecar against the Lite release build.
