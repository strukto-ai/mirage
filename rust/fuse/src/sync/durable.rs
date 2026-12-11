//! Durable file replacement and the clock state files are stamped with.

use std::fs::File;
use std::io::{self, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// The time now on the realtime clock, in nanoseconds since the epoch.
pub fn now_ns() -> i128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos() as i128)
        .unwrap_or(0)
}

/// Flushes `path`'s directory entry to disk.
pub fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

/// Makes the folder `path` and its missing ancestors, then flushes the entry
/// of each folder it made, so none of them can vanish in a crash. On a
/// failure it removes the folders it made, so a retry, which takes an
/// existing folder as flushed, makes and flushes them again.
pub fn create_dir_durable(path: &Path) -> io::Result<()> {
    let missing: Vec<&Path> = path
        .ancestors()
        .take_while(|folder| std::fs::symlink_metadata(folder).is_err())
        .collect();
    let made = std::fs::create_dir_all(path).and_then(|()| {
        missing
            .iter()
            .rev()
            .filter_map(|folder| folder.parent())
            .try_for_each(sync_dir)
    });
    if made.is_err() {
        for folder in &missing {
            let _ = std::fs::remove_dir(folder);
        }
    }
    made
}

/// Replaces `path` with `data`: a same-folder temporary, `fsync`,
/// `rename`, then the folder's `fsync`.
pub fn atomic_write(path: &Path, data: &[u8]) -> io::Result<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    let temporary = parent.join(format!(
        ".tmp-{}-{}",
        std::process::id(),
        now_ns().rem_euclid(1 << 40)
    ));
    let written = (|| {
        let mut file = File::create(&temporary)?;
        file.write_all(data)?;
        file.sync_all()?;
        std::fs::rename(&temporary, path)?;
        sync_dir(parent)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written
}
