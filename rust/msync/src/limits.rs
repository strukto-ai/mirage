//! The fixed limits and magic every archive is held to.

/// The first bytes of every archive.
pub const MAGIC: &[u8; 7] = b"MSYNC1\n";
/// The longest one header may be, in bytes.
pub const FRAME_BYTES: u32 = 65536;
/// The most header bytes one archive may hold, the end record's included.
pub const HEADER_BYTES: u64 = 8 * 1024 * 1024;
/// The most entries one archive may hold.
pub const ENTRY_LIMIT: u64 = 50_000;
/// The largest integer a header may hold, JSON's exact range in a double.
pub const MAX_INT: u64 = (1 << 53) - 1;
/// The largest `mtimeNs`, which travels as a decimal string.
pub const MAX_MTIME: u64 = i64::MAX as u64;
/// The longest path, in bytes.
pub const PATH_BYTES: usize = 4096;
