//! The records an archive holds, how each is read from its JSON header and
//! written back in canonical form.

use std::collections::BTreeMap;
use std::fmt;

use crate::json::{self, Json, Writer};
use crate::limits::{MAX_INT, MAX_MTIME};
use crate::reason::Reason;

/// The most permission bits a mode may hold.
const MODE_BITS: u64 = 0o7777;

/// A SHA-256 digest, written as 64 lowercase hex digits.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Digest(pub [u8; 32]);

impl Digest {
    /// The digest of `bytes`.
    pub fn of(bytes: &[u8]) -> Self {
        use sha2::Digest as _;
        Self(sha2::Sha256::digest(bytes).into())
    }

    fn parse(text: &str) -> Option<Self> {
        if text.len() != 64 {
            return None;
        }
        let mut bytes = [0; 32];
        for (byte, pair) in bytes.iter_mut().zip(text.as_bytes().chunks(2)) {
            *byte = (nibble(pair[0])? << 4) | nibble(pair[1])?;
        }
        Some(Self(bytes))
    }
}

fn nibble(digit: u8) -> Option<u8> {
    match digit {
        b'0'..=b'9' => Some(digit - b'0'),
        b'a'..=b'f' => Some(digit - b'a' + 10),
        _ => None,
    }
}

impl fmt::Display for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.iter().try_for_each(|byte| write!(f, "{byte:02x}"))
    }
}

/// What an archive carries the guest to do.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Purpose {
    /// Fill an empty replica; every entry's parent is the root or a
    /// directory of the same archive, and nothing is removed.
    Hydrate,
    /// Bring a replica from `base` to `target`.
    Apply,
    /// What changed on the guest since `base`.
    Capture,
    /// The guest's whole tree after the run since `base`, when its delta
    /// would pass the archive limits. It follows the hydrate rules and
    /// replaces the root's tree.
    Image,
}

impl Purpose {
    fn as_str(self) -> &'static str {
        match self {
            Self::Hydrate => "hydrate",
            Self::Apply => "apply",
            Self::Capture => "capture",
            Self::Image => "image",
        }
    }

    /// Whether the archive holds a whole tree: every entry's parent is the
    /// root or a directory of the same archive, and nothing is removed.
    pub fn is_whole_tree(self) -> bool {
        matches!(self, Self::Hydrate | Self::Image)
    }
}

/// The first record. Which of `epoch`, `attempt`, `base` and `target` are
/// set depends on the purpose: a hydrate sets only `target`, an apply
/// `base` and `target`, a capture or an image `epoch`, `attempt` and
/// `base`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Control {
    pub purpose: Purpose,
    pub root: String,
    pub incarnation: String,
    pub epoch: Option<u64>,
    pub attempt: Option<String>,
    pub base: Option<u64>,
    pub target: Option<u64>,
}

/// A directory, by its permission bits and modification time.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Directory {
    pub path: String,
    pub mode: u16,
    pub mtime_ns: u64,
}

/// A regular file; its `size` body bytes follow the header.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct File {
    pub path: String,
    pub mode: u16,
    pub mtime_ns: u64,
    pub size: u64,
    pub sha256: Digest,
}

/// A symbolic link and its literal target.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Symlink {
    pub path: String,
    pub target: String,
}

/// A path the receiver deletes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Remove {
    pub path: String,
}

/// One record between the control record and the end.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Entry {
    Directory(Directory),
    File(File),
    Symlink(Symlink),
    Remove(Remove),
}

impl Entry {
    /// The entry's root-relative path.
    pub fn path(&self) -> &str {
        match self {
            Self::Directory(entry) => &entry.path,
            Self::File(entry) => &entry.path,
            Self::Symlink(entry) => &entry.path,
            Self::Remove(entry) => &entry.path,
        }
    }
}

/// The last record: the entries and body bytes before it, and the SHA-256
/// of every archive byte before its own length prefix.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct End {
    pub count: u64,
    pub bytes: u64,
    pub sha256: Digest,
}

/// A header, as one record of the archive holds it.
#[derive(Debug)]
pub(crate) enum Header {
    Control(Control),
    Entry(Entry),
    End(End),
}

