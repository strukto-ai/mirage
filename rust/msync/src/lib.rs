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
mod limits;
mod order;
mod path;
mod reason;

pub use decode::{Decoder, Event};
pub use encode::Encoder;
pub use header::{
    Canonical, Control, Digest, Directory, End, Entry, File, Purpose, Remove, Symlink, canonical,
};
pub use limits::{ENTRY_LIMIT, FRAME_BYTES, HEADER_BYTES, MAGIC, MAX_INT, MAX_MTIME, PATH_BYTES};
pub use path::compare_paths;
pub use reason::Reason;
