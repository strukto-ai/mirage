//! The constants and spellings the control protocol, the sync frame and
//! the state files share.

use serde_json::Value;

/// The guest revision, bumped on any change to guest behavior, protocol or
/// state, and reported by `sync --version` and `probe`.
pub const MSYNC_REVISION: u32 = 1;
/// The control protocol version every request and reply carries.
pub const CONTROL_VERSION: u64 = 1;
/// The on-disk state layout this guest reads and writes.
pub const STATE_SCHEMA: u64 = 1;
/// The admission file, relative to the sync home.
pub const SYNC_ADMISSION: &str = "state/admission";
/// The transfer folder, relative to the sync home.
pub const SYNC_TRANSFERS: &str = "transfers";
/// The size of every transfer part but the last.
pub const SYNC_PART_BYTES: u64 = 4_194_304;
/// The longest control line, its newline included.
pub const FRAME_BYTES: usize = 65_536;
/// The mark ahead of the sync frame `exec` writes on stderr.
pub const SYNC_MARK: &[u8] = b"\x1emirage-sync ";
/// The largest delta `exec` writes inline in its sync frame.
pub const INLINE_BYTES: u64 = 1024 * 1024;

/// The JSON spelling every state file and reply uses: sorted keys, no
/// whitespace.
pub fn json_bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap_or_default()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Whether `value` is an identifier the wire accepts: 1 to 64 of
/// `[A-Za-z0-9_-]`.
pub fn is_identifier(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}
