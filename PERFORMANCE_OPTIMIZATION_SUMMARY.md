# Monitoring Performance Changes

The follow-up long-running audit, measurements and release validation are in
[the 2026-09-28 audit](docs/PERFORMANCE_AUDIT_20260928.md). The dated verification
below records the earlier 2026-09-07 release.

## Template Preparation

`PreparedDetector` prepares resized grayscale templates once when it loads the
configuration. Identity scale reuses the original grayscale template. Other
scales share a 32 MiB pixel-storage budget per detector; scales that exceed this
budget retain the existing on-demand resize path. Base templates, matching
scratch buffers, metadata and detector clones are outside this budget.

Scale parsing rejects non-finite values, normalization overflow and values that
round to zero. Percentage ranges reject steps too small to advance the scale.
OCR rows with NaN confidence are rejected before text matching. Audio playback
also reuses its waveform across repeated beeps.

## Repeated Frame Detection

Monitoring uses `ScanEngine::scan_region_frame_cached` for template and OCR
targets. Pixel-only configurations and one-shot scans use direct detection.
Each engine caches the most recent successful detection for each source identity.
Screen regions use their region name; windows use their HWND independently of
their display title. A cache hit requires the same identity, dimensions and every RGB byte.
There is no hash or reuse between different regions, profiles or engines.

The cache retains at most eight entries, at most 32 MiB of RGB pixels per frame,
and at most 64 MiB of RGB pixels in total, evicting least-recently-used entries.
The per-frame limit accommodates 2560x1440 and 3840x2160 RGB frames. Match lists,
metadata, captured frames and detection scratch buffers are outside these limits.

Only detection results are cached. Alert cooldowns, hit events and evidence
decisions still run on every scan. Changed pixels trigger detection again, and
failed detections are not cached. Exact comparison avoids hash collisions but
reads the full image on a hit. Dynamic scenes also incur frame-copy overhead
on misses, so savings depend on the source's frame reuse rate.

## Profile Hit Persistence

The first batch is persisted immediately. Later hits accumulate and flush on
the first completed tick at least three seconds after the previous write.
Ticks without new hits also check whether a flush is due. This is a scan-driven
interval, not a separate timer: a slow scan can delay the next flush.

The event field `profileHitsFlushed` tells the frontend when counts were actually
written. Profile refreshes then follow persisted batches, including idle ticks,
instead of rereading and rebuilding the target list for every queued hit.
Stopping profile monitoring refreshes the final counts as well.

A sink operation mutex orders recording, clearing and flushing. Profile
read-modify-write operations also share the existing process-local state-file
mutex and atomic replacement helper to prevent concurrent JSON updates from
overwriting each other. Clearing counts first flushes earlier queued hits,
then clears the requested target while recording is excluded.

Stopping requests cancellation and closes the old sink before replacing it.
A successful close drains its queue and rejects subsequent records, so a late
old worker cannot restore cleared counts. Pending hits are aggregated by target
ID, so repeated hits do not grow the queue. Failed writes put the counts back for
retry, apply the same three-second backoff, and return an error. Worker shutdown and sink destruction also attempt
to flush. Normal stop waits up to 75 ms for the worker, restart up to 1.2 seconds,
and exit up to five seconds. An unfinished worker remains owned and blocks its
replacement; the profile UI retries within a 30-second elapsed-time budget,
including time spent in the backend, with at most 120 attempts and 250 ms between
them. Each backend attempt can itself spend 1.2 seconds joining the old worker.
An in-flight call is awaited rather than abandoned, so it can finish beyond the
retry budget. These are worker join allowances, not hard bounds
on synchronous lock acquisition or disk writes. Forced process termination can
lose queued hits; batching does not provide crash-durable counters.

## Verification

The project gate was run on Windows on 2026-09-06 and 2026-09-07:

- Formatting and project contract audit passed.
- Workspace Clippy passed with `-D warnings`, with and without the OCR feature.
- Core: 143 passed, four manual tests ignored.
- Tauri: 118 passed, 17 manual tests ignored.
- OCR feature filter: 28 passed, two real-model tests ignored.
- Frontend: 106 passed; production frontend build passed.
- Dependency checks confirm lite excludes and full includes native OCR crates.
- Lite release and NSIS build passed. The single-file executable is 5,995,520
  bytes, uses the Windows GUI subsystem, and matches the release executable's
  SHA-256: `bdfb6116d7b9f7c466eff87ac73a55a4ca3c6b4d8f2f28679d14fe428e41c214`.
- Real packaged WebView2 monitoring passed with isolated app data and a generated
  helper window: capture a template, start, accumulate hits, stop, restart with
  a new generation, accumulate hits again, and stop. The local result is
  `target/webview-visual-smoke-evidence/logs/webview-visual-smoke-20260907-002205-result.json`.
  This is a short workflow check, not a production CPU benchmark or long soak.

Focused regression coverage includes identical-frame reuse, changed-frame and
region invalidation, 1440p cache eviction within the total budget, cooldowns on
cached frames, idle-tick persistence, clearing queued hits, late records after
close, failed-close retry after worker reaping, and frontend refresh after an
idle flush.

The lite executable follows the existing product boundary: native OCR inference
requires the full build and external models. No models are tracked or bundled.

## Performance Evidence Limits

The 2026-09-28 audit adds controlled static-window before/after CPU measurements,
production-template benchmarks on synthetic frames, real-model cache reuse and
eviction checks, and isolated monitoring resource sampling. Its scope and raw
evidence locations are recorded in the linked audit. These measurements do not
establish a universal production CPU improvement or eliminate capture costs.
Animated sources may benefit less than stable sources, and cache budgets do not
cap total process memory.
