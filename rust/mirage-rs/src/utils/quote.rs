use serde::Deserialize;

use crate::{Stream, StreamError, parse_config};

/// `shell` and `shell_always` are a diagnostic's shell-escape quoting, which
/// quotes a `:` too; the `ls_` styles and the rest are ls's
/// `--quoting-style` words, under which a `:` is ordinary.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Style {
    Shell,
    ShellAlways,
    Escape,
    Literal,
    LsShell,
    LsShellAlways,
    LsShellEscape,
    LsShellEscapeAlways,
    C,
    CMaybe,
    Locale,
    /// A word in a diagnostic as `quote()` writes it (`quote_arg`).
    Arg,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    style: Style,
    /// `-q`: a control prints as `?` under the styles that print it raw.
    #[serde(default)]
    hide: bool,
    /// `arg` under a UTF-8 locale.
    #[serde(default)]
    utf8: bool,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let Config { style, hide, utf8 } = parse_config(config)?;
    Ok(Box::new(Quote {
        style,
        hide,
        utf8,
        text: Vec::new(),
        finished: false,
    }))
}

struct Quote {
    style: Style,
    hide: bool,
    utf8: bool,
    text: Vec<u8>,
    finished: bool,
}

impl Stream for Quote {
    fn feed(&mut self, input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.finished {
            self.text.extend_from_slice(input);
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if std::mem::replace(&mut self.finished, true) {
            return Ok(());
        }
        let text = std::mem::take(&mut self.text);
        match self.style {
            Style::Shell => out.extend(shell_quoted(&text)),
            Style::ShellAlways => out.extend(shell(&text, true, true)),
            Style::LsShellEscape => out.extend(shell(&text, false, false)),
            Style::LsShellEscapeAlways => out.extend(shell(&text, true, false)),
            Style::LsShell => out.extend(shell_raw(&text, false, self.hide)),
            Style::LsShellAlways => out.extend(shell_raw(&text, true, self.hide)),
            Style::Literal => raw(&text, self.hide, out),
            Style::C => c_style(&text, b"\"", b"\"", true, out),
            Style::CMaybe => {
                if characters(&text).any(|(c, _)| unprintable(c) || c == Some('"')) {
                    c_style(&text, b"\"", b"\"", true, out);
                } else {
                    out.extend_from_slice(&text);
                }
            }
            Style::Arg => out.extend(quote_arg(&text, self.utf8)),
            Style::Locale => c_style(
                &text,
                "\u{2018}".as_bytes(),
                "\u{2019}".as_bytes(),
                false,
                out,
            ),
            Style::Escape => {
                for (c, bytes) in characters(&text) {
                    if matches!(c, Some(' ' | '\\')) {
                        out.push(b'\\');
                        out.extend_from_slice(bytes);
                    } else if unprintable(c) {
                        escape(c, bytes, out);
                    } else {
                        out.extend_from_slice(bytes);
                    }
                }
            }
        }
        Ok(())
    }
}

fn characters(text: &[u8]) -> impl Iterator<Item = (Option<char>, &[u8])> {
    text.utf8_chunks().flat_map(|chunk| {
        let valid = chunk.valid();
        let chars = valid
            .char_indices()
            .map(move |(at, c)| (Some(c), &valid.as_bytes()[at..at + c.len_utf8()]));
        chars.chain(chunk.invalid().chunks(1).map(|byte| (None, byte)))
    })
}

// Match the hosts' UTF-8 locale policy. Unassigned code points stay ordinary
// so updating Unicode's assignments cannot change a diagnostic's spelling.
pub(crate) fn escaped(c: Option<char>) -> bool {
    c.is_some_and(|c| matches!(u32::from(c), 0..=0x1f | 0x7f..=0x9f | 0x2028 | 0x2029))
}

/// What an ls style escapes, or hides under `-q`: a control, and a byte
/// that is no UTF-8.
fn unprintable(c: Option<char>) -> bool {
    c.is_none() || escaped(c)
}

/// One byte the way `cmp -b` shows it: cat -v's alphabet, a tab as `^I`.
pub(crate) fn visible(byte: u8, out: &mut Vec<u8>) {
    let mut low = byte;
    if low >= 128 {
        out.extend_from_slice(b"M-");
        low -= 128;
    }
    match low {
        127 => out.extend_from_slice(b"^?"),
        0..32 => out.extend_from_slice(&[b'^', low + 64]),
        _ => out.push(low),
    }
}

const NAMES: [&[u8]; 32] = [
    b"nul", b"soh", b"stx", b"etx", b"eot", b"enq", b"ack", b"bel", b"bs", b"ht", b"lf", b"vt",
    b"ff", b"cr", b"so", b"si", b"dle", b"dc1", b"dc2", b"dc3", b"dc4", b"nak", b"syn", b"etb",
    b"can", b"em", b"sub", b"esc", b"fs", b"gs", b"rs", b"us",
];

/// A control character's ASCII name, or the byte itself.
pub(crate) fn named_byte(byte: &u8) -> &[u8] {
    match *byte {
        0..=31 => NAMES[usize::from(*byte)],
        127 => b"del",
        _ => std::slice::from_ref(byte),
    }
}

/// The C escapes for BEL through CR, in byte order.
const ESCAPES: [&str; 7] = ["\\a", "\\b", "\\t", "\\n", "\\v", "\\f", "\\r"];

fn octal(byte: u8) -> [u8; 3] {
    [
        b'0' + (byte >> 6),
        b'0' + ((byte >> 3) & 7),
        b'0' + (byte & 7),
    ]
}

/// The byte displayed by od -c and hexdump %_c, at most three columns.
pub(crate) fn dump_char(byte: u8, scratch: &mut [u8; 3]) -> &[u8] {
    match byte {
        0 => b"\\0",
        7..=13 => ESCAPES[usize::from(byte - 7)].as_bytes(),
        32..=126 => {
            scratch[0] = byte;
            &scratch[..1]
        }
        _ => {
            *scratch = octal(byte);
            scratch
        }
    }
}

fn escape(c: Option<char>, bytes: &[u8], out: &mut Vec<u8>) {
    if let Some(ch @ '\x07'..='\r') = c {
        out.extend_from_slice(ESCAPES[ch as usize - 7].as_bytes());
    } else {
        for &byte in bytes {
            out.push(b'\\');
            out.extend_from_slice(&octal(byte));
        }
    }
}

/// A word as gnulib's `quote()` writes it in the C locale, the quotes
/// left to the message: named C escapes, `\'` and `\\`, every other byte
/// outside the printable ASCII range as three octal digits.
pub(crate) fn quoted(text: &[u8]) -> String {
    let mut out = String::new();
    for &byte in text {
        match byte {
            7..=13 => out.push_str(ESCAPES[usize::from(byte - 7)]),
            b'\'' => out.push_str("\\'"),
            b'\\' => out.push_str("\\\\"),
            32..=126 => out.push(char::from(byte)),
            _ => {
                out.push('\\');
                out.extend(octal(byte).map(char::from));
            }
        }
    }
    out
}

/// A word as gnulib's `quote()` writes it, quotes included: under a UTF-8
/// locale between `‘` and `’`, a valid character as itself but a control,
/// a backslash and a byte that is no UTF-8 escaped; in the C locale between
/// `'` and `'` with `quoted`'s escapes.
pub(crate) fn quote_arg(text: &[u8], utf8: bool) -> Vec<u8> {
    if !utf8 {
        return [b"'", quoted(text).as_bytes(), b"'"].concat();
    }
    let mut out = Vec::new();
    c_style(
        text,
        "\u{2018}".as_bytes(),
        "\u{2019}".as_bytes(),
        false,
        &mut out,
    );
    out
}

pub(crate) fn shell_quoted(text: &[u8]) -> Vec<u8> {
    shell(text, false, true)
}

/// Each character as itself, an unprintable one as `?` when `hide` asks.
fn raw(text: &[u8], hide: bool, out: &mut Vec<u8>) {
    for (c, bytes) in characters(text) {
        if hide && unprintable(c) {
            out.push(b'?');
        } else {
            out.extend_from_slice(bytes);
        }
    }
}

/// `"..."` (or `open` and `close`) around C escapes: a backslash doubled,
/// an unprintable character as its escape, and a `"` escaped where `quote`
/// says it ends the quotes.
fn c_style(text: &[u8], open: &[u8], close: &[u8], quote: bool, out: &mut Vec<u8>) {
    out.extend_from_slice(open);
    for (c, bytes) in characters(text) {
        if c == Some('\\') || (quote && c == Some('"')) {
            out.push(b'\\');
            out.extend_from_slice(bytes);
        } else if unprintable(c) {
            escape(c, bytes, out);
        } else {
            out.extend_from_slice(bytes);
        }
    }
    out.extend_from_slice(close);
}

/// Characters that rule out `"..."` double-quoting around an apostrophe.
const DOUBLE_BLOCKERS: &[u8] = b"!\"#$&()*;<=>?[\\^`{|}~";

/// ls's `shell` and `shell-always`: the shell-escape choice of bare,
/// `"..."` or `'...'`, but a control stays itself, or `?` under `hide`
/// as a byte that is no UTF-8 does, and of the controls only a tab, a
/// newline and a carriage return call for quotes.
fn shell_raw(text: &[u8], always: bool, hide: bool) -> Vec<u8> {
    const ALWAYS: &[u8] = b" !\"$&'()*;<=>?[\\^`|\t\n\r";
    let special =
        |c: Option<char>, set: &[u8]| c.is_some_and(|c| c.is_ascii() && set.contains(&(c as u8)));
    let mut out = Vec::new();
    let bare = !always
        && !text.is_empty()
        && text != b"{"
        && text != b"}"
        && !matches!(text.first(), Some(b'#' | b'~'))
        && characters(text).all(|(c, _)| !special(c, ALWAYS));
    if bare {
        raw(text, hide, &mut out);
        return out;
    }
    if text.contains(&b'\'')
        && characters(text).all(|(c, _)| !escaped(c) && !special(c, DOUBLE_BLOCKERS))
    {
        out.push(b'"');
        out.extend_from_slice(text);
        out.push(b'"');
        return out;
    }
    out.push(b'\'');
    for (c, bytes) in characters(text) {
        if bytes == b"'" {
            out.extend_from_slice(b"'\\''");
        } else if hide && unprintable(c) {
            out.push(b'?');
        } else {
            out.extend_from_slice(bytes);
        }
    }
    out.push(b'\'');
    out
}

/// `text` in shell-escape quoting, as a diagnostic names a word
/// (`diagnostic`, which quotes a `:` too) or ls a name: bare
/// when a shell reads it back as itself, else `'...'` with a quote as
/// `'\''` and a run of controls as one `$'...'` group, or `"..."` for a
/// word whose only trouble is a quote. A character past ASCII is ordinary,
/// as under a UTF-8 locale, except the C1 controls and U+2028 and U+2029;
/// a byte that is no UTF-8 is ordinary in a diagnostic and escaped in a
/// name.
fn shell(text: &[u8], always: bool, diagnostic: bool) -> Vec<u8> {
    const ALWAYS: &[u8] = b" !\"$&'()*;<=>?[\\^`|";
    let special =
        |c: Option<char>, set: &[u8]| c.is_some_and(|c| c.is_ascii() && set.contains(&(c as u8)));
    let odd = |c: Option<char>| {
        if diagnostic {
            escaped(c)
        } else {
            unprintable(c)
        }
    };
    let bare = !always
        && !text.is_empty()
        && text != b"{"
        && text != b"}"
        && !matches!(text.first(), Some(b'#' | b'~'))
        && characters(text)
            .all(|(c, _)| !odd(c) && !special(c, ALWAYS) && !(diagnostic && c == Some(':')));
    if bare {
        return text.to_vec();
    }
    if text.contains(&b'\'')
        && characters(text).all(|(c, _)| !odd(c) && !special(c, DOUBLE_BLOCKERS))
    {
        return [b"\"", text, b"\""].concat();
    }
    let mut out = vec![b'\''];
    let mut in_escape = false;
    for (c, bytes) in characters(text) {
        if odd(c) {
            if !in_escape {
                out.extend_from_slice(b"'$'");
                in_escape = true;
            }
            escape(c, bytes, &mut out);
        } else if bytes == b"'" {
            out.extend_from_slice(b"'\\''");
            in_escape = false;
        } else {
            if in_escape {
                out.extend_from_slice(b"''");
                in_escape = false;
            }
            out.extend_from_slice(bytes);
        }
    }
    out.push(b'\'');
    out
}

/// C-locale shell-escape-always quoting for `stat %N`: always quoted, with
/// every control byte (`< 0x20`) and every byte `>= 0x7f` lifted into `$'...'`
/// runs using named C escapes or three-digit octal. A name holding `'` with no
/// double-quote blockers (allowing leading `#` and `~`) uses `"..."`.
pub(crate) fn shell_c_always(text: &[u8]) -> Vec<u8> {
    let needs_escape = |b: u8| !(b' '..0x7f).contains(&b);
    let double_quotable = text.iter().enumerate().all(|(index, &b)| {
        !needs_escape(b)
            && !(DOUBLE_BLOCKERS.contains(&b) && !(index == 0 && matches!(b, b'#' | b'~')))
    });
    if text.contains(&b'\'') && double_quotable {
        return [b"\"", text, b"\""].concat();
    }
    let mut out = vec![b'\''];
    let mut in_escape = false;
    for &byte in text {
        if needs_escape(byte) {
            if !in_escape {
                out.extend_from_slice(b"'$'");
                in_escape = true;
            }
            let c = (byte < 0x80).then_some(char::from(byte));
            escape(c, std::slice::from_ref(&byte), &mut out);
        } else if byte == b'\'' {
            out.extend_from_slice(b"'\\''");
            in_escape = false;
        } else {
            if in_escape {
                out.extend_from_slice(b"''");
                in_escape = false;
            }
            out.push(byte);
        }
    }
    out.push(b'\'');
    out
}

#[cfg(test)]
mod tests {
    use super::{quote_arg, shell_quoted};

