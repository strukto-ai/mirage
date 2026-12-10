//! Why an archive was refused.

/// Why an archive was refused. Each names one rule, and the decoder checks
/// them in a fixed order, so every archive maps to exactly one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Reason {
    /// The first bytes are not [`MAGIC`](crate::MAGIC).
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
    /// Too many entries or header bytes, or body totals past [`MAX_INT`](crate::MAX_INT).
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
