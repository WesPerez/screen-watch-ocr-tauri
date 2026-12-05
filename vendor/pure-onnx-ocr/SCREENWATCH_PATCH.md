# ScreenWatch local patch

Based on the crates.io `pure-onnx-ocr` 0.1.0 source package, upstream commit
`95bcbe15197d57f27cc9ee6b9315aa9aa61f7f74` from
https://github.com/siska-tech/pure-onnx-ocr (Apache-2.0).

The library sources and original package manifest are retained. Upstream CLI,
integration-test fixtures and development documents are not needed by this app.
The upstream package declares Apache-2.0 but omits a license text file; `LICENSE`
contains the canonical text from https://www.apache.org/licenses/LICENSE-2.0.txt.

Local changes dated 2026-09-28:

- `src/plan_cache.rs`: a bounded LRU cache for compiled inference plans.
- `src/detection.rs`, `src/recognition.rs`: use that cache instead of an
  unbounded map, with the same shape keys and model compilation operations.
- `src/lib.rs`: register the private cache module.

An OCR worker now retains at most four detection and eight recognition plans.
The recognition window covers more varying text-line counts: a measured six-shape
Chinese workload paid about 0.5 seconds per miss with only four retained plans.
Cache misses may recompile evicted shapes; model files, image processing,
recognition batching, thresholds, result order and scores are unchanged.
The bound limits plan count, not the size of a single model or input tensor.

Tests cover LRU order, plan identity, releasing evicted references and 172,800
changing shapes (the sample count for 48 hours at one sample per second).
The dependency-free cache tests compile directly with `rustc --test` and are
included in the workspace's `npm run verify` gate. This avoids a second Cargo
dependency resolution for the vendored crate.

Local changes dated 2026-12-05:

- `src/engine.rs`: actually apply the configured `rec_batch_size` (default 8)
  before recognition preprocessing and inference. Previously the setting was
  validated and exposed but all detected text regions formed one tensor.
- Process contiguous batches sequentially, append results in detection order,
  and sum preprocessing, inference and postprocessing timings. Reject a result
  count mismatch within each batch before pairing sequences with polygons.
- Keep preprocessing errors indexed against the original region list and stop
  after a failed batch. Empty input makes no inference call.

This bounds recognition input/intermediate tensor batch dimensions; it does not
cap model weights, detection tensors or the total number of returned text rows.
Full batches now share one recognition plan shape and a final partial batch may
use another. Models, per-region preprocessing, dictionary decoding, thresholds
and result ordering are retained. Because the inference batch dimension changes,
real-model output/score consistency still requires validation in addition to the
injected batch-operation regression tests.
