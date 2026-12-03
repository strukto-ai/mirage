use std::borrow::Cow;
use std::fmt::Write;

const BOM: &[u8] = b"\xef\xbb\xbf";

/// The character set a text file is in, as `file` names it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Encoding {
    Ascii,
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Utf32Le,
    Utf32Be,
    Latin1,
    Extended,
}

impl Encoding {
    /// What a description says the text is.
    pub(super) fn words(self) -> &'static str {
        match self {
            Encoding::Ascii => "ASCII text",
            Encoding::Utf8 => "Unicode text, UTF-8 text",
            Encoding::Utf8Bom => "Unicode text, UTF-8 (with BOM) text",
            Encoding::Utf16Le => "Unicode text, UTF-16, little-endian text",
            Encoding::Utf16Be => "Unicode text, UTF-16, big-endian text",
            Encoding::Utf32Le => "Unicode text, UTF-32, little-endian",
            Encoding::Utf32Be => "Unicode text, UTF-32, big-endian",
            Encoding::Latin1 => "ISO-8859 text",
            Encoding::Extended => "Non-ISO extended-ASCII text",
        }
    }

    /// The charset a MIME answer names.
    pub(super) fn charset(self) -> &'static str {
        match self {
            Encoding::Ascii => "us-ascii",
            Encoding::Utf8 | Encoding::Utf8Bom => "utf-8",
            Encoding::Utf16Le => "utf-16le",
            Encoding::Utf16Be => "utf-16be",
            Encoding::Utf32Le => "utf-32le",
            Encoding::Utf32Be => "utf-32be",
            Encoding::Latin1 => "iso-8859-1",
            Encoding::Extended => "unknown-8bit",
        }
    }

    /// UTF-16 and UTF-32 text, which the content checks of raw bytes
    /// (JSON, CSV) never see as text.
    pub(super) fn wide(self) -> bool {
        matches!(
            self,
            Encoding::Utf16Le | Encoding::Utf16Be | Encoding::Utf32Le | Encoding::Utf32Be
        )
    }
}

/// A window of text: its encoding, the text the content checks read,
/// and what its lines are like.
pub(super) struct Text<'a> {
    pub(super) encoding: Encoding,
    /// The text as bytes a content check matches: the window itself, past
    /// a UTF-8 byte-order mark, or decoded to UTF-8 from UTF-16.
    pub(super) view: Cow<'a, [u8]>,
    /// The `, with ...` notes on line ends, line length and controls.
    pub(super) notes: String,
    /// NULs ended the window: the text is described without them, and
    /// its charset is binary.
    nul_ended: bool,
}

impl Text<'_> {
    /// The charset a MIME answer names.
    pub(super) fn charset(&self) -> &'static str {
        if self.nul_ended {
            "binary"
        } else {
            self.encoding.charset()
        }
    }
}

/// Bytes as `file` prints a string it read from a file: a byte outside
/// printable ASCII as a backslash and three octal digits.
pub(super) fn escaped(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    for &byte in bytes {
        if (0x20..0x7f).contains(&byte) {
            out.push(byte);
        } else {
            out.extend_from_slice(format!("\\{byte:03o}").as_bytes());
        }
    }
    out
}

/// A byte that may stand in text: the printable range, tab through
/// carriage return, bell, backspace and escape.
fn text_byte(byte: u8) -> bool {
    matches!(byte, 0x07..=0x0d | 0x1b | 0x20..=0x7e)
}

/// The window as text, or None when it is not text in any encoding
/// `file` knows. A byte encoding other than UTF-8 overlooks the NULs
/// that end the window, unless a single one ends a window of even length.
pub(super) fn read(whole: &[u8]) -> Option<Text<'_>> {
    if let Some(text) = wide(whole) {
        return Some(text);
    }
    let kept = whole.len() - whole.iter().rev().take_while(|&&byte| byte == 0).count();
    let (window, nul_ended) = (&whole[..kept], kept < whole.len());
    if window.is_empty() || (kept + 1 == whole.len() && whole.len() % 2 == 0) {
        return None;
    }
    if window.iter().all(|&byte| text_byte(byte) || byte == 0x85) {
        return Some(eight_bit(window, Encoding::Ascii, nul_ended));
    }
    if nul_ended {
        if utf8(window).is_some() {
            return None;
        }
    } else {
        if let Some(rest) = window.strip_prefix(BOM) {
            if !rest.is_empty() && utf8(rest).is_some() {
                return Some(Text {
                    encoding: Encoding::Utf8Bom,
                    view: Cow::Borrowed(rest),
                    notes: notes(utf8(window).into_iter().flatten()),
                    nul_ended,
                });
            }
        }
        if let Some(chars) = utf8(window) {
            return Some(Text {
                encoding: Encoding::Utf8,
                view: Cow::Borrowed(window),
                notes: notes(chars),
                nul_ended,
            });
        }
    }
    if window
        .iter()
        .all(|&byte| text_byte(byte) || byte == 0x85 || byte >= 0xa0)
    {
        return Some(eight_bit(window, Encoding::Latin1, nul_ended));
    }
    if window.iter().all(|&byte| text_byte(byte) || byte >= 0x80) {
        return Some(eight_bit(window, Encoding::Extended, nul_ended));
    }
    None
}