    #[test]
    fn arg_quotes_as_find_names_a_file_in_each_locale() {
        for (text, c, utf8) in [
            (&b"nosuch"[..], "'nosuch'", "\u{2018}nosuch\u{2019}"),
            (b"it's", "'it\\'s'", "\u{2018}it's\u{2019}"),
            (b"a\tb", "'a\\tb'", "\u{2018}a\\tb\u{2019}"),
            (b"a\\b", "'a\\\\b'", "\u{2018}a\\\\b\u{2019}"),
            (
                "\u{e9}".as_bytes(),
                "'\\303\\251'",
                "\u{2018}\u{e9}\u{2019}",
            ),
            (b"x\xffy", "'x\\377y'", "\u{2018}x\\377y\u{2019}"),
        ] {
            assert_eq!(quote_arg(text, false), c.as_bytes());
            assert_eq!(quote_arg(text, true), utf8.as_bytes());
        }
    }
    use crate::open;

    #[test]
    fn styles_preserve_utf8_and_raw_bytes_across_every_chunk_boundary() {
        let name = "a '\t\u{85}\u{2028}é😀\\".as_bytes();
        let name = [name, b"\xff"].concat();
        for (style, expected) in [
            ("shell", shell_quoted(&name)),
            ("shell_always", shell_quoted(&name)),
            (
                "escape",
                b"a\\ '\\t\\302\\205\\342\\200\\250\xc3\xa9\xf0\x9f\x98\x80\\\\\\377".to_vec(),
            ),
        ] {
            for split in 0..=name.len() {
                let config = serde_json::json!({"style": style}).to_string();
                let mut stream = open("quote", config.as_bytes()).expect("quote style");
                let mut out = Vec::new();
                stream.feed(&name[..split], &mut out).unwrap();
                stream.feed(&name[split..], &mut out).unwrap();
                assert!(out.is_empty());
                stream.finish(&mut out).unwrap();
                stream.finish(&mut out).unwrap();
                assert_eq!(out, expected, "{style}, split {split}");
            }
        }
    }

