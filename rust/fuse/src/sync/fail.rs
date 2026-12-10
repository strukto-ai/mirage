//! Named crash points for tests. A debug build reads `MIRAGE_SYNC_FAIL`
//! and aborts at the point it names, as a kill would, so no cleanup runs;
//! a release build compiles them out.

/// Aborts the process here when `MIRAGE_SYNC_FAIL` names `point`.
#[inline]
pub fn point(point: &str) {
    if cfg!(debug_assertions)
        && std::env::var_os("MIRAGE_SYNC_FAIL").is_some_and(|name| name == point)
    {
        std::process::abort();
    }
}
