//! `MSYNC1`, the archive a sync guest and Mirage's hosts exchange: a magic
//! line, then length-prefixed canonical JSON headers, each file header
//! followed by its body, and an end record that counts and digests what
//! came before it.
//!
//! Neither side does I/O here. [`Decoder`] takes bytes as they arrive and
//! yields headers and borrowed body slices; [`Encoder`] appends records to a
//! buffer and hashes the body bytes its caller writes. Both enforce the
//! same rules, in the same order, so an archive one side writes is one the
//! other accepts, and a bad one is refused with the same [`Reason`].
//!
//! A header is accepted only in its canonical spelling: keys in sorted
//! order, no whitespace, integers in plain decimal, text as raw UTF-8 with
//! only `"`, `\` and C0 controls escaped (`\b \t \n \f \r` by name, the
//! rest as lowercase `\u00xx`). Each record is checked in this order, and
//! the first rule broken is the reason: length, header-byte limit, JSON,
//! duplicate key, kind, fields, canonical spelling, record position, path
//! form, path order, parent kind, entry limit, body total; then body
//! digest; at the end, counts, archive digest, and nothing trailing.
//!
//! JSON here is what `serde_json` reads: a number outside a double's range,
//! a lone surrogate escape, or nesting past 128 levels is `json`; `-0` and
//! any float are `field`.
#![forbid(unsafe_code)]

mod decode;
mod encode;
mod header;
mod json;
mod order;
mod path;

pub use decode::{Decoder, Event};
pub use encode::Encoder;
pub use header::{
    Canonical, Control, Digest, Directory, End, Entry, File, Purpose, Remove, Symlink, canonical,
};
pub use path::compare_paths;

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

/// Why an archive was refused. Each names one rule, and the decoder checks
/// them in a fixed order, so every archive maps to exactly one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Reason {
    /// The first bytes are not [`MAGIC`].
    Magic,
    /// The input ended inside the archive.
    Truncated,
    /// A header length outside `1..=FRAME_BYTES`.
    HeaderLength,
    /// A header that is not one JSON object.
    Json,
    /// A JSON object with a key twice.
    DuplicateKey,
    /// A header whose `type` is not a record kind.
    Kind,
    /// A missing, extra or out-of-range header field.
    Field,
    /// A valid header not spelled in its one canonical form.
    Canonical,
    /// A path that is not a root-relative, normalized UTF-8 path.
    Path,
    /// A record out of place: the control record not first, or a path not
    /// after the one before it.
    Order,
    /// An entry below a non-directory, or one a hydrate cannot hold.
    Contradiction,
    /// End counts that do not match what came before.
    Size,
    /// A body or archive whose SHA-256 does not match.
    Digest,
    /// Bytes after the end record.
    Trailing,
    /// Too many entries or header bytes, or body totals past [`MAX_INT`].
    Limit,
}

impl Reason {
    /// The reason as the wire and both hosts name it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Magic => "magic",
            Self::Truncated => "truncated",
            Self::HeaderLength => "header_length",
            Self::Json => "json",
            Self::DuplicateKey => "duplicate_key",
            Self::Kind => "kind",
            Self::Field => "field",
            Self::Canonical => "canonical",
            Self::Path => "path",
            Self::Order => "order",
            Self::Contradiction => "contradiction",
            Self::Size => "size",
            Self::Digest => "digest",
            Self::Trailing => "trailing",
            Self::Limit => "limit",
        }
    }
}

impl std::fmt::Display for Reason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for Reason {}