    #[test]
    fn always_style_wraps_plain_names_and_escape_leaves_empty_names_empty() {
        for (style, input, expected) in [
            ("shell", "plain", "plain"),
            ("shell_always", "plain", "'plain'"),
            ("shell_always", "it's", "\"it's\""),
            ("shell_always", "", "''"),
            ("escape", "", ""),
        ] {
            let config = serde_json::json!({"style": style}).to_string();
            let mut stream = open("quote", config.as_bytes()).unwrap();
            let mut out = Vec::new();
            stream.feed(input.as_bytes(), &mut out).unwrap();
            stream.finish(&mut out).unwrap();
            assert_eq!(out, expected.as_bytes());
        }
    }

    // A name with a byte that is no UTF-8, pinned the same way.
    #[test]
    fn ls_styles_escape_or_hide_a_byte_that_is_no_utf8() {
        for (style, hide, expected) in [
            ("c", false, &b"\"a\\377b\""[..]),
            ("c_maybe", false, b"\"a\\377b\""),
            ("locale", false, "\u{2018}a\\377b\u{2019}".as_bytes()),
            ("escape", false, b"a\\377b"),
            ("literal", false, b"a\xffb"),
            ("literal", true, b"a?b"),
            ("ls_shell", false, b"a\xffb"),
            ("ls_shell", true, b"a?b"),
            ("ls_shell_always", false, b"'a\xffb'"),
            ("ls_shell_escape", false, b"'a'$'\\377''b'"),
            ("ls_shell_escape_always", false, b"'a'$'\\377''b'"),
            ("shell", false, b"a\xffb"),
        ] {
            let config = serde_json::json!({"style": style, "hide": hide}).to_string();
            let mut stream = open("quote", config.as_bytes()).unwrap();
            let mut out = Vec::new();
            stream.feed(b"a\xffb", &mut out).unwrap();
            stream.finish(&mut out).unwrap();
            assert_eq!(out, expected, "{style}, hide {hide}");
        }
    }

