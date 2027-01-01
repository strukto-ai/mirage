//! What a call may take of the memory its workspace has left, where the
//! host says: on Workers every workspace of an isolate shares one
//! WebAssembly memory, which never shrinks. No other host says, and there
//! nothing is held back.

use std::cell::Cell;

thread_local! {
    /// The size the memory may reach, the most a `usize` holds for any.
    static ALLOWED: Cell<usize> = const { Cell::new(usize::MAX) };
}

/// The size of the WebAssembly memory, 0 on a native host.
fn size() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        std::arch::wasm32::memory_size(0).saturating_mul(65536)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

/// Let the calls that follow grow the memory by `bytes` in all, the most a
/// `usize` holds for no limit.
pub fn allow_memory(bytes: usize) {
    ALLOWED.set(size().saturating_add(bytes));
}

/// The bytes the running call may still grow the memory by, None for no
/// limit.
pub(crate) fn memory_room() -> Option<usize> {
    let allowed = ALLOWED.get();
    (allowed != usize::MAX).then(|| allowed.saturating_sub(size()))
}

/// Whether the running call may take `bytes` more. What is about to take a
/// great many asks first, as its host sees only what was taken.
pub(crate) fn memory_fits(bytes: usize) -> bool {
    memory_room().is_none_or(|room| bytes <= room)
}

/// Whether the running call took more than it may: a loop that did ends its
/// step, so the host refuses the stream before it takes as much again.
pub(crate) fn memory_spent() -> bool {
    size() > ALLOWED.get()
}

/// Run `f` as under a host that lets it take `bytes`.
#[cfg(test)]
pub(crate) fn within<T>(bytes: usize, f: impl FnOnce() -> T) -> T {
    allow_memory(bytes);
    let result = f();
    allow_memory(usize::MAX);
    result
}

#[cfg(test)]
mod tests {
    use super::{memory_fits, memory_room, memory_spent, within};

    #[test]
    fn nothing_is_held_back_where_no_host_says() {
        assert_eq!(memory_room(), None);
        assert!(memory_fits(usize::MAX));
        within(10, || {
            assert_eq!((memory_room(), memory_spent()), (Some(10), false));
            assert!(memory_fits(10) && !memory_fits(11));
        });
        assert_eq!(memory_room(), None);
    }
}