/// The canonical JSON of a header.
pub trait Canonical {
    /// Appends the header's one canonical JSON spelling to `out`.
    fn write_json(&self, out: &mut Vec<u8>);
}

/// The canonical JSON of `header`, the exact bytes an archive carries.
pub fn canonical(header: &impl Canonical) -> Vec<u8> {
    let mut out = Vec::new();
    header.write_json(&mut out);
    out
}

impl Canonical for Control {
    fn write_json(&self, out: &mut Vec<u8>) {
        Writer::object(out)
            .optional_string("attempt", self.attempt.as_deref())
            .optional_integer("base", self.base)
            .optional_integer("epoch", self.epoch)
            .string("incarnation", &self.incarnation)
            .string("purpose", self.purpose.as_str())
            .string("root", &self.root)
            .optional_integer("target", self.target)
            .string("type", "control")
            .close();
    }
}

impl Canonical for Entry {
    fn write_json(&self, out: &mut Vec<u8>) {
        let mut object = Writer::object(out);
        match self {
            Self::Directory(entry) => object
                .integer("mode", entry.mode.into())
                .string("mtimeNs", &entry.mtime_ns.to_string())
                .string("path", &entry.path)
                .string("type", "directory"),
            Self::File(entry) => object
                .integer("mode", entry.mode.into())
                .string("mtimeNs", &entry.mtime_ns.to_string())
                .string("path", &entry.path)
                .string("sha256", &entry.sha256.to_string())
                .integer("size", entry.size)
                .string("type", "file"),
            Self::Symlink(entry) => object
                .string("path", &entry.path)
                .string("target", &entry.target)
                .string("type", "symlink"),
            Self::Remove(entry) => object.string("path", &entry.path).string("type", "remove"),
        }
        .close();
    }
}

impl Canonical for End {
    fn write_json(&self, out: &mut Vec<u8>) {
        Writer::object(out)
            .integer("bytes", self.bytes)
            .integer("count", self.count)
            .string("sha256", &self.sha256.to_string())
            .string("type", "end")
            .close();
    }
}

/// Reads one header: its JSON, then its kind and fields, then whether it is
/// spelled canonically. Paths are checked later, against the archive's order.
pub(crate) fn parse(raw: &[u8]) -> Result<Header, Reason> {
    let mut fields = json::parse_object(raw)?;
    let kind = match fields.get("type") {
        Some(Json::String(kind)) => kind.clone(),
        _ => return Err(Reason::Field),
    };
    let keys: &[&str] = match kind.as_str() {
        "control" => &[
            "attempt",
            "base",
            "epoch",
            "incarnation",
            "purpose",
            "root",
            "target",
            "type",
        ],
        "directory" => &["mode", "mtimeNs", "path", "type"],
        "file" => &["mode", "mtimeNs", "path", "sha256", "size", "type"],
        "symlink" => &["path", "target", "type"],
        "remove" => &["path", "type"],
        "end" => &["bytes", "count", "sha256", "type"],
        _ => return Err(Reason::Kind),
    };
    if !fields.keys().map(String::as_str).eq(keys.iter().copied()) {
        return Err(Reason::Field);
    }
    let mut out = Vec::with_capacity(raw.len());
    let header = match kind.as_str() {
        "control" => {
            let control = Control {
                purpose: match take_string(&mut fields, "purpose")?.as_str() {
                    "hydrate" => Purpose::Hydrate,
                    "apply" => Purpose::Apply,
                    "capture" => Purpose::Capture,
                    "image" => Purpose::Image,
                    _ => return Err(Reason::Field),
                },
                root: take_string(&mut fields, "root")?,
                incarnation: take_string(&mut fields, "incarnation")?,
                epoch: take_optional(&mut fields, "epoch", take_integer)?,
                attempt: take_optional(&mut fields, "attempt", take_string)?,
                base: take_optional(&mut fields, "base", take_integer)?,
                target: take_optional(&mut fields, "target", take_integer)?,
            };
            control.check()?;
            control.write_json(&mut out);
            Header::Control(control)
        }
        "end" => {
            let end = End {
                bytes: take_integer(&mut fields, "bytes")?,
                count: take_integer(&mut fields, "count")?,
                sha256: take_digest(&mut fields)?,
            };
            end.write_json(&mut out);
            Header::End(end)
        }
        _ => {
            let path = take_string(&mut fields, "path")?;
            let entry = match kind.as_str() {
                "directory" => Entry::Directory(Directory {
                    mode: take_mode(&mut fields)?,
                    mtime_ns: take_mtime(&mut fields)?,
                    path,
                }),
                "file" => Entry::File(File {
                    mode: take_mode(&mut fields)?,
                    mtime_ns: take_mtime(&mut fields)?,
                    size: take_integer(&mut fields, "size")?,
                    sha256: take_digest(&mut fields)?,
                    path,
                }),
                "symlink" => Entry::Symlink(Symlink {
                    target: take_string(&mut fields, "target")?,
                    path,
                }),
                _ => Entry::Remove(Remove { path }),
            };
            entry.check()?;
            entry.write_json(&mut out);
            Header::Entry(entry)
        }
    };
    if out != raw {
        return Err(Reason::Canonical);
    }
    Ok(header)
}