    fn quoted(style: &str, hide: bool, text: &str) -> String {
        let config = serde_json::json!({"style": style, "hide": hide}).to_string();
        let mut stream = open("quote", config.as_bytes()).expect("quote style");
        let mut out = Vec::new();
        stream.feed(text.as_bytes(), &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        String::from_utf8(out).expect("utf-8")
    }

    // ls --quoting-style over each name, pinned on debian:stable-slim
    // under C.UTF-8.
    #[test]
    fn ls_styles_quote_each_name_as_ls_does() {
        let names = [
            "x", "{", "}", "#a", "a#", "a b", "it's", "it's$", "a\\b", "a\"b", "~x", "x~", "-3",
            "a:b", "a=b", "a%b", "a{b", "\u{e9}", "a\tb", "a\u{1}b", "a\u{1}'b", "a\rb", "a\u{b}b",
            "a\u{7f}b", "\u{85}x",
        ];
        let table: [(&str, bool, [&str; 25]); 9] = [
            (
                "literal",
                true,
                [
                    "x", "{", "}", "#a", "a#", "a b", "it's", "it's$", "a\\b", "a\"b", "~x", "x~",
                    "-3", "a:b", "a=b", "a%b", "a{b", "\u{e9}", "a?b", "a?b", "a?'b", "a?b", "a?b",
                    "a?b", "?x",
                ],
            ),
            (
                "ls_shell",
                false,
                [
                    "x",
                    "'{'",
                    "'}'",
                    "'#a'",
                    "a#",
                    "'a b'",
                    "\"it's\"",
                    "'it'\\''s$'",
                    "'a\\b'",
                    "'a\"b'",
                    "'~x'",
                    "x~",
                    "-3",
                    "a:b",
                    "'a=b'",
                    "a%b",
                    "a{b",
                    "\u{e9}",
                    "'a\tb'",
                    "a\u{1}b",
                    "'a\u{1}'\\''b'",
                    "'a\rb'",
                    "a\u{b}b",
                    "a\u{7f}b",
                    "\u{85}x",
                ],
            ),
            (
                "ls_shell",
                true,
                [
                    "x",
                    "'{'",
                    "'}'",
                    "'#a'",
                    "a#",
                    "'a b'",
                    "\"it's\"",
                    "'it'\\''s$'",
                    "'a\\b'",
                    "'a\"b'",
                    "'~x'",
                    "x~",
                    "-3",
                    "a:b",
                    "'a=b'",
                    "a%b",
                    "a{b",
                    "\u{e9}",
                    "'a?b'",
                    "a?b",
                    "'a?'\\''b'",
                    "'a?b'",
                    "a?b",
                    "a?b",
                    "?x",
                ],
            ),
            (
                "ls_shell_always",
                false,
                [
                    "'x'",
                    "'{'",
                    "'}'",
                    "'#a'",
                    "'a#'",
                    "'a b'",
                    "\"it's\"",
                    "'it'\\''s$'",
                    "'a\\b'",
                    "'a\"b'",
                    "'~x'",
                    "'x~'",
                    "'-3'",
                    "'a:b'",
                    "'a=b'",
                    "'a%b'",
                    "'a{b'",
                    "'\u{e9}'",
                    "'a\tb'",
                    "'a\u{1}b'",
                    "'a\u{1}'\\''b'",
                    "'a\rb'",
                    "'a\u{b}b'",
                    "'a\u{7f}b'",
                    "'\u{85}x'",
                ],
            ),
            (
                "ls_shell_escape",
                false,
                [
                    "x",
                    "'{'",
                    "'}'",
                    "'#a'",
                    "a#",
                    "'a b'",
                    "\"it's\"",
                    "'it'\\''s$'",
                    "'a\\b'",
                    "'a\"b'",
                    "'~x'",
                    "x~",
                    "-3",
                    "a:b",
                    "'a=b'",
                    "a%b",
                    "a{b",
                    "\u{e9}",
                    "'a'$'\\t''b'",
                    "'a'$'\\001''b'",
                    "'a'$'\\001'\\''b'",
                    "'a'$'\\r''b'",
                    "'a'$'\\v''b'",
                    "'a'$'\\177''b'",
                    "''$'\\302\\205''x'",
                ],
            ),
            (
                "ls_shell_escape_always",
                false,
                [
                    "'x'",
                    "'{'",
                    "'}'",
                    "'#a'",
                    "'a#'",
                    "'a b'",
                    "\"it's\"",
                    "'it'\\''s$'",
                    "'a\\b'",
                    "'a\"b'",
                    "'~x'",
                    "'x~'",
                    "'-3'",
                    "'a:b'",
                    "'a=b'",
                    "'a%b'",
                    "'a{b'",
                    "'\u{e9}'",
                    "'a'$'\\t''b'",
                    "'a'$'\\001''b'",
                    "'a'$'\\001'\\''b'",
                    "'a'$'\\r''b'",
                    "'a'$'\\v''b'",
                    "'a'$'\\177''b'",
                    "''$'\\302\\205''x'",
                ],
            ),
            (
                "c",
                false,
                [
                    "\"x\"",
                    "\"{\"",
                    "\"}\"",
                    "\"#a\"",
                    "\"a#\"",
                    "\"a b\"",
                    "\"it's\"",
                    "\"it's$\"",
                    "\"a\\\\b\"",
                    "\"a\\\"b\"",
                    "\"~x\"",
                    "\"x~\"",
                    "\"-3\"",
                    "\"a:b\"",
                    "\"a=b\"",
                    "\"a%b\"",
                    "\"a{b\"",
                    "\"\u{e9}\"",
                    "\"a\\tb\"",
                    "\"a\\001b\"",
                    "\"a\\001'b\"",
                    "\"a\\rb\"",
                    "\"a\\vb\"",
                    "\"a\\177b\"",
                    "\"\\302\\205x\"",
                ],
            ),
            (
                "c_maybe",
                false,
                [
                    "x",
                    "{",
                    "}",
                    "#a",
                    "a#",
                    "a b",
                    "it's",
                    "it's$",
                    "a\\b",
                    "\"a\\\"b\"",
                    "~x",
                    "x~",
                    "-3",
                    "a:b",
                    "a=b",
                    "a%b",
                    "a{b",
                    "\u{e9}",
                    "\"a\\tb\"",
                    "\"a\\001b\"",
                    "\"a\\001'b\"",
                    "\"a\\rb\"",
                    "\"a\\vb\"",
                    "\"a\\177b\"",
                    "\"\\302\\205x\"",
                ],
            ),
            (
                "locale",
                false,
                [
                    "\u{2018}x\u{2019}",
                    "\u{2018}{\u{2019}",
                    "\u{2018}}\u{2019}",
                    "\u{2018}#a\u{2019}",
                    "\u{2018}a#\u{2019}",
                    "\u{2018}a b\u{2019}",
                    "\u{2018}it's\u{2019}",
                    "\u{2018}it's$\u{2019}",
                    "\u{2018}a\\\\b\u{2019}",
                    "\u{2018}a\"b\u{2019}",
                    "\u{2018}~x\u{2019}",
                    "\u{2018}x~\u{2019}",
                    "\u{2018}-3\u{2019}",
                    "\u{2018}a:b\u{2019}",
                    "\u{2018}a=b\u{2019}",
                    "\u{2018}a%b\u{2019}",
                    "\u{2018}a{b\u{2019}",
                    "\u{2018}\u{e9}\u{2019}",
                    "\u{2018}a\\tb\u{2019}",
                    "\u{2018}a\\001b\u{2019}",
                    "\u{2018}a\\001'b\u{2019}",
                    "\u{2018}a\\rb\u{2019}",
                    "\u{2018}a\\vb\u{2019}",
                    "\u{2018}a\\177b\u{2019}",
                    "\u{2018}\\302\\205x\u{2019}",
                ],
            ),
        ];
        for (style, hide, expected) in table {
            for (name, want) in names.iter().zip(expected) {
                assert_eq!(quoted(style, hide, name), want, "{style} {hide} {name:?}");
            }
        }
        assert_eq!(quoted("shell", false, "a:b"), "'a:b'");
    }

    #[test]
    fn shell_quoting_matches_gnu_shell_escape() {
        for (text, quoted) in [
            ("x", "x"),
            ("", "''"),
            ("{", "'{'"),
            ("#a", "'#a'"),
            ("a#", "a#"),
            ("a b", "'a b'"),
            ("it's", "\"it's\""),
            ("it's$", "'it'\\''s$'"),
            ("a\u{9}b", "'a'$'\\t''b'"),
            ("a\u{1}'b", "'a'$'\\001'\\''b'"),
            ("é", "é"),
            ("\u{85}x", "''$'\\302\\205''x'"),
            ("a\u{2028}", "'a'$'\\342\\200\\250'"),
            ("~", "'~'"),
            ("-3", "-3"),
            (" 1", "' 1'"),
            ("\u{1}\u{2}z", "''$'\\001\\002''z'"),
        ] {
            assert_eq!(shell_quoted(text.as_bytes()), quoted.as_bytes(), "{text:?}");
        }
        assert_eq!(shell_quoted(b"a\xffb"), b"a\xffb");
    }

    #[test]
    fn shell_c_always_quotes_every_name_like_gnu_stat_n() {
        for (text, quoted) in [
            ("plain", "'plain'"),
            ("", "''"),
            ("it's", "\"it's\""),
            ("it's$", "'it'\\''s$'"),
            ("a\u{1}'b", "'a'$'\\001'\\''b'"),
            ("a\tb", "'a'$'\\t''b'"),
            ("é", "''$'\\303\\251'"),
        ] {
            assert_eq!(
                super::shell_c_always(text.as_bytes()),
                quoted.as_bytes(),
                "{text:?}"
            );
        }
    }
}
