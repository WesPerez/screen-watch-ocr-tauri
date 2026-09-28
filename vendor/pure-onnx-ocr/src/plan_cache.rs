// ScreenWatch patch, 2026-09-28: bound compiled plans for long-running OCR.
use std::{collections::VecDeque, sync::Arc};

const MAX_CACHED_PLANS: usize = 4;

#[derive(Debug)]
pub(crate) struct PlanCache<K, V> {
    entries: VecDeque<(K, Arc<V>)>,
    capacity: usize,
}

impl<K: PartialEq, V> PlanCache<K, V> {
    pub(crate) fn new() -> Self {
        Self::with_capacity(MAX_CACHED_PLANS)
    }

    pub(crate) fn with_capacity(capacity: usize) -> Self {
        assert!(capacity > 0);
        Self {
            entries: VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    pub(crate) fn get(&mut self, key: &K) -> Option<Arc<V>> {
        let index = self.entries.iter().position(|(stored, _)| stored == key)?;
        let entry = self.entries.remove(index)?;
        let value = Arc::clone(&entry.1);
        self.entries.push_front(entry);
        Some(value)
    }

    pub(crate) fn insert(&mut self, key: K, value: Arc<V>) {
        if let Some(index) = self.entries.iter().position(|(stored, _)| *stored == key) {
            self.entries.remove(index);
        }
        if self.entries.len() == self.capacity {
            self.entries.pop_back();
        }
        self.entries.push_front((key, value));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recently_used_plan_survives_and_evicted_plan_is_released() {
        let mut cache = PlanCache::new();
        let first = Arc::new(10);
        let second = Arc::new(20);
        cache.insert((1, 320), Arc::clone(&first));
        cache.insert((2, 320), Arc::clone(&second));
        cache.insert((3, 320), Arc::new(30));
        cache.insert((4, 320), Arc::new(40));
        assert!(Arc::ptr_eq(&cache.get(&(1, 320)).unwrap(), &first));
        cache.insert((5, 320), Arc::new(50));
        assert!(cache.get(&(2, 320)).is_none());
        assert_eq!(Arc::strong_count(&second), 1);
        assert!(cache.get(&(1, 320)).is_some());
        cache.insert((1, 320), Arc::new(11));
        assert_eq!(cache.entries.len(), MAX_CACHED_PLANS);
        assert_eq!(*cache.get(&(1, 320)).unwrap(), 11);
        assert_eq!(Arc::strong_count(&first), 1);
    }

    #[test]
    fn changing_shapes_remain_bounded_for_48_hours_of_one_second_samples() {
        for capacity in [4, 8] {
            let mut cache = PlanCache::with_capacity(capacity);
            let plan = Arc::new(vec![0_u8; 1024]);
            for second in 0..48 * 60 * 60 {
                let key = (second, 320);
                cache.insert(key, Arc::clone(&plan));
                assert!(Arc::ptr_eq(&cache.get(&key).unwrap(), &plan));
                assert!(cache.entries.len() <= capacity);
                assert!(Arc::strong_count(&plan) <= capacity + 1);
            }
            drop(cache);
            assert_eq!(Arc::strong_count(&plan), 1);
        }
    }
}