type Fields = BTreeMap<String, Json>;

fn take(fields: &mut Fields, key: &str) -> Json {
    fields.remove(key).unwrap_or(Json::Null)
}

fn take_string(fields: &mut Fields, key: &str) -> Result<String, Reason> {
    match take(fields, key) {
        Json::String(value) => Ok(value),
        _ => Err(Reason::Field),
    }
}

fn take_integer(fields: &mut Fields, key: &str) -> Result<u64, Reason> {
    match take(fields, key) {
        Json::Unsigned(value) if value <= MAX_INT => Ok(value),
        _ => Err(Reason::Field),
    }
}

fn take_optional<T>(
    fields: &mut Fields,
    key: &str,
    read: fn(&mut Fields, &str) -> Result<T, Reason>,
) -> Result<Option<T>, Reason> {
    match fields.get(key) {
        Some(Json::Null) => Ok(None),
        _ => read(fields, key).map(Some),
    }
}

fn take_mode(fields: &mut Fields) -> Result<u16, Reason> {
    match take(fields, "mode") {
        Json::Unsigned(value) if value <= MODE_BITS => Ok(value as u16),
        _ => Err(Reason::Field),
    }
}

fn take_mtime(fields: &mut Fields) -> Result<u64, Reason> {
    let text = take_string(fields, "mtimeNs")?;
    let decimal = text.bytes().all(|digit| digit.is_ascii_digit())
        && !text.is_empty()
        && (text == "0" || !text.starts_with('0'))
        && text.len() <= 19;
    match text.parse::<u64>() {
        Ok(value) if decimal && value <= MAX_MTIME => Ok(value),
        _ => Err(Reason::Field),
    }
}

fn take_digest(fields: &mut Fields) -> Result<Digest, Reason> {
    Digest::parse(&take_string(fields, "sha256")?).ok_or(Reason::Field)
}

