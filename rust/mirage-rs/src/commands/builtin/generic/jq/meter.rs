// The run limits and `memory exhausted` adapted from jq 1.8.2 (MIT), src/execute.c,
// src/exec_stack.h and src/main.c. See licenses/third_party/jq.txt.

use std::cell::{Cell, RefCell};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// The bytes of values one run holds alive at once: charged when a
/// value is made or grown, credited when its last reference drops.
pub(crate) struct Meter {
    live: AtomicUsize,
    limit: usize,
    exceeded: AtomicBool,
}

impl Default for Meter {
    fn default() -> Self {
        Self::limited(usize::MAX)
    }
}

impl Meter {
    pub(crate) fn limited(limit: usize) -> Self {
        Self {
            live: AtomicUsize::new(0),
            limit,
            exceeded: AtomicBool::new(false),
        }
    }

    pub(crate) fn live(&self) -> usize {
        self.live.load(Ordering::Relaxed)
    }

    pub(crate) fn exceeded(&self) -> bool {
        self.exceeded.load(Ordering::Relaxed)
    }

    pub(crate) fn reset(&self) {
        self.exceeded
            .store(self.live() > self.limit, Ordering::Relaxed);
    }

    fn charge(&self, bytes: usize) {
        let before = self.live.fetch_add(bytes, Ordering::Relaxed);
        if before.saturating_add(bytes) > self.limit {
            self.exceeded.store(true, Ordering::Relaxed);
        }
    }

    fn credit(&self, bytes: usize) {
        self.live.fetch_sub(bytes, Ordering::Relaxed);
    }
}

thread_local! {
    static CURRENT: RefCell<Option<Arc<Meter>>> = const { RefCell::new(None) };
    static RECORD_ONLY: Cell<bool> = const { Cell::new(false) };
}

pub(crate) struct Recording {
    previous: bool,
}

/// Synchronous callers finish their result while retaining the allocation
/// peak, which the enclosing evaluator reports as a terminal error.
pub(crate) fn record_only() -> Recording {
    Recording {
        previous: RECORD_ONLY.with(|cell| cell.replace(true)),
    }
}

impl Drop for Recording {
    fn drop(&mut self) {
        RECORD_ONLY.with(|cell| cell.set(self.previous));
    }
}

pub(crate) fn should_pause() -> bool {
    !RECORD_ONLY.with(Cell::get) && exceeded()
}

/// The meter a value made on this thread is charged to: the run whose
/// stream method or user-program compilation is executing.
pub(crate) fn current() -> Option<Arc<Meter>> {
    CURRENT.with(|cell| cell.borrow().clone())
}

/// `meter` made current until this drops, when the previous one returns.
pub(crate) struct Installed {
    previous: Option<Arc<Meter>>,
}

pub(crate) fn install(meter: &Arc<Meter>) -> Installed {
    let previous = CURRENT.with(|cell| cell.replace(Some(Arc::clone(meter))));
    Installed { previous }
}

pub(crate) fn suspend() -> Installed {
    let previous = CURRENT.with(|cell| cell.replace(None));
    Installed { previous }
}

impl Drop for Installed {
    fn drop(&mut self) {
        CURRENT.with(|cell| cell.replace(self.previous.take()));
    }
}

/// What one value charged the meter current when it was made, kept in
/// step as the value grows or shrinks and credited back when it drops.
pub(crate) struct Charge {
    meter: Option<Arc<Meter>>,
    bytes: usize,
}

impl Charge {
    pub(crate) fn open(bytes: usize) -> Self {
        let meter = current();
        if let Some(meter) = &meter {
            meter.charge(bytes);
        }
        Self { meter, bytes }
    }

    pub(crate) fn set(&mut self, bytes: usize) {
        if bytes == self.bytes {
            return;
        }
        if let Some(meter) = &self.meter {
            if bytes > self.bytes {
                meter.charge(bytes - self.bytes);
            } else {
                meter.credit(self.bytes - bytes);
            }
        }
        self.bytes = bytes;
    }

    /// The bytes it charges now.
    #[cfg(test)]
    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        if let Some(meter) = &self.meter {
            meter.credit(self.bytes);
        }
    }
}

impl Default for Charge {
    fn default() -> Self {
        Self::open(0)
    }
}

/// The bytes the run may still take; all of them when nothing is metered.
pub(crate) fn room() -> usize {
    current().map_or(usize::MAX, |meter| meter.limit.saturating_sub(meter.live()))
}

pub(crate) fn exceeded() -> bool {
    CURRENT.with(|cell| cell.borrow().as_ref().is_some_and(|meter| meter.exceeded()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synchronous_scopes_keep_the_peak_and_restore_task_pausing() {
        let meter = Arc::new(Meter::limited(100));
        let _installed = install(&meter);
        {
            let _recording = record_only();
            drop(Charge::open(101));
            assert!(meter.exceeded());
            assert!(!should_pause());
            drop(record_only());
            assert!(!should_pause());
        }
        assert_eq!(meter.live(), 0);
        assert!(should_pause());
    }

    #[test]
    fn a_released_temporary_keeps_the_document_over_limit() {
        let meter = Arc::new(Meter::limited(100));
        let _installed = install(&meter);
        let temporary = Charge::open(101);
        drop(temporary);
        assert_eq!(meter.live(), 0);
        assert!(meter.exceeded());
        meter.reset();
        assert!(!meter.exceeded());
        for _ in 0..1000 {
            drop(Charge::open(90));
        }
        assert_eq!(meter.live(), 0);
        assert!(!meter.exceeded());
    }
}

/// Limits one run is held to.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    /// Stack blocks (values, frames, fork points) alive at once.
    pub(crate) blocks: usize,
    /// Elements one array may hold.
    pub(crate) items: usize,
    /// Bytes one string may hold.
    pub(crate) bytes: usize,
    /// Bytes of values the run may hold alive at once.
    pub(crate) memory: usize,
}

pub(super) const STEPS: u64 = 1 << 16;
pub(super) const BLOCKS: usize = 1 << 20;
pub(super) const ITEMS: usize = 1 << 24;
pub(super) const BYTES: usize = 1 << 28;
pub(super) const MEMORY: usize = 1 << 30;

/// What the stream fails with once what jq holds outgrows the memory it
/// was given, which the host reports as the workspace's own refusal.
pub(crate) const EXHAUSTED: &str = "memory exhausted";
