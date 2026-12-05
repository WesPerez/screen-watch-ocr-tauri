use crate::CapturePreview;
use std::{
    collections::{HashSet, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
const PREVIEW_TTL: Duration = Duration::from_millis(750);
const MAX_PREVIEWS: usize = 8;
const MAX_PREVIEW_BYTES: usize = 16 * 1024 * 1024;
#[derive(Debug)]
struct CachedPreview {
    key: String,
    captured_at: Instant,
    preview: CapturePreview,
}
#[derive(Debug, Default)]
pub struct PreviewCacheState {
    previews: Mutex<VecDeque<CachedPreview>>,
    generation: AtomicU64,
}
impl PreviewCacheState {
    pub fn preview_for(
        &self,
        key: String,
        signature: String,
        force_refresh: bool,
        capture: impl FnOnce() -> Result<CapturePreview, String>,
    ) -> Result<CapturePreview, String> {
        self.preview_at(key, signature, force_refresh, Instant::now(), capture)
    }
    fn preview_at(
        &self,
        key: String,
        signature: String,
        force_refresh: bool,
        now: Instant,
        capture: impl FnOnce() -> Result<CapturePreview, String>,
    ) -> Result<CapturePreview, String> {
        if !force_refresh {
            let mut previews = self
                .previews
                .lock()
                .map_err(|_| "preview cache lock is poisoned")?;
            if let Some(index) = previews.iter().position(|entry| {
                entry.key == key
                    && entry.preview.source_signature == signature
                    && now.saturating_duration_since(entry.captured_at) < PREVIEW_TTL
            }) {
                let entry = previews.remove(index).expect("cache index exists");
                let mut preview = entry.preview.clone();
                preview.cached = true;
                previews.push_front(entry);
                return Ok(preview);
            }
        }
        // Never hold the cache lock while capturing or encoding: retain_keys is an IPC.
        let generation = self.generation.load(Ordering::Acquire);
        let preview = capture()?;
        let mut previews = self
            .previews
            .lock()
            .map_err(|_| "preview cache lock is poisoned")?;
        if self.generation.load(Ordering::Acquire) != generation {
            return Ok(preview);
        }
        previews.retain(|entry| entry.key != key);
        let bytes = preview.data_url.len();
        if bytes <= MAX_PREVIEW_BYTES {
            let mut retained_bytes: usize = previews
                .iter()
                .map(|entry| entry.preview.data_url.len())
                .sum();
            while previews.len() >= MAX_PREVIEWS
                || retained_bytes.saturating_add(bytes) > MAX_PREVIEW_BYTES
            {
                if let Some(old) = previews.pop_back() {
                    retained_bytes -= old.preview.data_url.len();
                } else {
                    break;
                }
            }
            previews.push_front(CachedPreview {
                key,
                captured_at: now,
                preview: preview.clone(),
            });
        }
        Ok(preview)
    }
    pub fn retain_keys<'a>(&self, keys: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
        self.generation.fetch_add(1, Ordering::AcqRel);
        let keys = keys.into_iter().collect::<HashSet<_>>();
        self.previews
            .lock()
            .map_err(|_| "preview cache lock is poisoned")?
            .retain(|entry| keys.contains(entry.key.as_str()));
        Ok(())
    }
}
pub fn screen_preview_key(
    source_key: Option<String>,
    left: i32,
    top: i32,
    width: u32,
    height: u32,
) -> String {
    source_key.unwrap_or_else(|| screen_preview_signature(left, top, width, height))
}
pub fn screen_preview_signature(left: i32, top: i32, width: u32, height: u32) -> String {
    format!("screen:{left}:{top}:{width}:{height}")
}
pub fn window_preview_key(source_key: Option<String>, hwnd: isize) -> String {
    source_key.unwrap_or_else(|| format!("window:{hwnd}"))
}
pub fn window_preview_signature(
    hwnd: isize,
    left: i32,
    top: i32,
    width: u32,
    height: u32,
) -> String {
    format!("window:{hwnd}:{left}:{top}:{width}:{height}")
}
#[cfg(test)]
mod tests {
    use super::*;
    fn preview(value: &str) -> CapturePreview {
        CapturePreview {
            width: 10,
            height: 10,
            data_url: value.to_string(),
            source_signature: "sig".into(),
            cached: false,
        }
    }
    #[test]
    fn cache_reuses_encoded_data_then_refreshes_unchanged_geometry() {
        let cache = PreviewCacheState::default();
        let now = Instant::now();
        cache
            .preview_at("window:1".into(), "sig".into(), false, now, || {
                Ok(preview("old"))
            })
            .unwrap();
        let hit = cache
            .preview_at("window:1".into(), "sig".into(), false, now, || {
                panic!("must not capture or encode")
            })
            .unwrap();
        assert!(hit.cached);
        assert_eq!(hit.data_url, "old");
        let changed = cache
            .preview_at(
                "window:1".into(),
                "sig".into(),
                false,
                now + PREVIEW_TTL,
                || Ok(preview("new")),
            )
            .unwrap();
        assert!(!changed.cached);
        assert_eq!(changed.data_url, "new");
    }
    #[test]
    fn force_geometry_and_source_changes_invalidate_encoded_preview() {
        let cache = PreviewCacheState::default();
        let now = Instant::now();
        cache
            .preview_at("a".into(), "sig".into(), false, now, || Ok(preview("old")))
            .unwrap();
        for (key, signature, force) in [
            ("a", "sig", true),
            ("a", "changed", false),
            ("b", "sig", false),
        ] {
            let result = cache
                .preview_at(key.into(), signature.into(), force, now, || {
                    Ok(preview("new"))
                })
                .unwrap();
            assert!(!result.cached);
        }
        cache.retain_keys(["b"]).unwrap();
        assert_eq!(cache.previews.lock().unwrap().len(), 1);
    }
    #[test]
    fn cache_has_byte_and_entry_limits_and_capture_does_not_hold_lock() {
        let cache = PreviewCacheState::default();
        for index in 0..20 {
            cache
                .preview_for(index.to_string(), "sig".into(), false, || {
                    assert!(cache.previews.try_lock().is_ok());
                    Ok(preview(&"x".repeat(3 * 1024 * 1024)))
                })
                .unwrap();
        }
        let entries = cache.previews.lock().unwrap();
        assert!(entries.len() <= MAX_PREVIEWS);
        assert!(
            entries
                .iter()
                .map(|entry| entry.preview.data_url.len())
                .sum::<usize>()
                <= MAX_PREVIEW_BYTES
        );
    }
    #[test]
    fn late_capture_cannot_restore_a_removed_source() {
        let cache = PreviewCacheState::default();
        cache
            .preview_for("old".into(), "sig".into(), false, || {
                cache.retain_keys(std::iter::empty::<&str>())?;
                Ok(preview("late"))
            })
            .unwrap();
        assert!(cache.previews.lock().unwrap().is_empty());
    }

    #[test]
    fn preview_signatures_encode_source_geometry() {
        assert_eq!(
            screen_preview_key(Some("screen:monitor-2".into()), 1, 2, 3, 4),
            "screen:monitor-2"
        );
        assert_eq!(screen_preview_signature(1, 2, 3, 4), "screen:1:2:3:4");
        assert_eq!(window_preview_key(None, 42), "window:42");
        assert_eq!(
            window_preview_signature(42, 10, 20, 300, 200),
            "window:42:10:20:300:200"
        );
    }
}