fn eight_bit(window: &[u8], encoding: Encoding, nul_ended: bool) -> Text<'_> {
    Text {
        encoding,
        view: Cow::Borrowed(window),
        notes: notes(window.iter().map(|&byte| u32::from(byte))),
        nul_ended,
    }
}

/// The characters of valid UTF-8 whose ASCII bytes are all text bytes.
fn utf8(bytes: &[u8]) -> Option<impl Iterator<Item = u32> + '_> {
    let text = std::str::from_utf8(bytes).ok()?;
    if !text.bytes().all(|byte| byte >= 0x80 || text_byte(byte)) {
        return None;
    }
    Some(text.chars().map(u32::from))
}

/// Text that starts with a UTF-32 or UTF-16 byte-order mark. A UTF-16
/// unit below 128 must be a text byte, except a NUL that ends the window.
fn wide(window: &[u8]) -> Option<Text<'_>> {
    if let Some(little) = match window {
        [0xff, 0xfe, 0, 0, ..] => Some(true),
        [0, 0, 0xfe, 0xff, ..] => Some(false),
        _ => None,
    } {
        let decoded: String = window[4..]
            .chunks_exact(4)
            .filter_map(|unit| {
                let unit: [u8; 4] = unit.try_into().ok()?;
                char::from_u32(if little {
                    u32::from_le_bytes(unit)
                } else {
                    u32::from_be_bytes(unit)
                })
            })
            .collect();
        return Some(Text {
            encoding: if little {
                Encoding::Utf32Le
            } else {
                Encoding::Utf32Be
            },
            view: Cow::Owned(decoded.into_bytes()),
            notes: String::new(),
            nul_ended: false,
        });
    }
    let little = match window {
        [0xff, 0xfe, ..] => true,
        [0xfe, 0xff, ..] => false,
        _ => return None,
    };
    let mut units: Vec<u16> = window[2..]
        .chunks_exact(2)
        .map(|unit| {
            let unit = [unit[0], unit[1]];
            if little {
                u16::from_le_bytes(unit)
            } else {
                u16::from_be_bytes(unit)
            }
        })
        .collect();
    if units.last() == Some(&0) {
        units.pop();
    }
    if units
        .iter()
        .any(|&unit| unit < 0x80 && !text_byte(unit as u8))
    {
        return None;
    }
    let decoded: String = char::decode_utf16(units.iter().copied())
        .filter_map(Result::ok)
        .collect();
    Some(Text {
        encoding: if little {
            Encoding::Utf16Le
        } else {
            Encoding::Utf16Be
        },
        view: Cow::Owned(decoded.into_bytes()),
        notes: notes(units.into_iter().map(u32::from)),
        nul_ended: false,
    })
}

/// The longest line at which `file` calls lines very long.
const LONG_LINE: usize = 300;

/// The `, with ...` notes for a run of characters: lines longer than
/// LONG_LINE, line terminators other than plain LF (a carriage return
/// ending the window is none), escapes and backspaces.
fn notes(chars: impl Iterator<Item = u32>) -> String {
    let mut chars = chars.peekable();
    let (mut longest, mut run) = (0usize, 0usize);
    let [mut crlf, mut cr, mut lf, mut nel, mut escape, mut backspace] = [false; 6];
    let mut after_cr = false;
    while let Some(character) = chars.next() {
        let ends_line = matches!(character, 0x0a | 0x0d | 0x85);
        match character {
            0x0d => match chars.peek() {
                Some(0x0a) => crlf = true,
                Some(_) => cr = true,
                None => {}
            },
            0x0a => lf |= !after_cr,
            0x85 => nel = true,
            _ => {
                run += 1;
                escape |= character == 0x1b;
                backspace |= character == 0x08;
            }
        }
        if ends_line {
            longest = longest.max(run);
            run = 0;
        }
        after_cr = character == 0x0d;
    }
    longest = longest.max(run);
    let mut out = String::new();
    if longest > LONG_LINE {
        let _ = write!(out, ", with very long lines ({longest})");
    }
    let ends: Vec<&str> = [(crlf, "CRLF"), (cr, "CR"), (lf, "LF"), (nel, "NEL")]
        .into_iter()
        .filter_map(|(seen, name)| seen.then_some(name))
        .collect();
    match ends.as_slice() {
        [] => out.push_str(", with no line terminators"),
        ["LF"] => {}
        _ => {
            let _ = write!(out, ", with {} line terminators", ends.join(", "));
        }
    }
    if escape {
        out.push_str(", with escape sequences");
    }
    if backspace {
        out.push_str(", with overstriking");
    }
    out
}