/// `[A-Za-z0-9_-]{1,64}`, the form of a root and an attempt.
fn identifier(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

impl Control {
    /// Refuses fields out of range, or set where the purpose wants none.
    pub(crate) fn check(&self) -> Result<(), Reason> {
        let incarnation = self.incarnation.len() == 32
            && self
                .incarnation
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        let set = (
            self.epoch.is_some(),
            self.attempt.is_some(),
            self.base.is_some(),
            self.target.is_some(),
        );
        let shape = match self.purpose {
            Purpose::Hydrate => set == (false, false, false, true),
            Purpose::Apply => set == (false, false, true, true),
            Purpose::Capture | Purpose::Image => set == (true, true, true, false),
        };
        let ranged = [self.epoch, self.base, self.target]
            .into_iter()
            .flatten()
            .all(|value| value <= MAX_INT);
        if identifier(&self.root)
            && incarnation
            && shape
            && ranged
            && self.attempt.as_deref().is_none_or(identifier)
        {
            Ok(())
        } else {
            Err(Reason::Field)
        }
    }
}

impl Entry {
    /// Refuses fields out of range. The path is checked with the order.
    pub(crate) fn check(&self) -> Result<(), Reason> {
        let valid = match self {
            Self::Directory(entry) => {
                u64::from(entry.mode) <= MODE_BITS && entry.mtime_ns <= MAX_MTIME
            }
            Self::File(entry) => {
                u64::from(entry.mode) <= MODE_BITS
                    && entry.mtime_ns <= MAX_MTIME
                    && entry.size <= MAX_INT
            }
            Self::Symlink(entry) => !entry.target.contains('\0'),
            Self::Remove(_) => true,
        };
        if valid { Ok(()) } else { Err(Reason::Field) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const INCARNATION: &str = "0123456789abcdef0123456789abcdef";

    fn control(purpose: &str, fields: &str) -> String {
        format!(r#"{{{fields},"incarnation":"{INCARNATION}","purpose":"{purpose}","root":"main","#)
    }

    fn reason(raw: &str) -> Reason {
        parse(raw.as_bytes()).expect_err(raw)
    }

    #[test]
    fn reads_canonical_headers() {
        let raw = format!(
            r#"{}"target":7,"type":"control"}}"#,
            control("hydrate", r#""attempt":null,"base":null,"epoch":null"#)
        );
        let Header::Control(header) = parse(raw.as_bytes()).unwrap() else {
            panic!("not a control record");
        };
        assert_eq!(header.target, Some(7));
        assert_eq!(canonical(&header), raw.as_bytes());
    }

    #[test]
    fn refuses_every_spelling_but_the_canonical_one() {
        let directory = r#"{"mode":493,"mtimeNs":"1","path":"a","type":"directory"}"#;
        assert!(parse(directory.as_bytes()).is_ok());
        for raw in [
            r#"{"mode":493, "mtimeNs":"1","path":"a","type":"directory"}"#,
            r#" {"mode":493,"mtimeNs":"1","path":"a","type":"directory"}"#,
            r#"{"mtimeNs":"1","mode":493,"path":"a","type":"directory"}"#,
            r#"{"mode":493,"mtimeNs":"1","path":"\u0061","type":"directory"}"#,
            r#"{"mode":493,"mtimeNs":"1","path":"a\/b","type":"directory"}"#,
            r#"{"mode":493,"mtimeNs":"1","path":"a\u001F","type":"directory"}"#,
            r#"{"mode":493,"mtimeNs":"1","path":"a\u007f","type":"directory"}"#,
            r#"{"mode":493,"mtimeNs":"1","path":"\ud83d\ude00","type":"directory"}"#,
            r#"{"mode":4.93e2,"mtimeNs":"1","path":"a","type":"directory"}"#,
        ] {
            let expected = if raw.contains("e2") {
                Reason::Field
            } else {
                Reason::Canonical
            };
            assert_eq!(reason(raw), expected, "{raw}");
        }
    }

    #[test]
    fn checks_kind_and_fields_before_spelling() {
        assert_eq!(reason(r#"{"type":"fifo"}"#), Reason::Kind);
        assert_eq!(reason(r#"{"type":1}"#), Reason::Field);
        assert_eq!(reason(r#"[]"#), Reason::Json);
        assert_eq!(reason(r#"{"type": "remove", "path": 1}"#), Reason::Field);
        assert_eq!(
            reason(r#"{"path":"a","type":"remove","x":1}"#),
            Reason::Field
        );
        assert_eq!(
            reason(r#"{"mode":4096,"mtimeNs":"1","path":"a","type":"directory"}"#),
            Reason::Field
        );
        assert_eq!(
            reason(r#"{"mode":1,"mtimeNs":"9223372036854775808","path":"a","type":"directory"}"#),
            Reason::Field
        );
        assert_eq!(
            reason(r#"{"mode":1,"mtimeNs":"01","path":"a","type":"directory"}"#),
            Reason::Field
        );
        assert_eq!(
            reason(&format!(
                r#"{}"target":null,"type":"control"}}"#,
                control("hydrate", r#""attempt":null,"base":null,"epoch":null"#)
            )),
            Reason::Field
        );
        assert_eq!(
            reason(&format!(
                r#"{}"target":null,"type":"control"}}"#,
                control("capture", r#""attempt":"a b","base":1,"epoch":1"#)
            )),
            Reason::Field
        );
    }

    #[test]
    fn writes_digests_as_lowercase_hex() {
        let digest = Digest::of(b"");
        let text = digest.to_string();
        assert_eq!(
            text,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(Digest::parse(&text), Some(digest));
        assert_eq!(Digest::parse(&text.to_uppercase()), None);
    }
}
