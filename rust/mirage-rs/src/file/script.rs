use memchr::{memchr_iter, memmem};

use super::text::{Encoding, Text, escaped};

/// What a text content check found: its words, its MIME type and how
/// the encoding's words follow them.
pub(super) struct Hit {
    pub(super) words: Vec<u8>,
    pub(super) mime: &'static str,
    pub(super) form: Form,
}

#[derive(Clone, Copy)]
pub(super) enum Form {
    /// The words alone, as for JSON or a key file.
    Alone,
    /// The words, the joiner, the encoding's words, `executable` for a
    /// script, then the line notes unless `notes` is false.
    Typed {
        joiner: &'static str,
        executable: bool,
        notes: bool,
    },
}

const TYPED: Form = Form::Typed {
    joiner: ", ",
    executable: false,
    notes: true,
};
const SCRIPT: Form = Form::Typed {
    joiner: ", ",
    executable: true,
    notes: true,
};

fn hit(words: impl Into<Vec<u8>>, mime: &'static str, form: Form) -> Hit {
    Hit {
        words: words.into(),
        mime,
        form,
    }
}

/// How far into the text an HTML tag or a makefile line is looked for.
const NEAR_START: usize = 4096;
/// How far in a `%PDF-` that does not open the file may start.
const PDF_INSIDE: usize = 1024;

/// What the text is, by its content. Where two checks match, the one
/// `file` ranks higher wins; the ranks below were read off its answers
/// for files that match two checks at once.
pub(super) fn detect(text: &Text<'_>, raw: &[u8]) -> Option<Hit> {
    if matches!(text.encoding, Encoding::Utf32Le | Encoding::Utf32Be) {
        return None;
    }
    let view: &[u8] = &text.view;
    let lines: Vec<(usize, &[u8])> = lines(view).collect();
    let mut best: Option<(u8, Hit)> = None;
    let mut offer = |rank: u8, found: Option<Hit>| {
        if let Some(found) = found {
            if best.as_ref().is_none_or(|(held, _)| rank > *held) {
                best = Some((rank, found));
            }
        }
    };
    offer(100, mail(view));
    if let Some((rank, found)) = shebang(view) {
        offer(rank, Some(found));
    }
    offer(100, xml(view));
    offer(100, php(view));
    offer(100, pem(view));
    offer(100, ssh_key(view));
    offer(100, postscript(view));
    offer(100, rtf(view));
    offer(100, svg(view));
    offer(100, card(view));
    if !text.encoding.wide() {
        offer(98, json(raw));
        offer(97, csv(raw));
    }
    offer(90, pdf_inside(view));
    if let Some((rank, found)) = diff(view, &lines) {
        offer(rank, Some(found));
    }
    offer(
        81,
        lines
            .iter()
            .any(|(_, line)| cplusplus_line(line))
            .then(|| hit("C++ source", "text/x-c++", TYPED)),
    );
    offer(
        80,
        html(view).then(|| hit("HTML document", "text/html", TYPED)),
    );
    for (rank, needle, words) in LATEX {
        offer(
            *rank,
            memmem::find(view, needle)
                .is_some()
                .then(|| hit(*words, "text/x-tex", TYPED)),
        );
    }
    offer(75, python_class_or_guard(&lines));
    offer(
        74,
        lines
            .iter()
            .any(|(_, line)| line.starts_with(b"#include"))
            .then(c_source),
    );
    offer(72, python_def_or_try(&lines));
    offer(70, cplusplus_class(view, &lines));
    offer(
        69,
        lines
            .iter()
            .any(|&(at, line)| at < NEAR_START && makefile_line(line))
            .then(|| hit("makefile script", "text/x-makefile", TYPED)),
    );
    offer(
        68,
        lines
            .iter()
            .any(|(_, line)| python_import(line))
            .then(python),
    );
    offer(
        67,
        lines
            .iter()
            .any(|(_, line)| troff_line(line))
            .then(|| hit("troff or preprocessor input", "text/troff", TYPED)),
    );
    offer(66, c_weak(view, &lines).then(c_source));
    offer(
        60,
        lines
            .iter()
            .any(|(_, line)| char_pointer(line))
            .then(c_source),
    );
    offer(
        5,
        view.starts_with(b"<!DOCTYPE")
            .then(|| hit("exported SGML document", "text/plain", TYPED)),
    );
    best.map(|(_, found)| found)
}

/// Each line with the offset it starts at.
fn lines(view: &[u8]) -> impl Iterator<Item = (usize, &[u8])> {
    let mut at = 0;
    view.split(|&byte| byte == b'\n').map(move |line| {
        let start = at;
        at += line.len() + 1;
        (start, line)
    })
}

fn blank(byte: u8) -> bool {
    byte == b' ' || byte == b'\t'
}

fn word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn skip_blanks(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|&byte| !blank(byte))
        .unwrap_or(bytes.len());
    &bytes[start..]
}

/// `bytes` past a run of at least one blank, or None.
fn after_blanks(bytes: &[u8]) -> Option<&[u8]> {
    let rest = skip_blanks(bytes);
    (rest.len() < bytes.len()).then_some(rest)
}

/// `bytes` past a word of at least one word character, or None.
fn after_word(bytes: &[u8]) -> Option<&[u8]> {
    let end = bytes
        .iter()
        .position(|&byte| !word_byte(byte))
        .unwrap_or(bytes.len());
    (end > 0).then(|| &bytes[end..])
}

fn first_line(view: &[u8]) -> &[u8] {
    view.split(|&byte| byte == b'\n').next().unwrap_or_default()
}

fn mail(view: &[u8]) -> Option<Hit> {
    const HEADERS: &[(&[u8], &str, &str)] = &[
        (b"From:", "news or mail", "message/rfc822"),
        (b"To: ", "news or mail", "message/rfc822"),
        (b"Subject: ", "news or mail", "message/rfc822"),
        (b"Date: ", "news or mail", "message/rfc822"),
        (b"Cc: ", "news or mail", "message/rfc822"),
        (b"Received:", "RFC 822 mail", "message/rfc822"),
        (b"Return-Path:", "SMTP mail", "message/rfc822"),
        (b"Delivered-To:", "SMTP mail", "message/rfc822"),
        (b"Relay-Version:", "old news", "message/rfc822"),
        (b"Article ", "saved news", "message/news"),
        (b"Path:", "news", "message/news"),
        (b"Xref:", "news", "message/news"),
        (b"MIME-Version:", "MIME entity", "text/plain"),
    ];
    let first = first_line(view);
    if first.starts_with(b"From ") {
        let words = [
            b"Mailbox text, 1st line \"".as_slice(),
            &escaped(first),
            b"\"",
        ]
        .concat();
        return Some(hit(words, "application/mbox", Form::Alone));
    }
    if let Some(value) = first.strip_prefix(b"Content-Type: ") {
        return Some(hit(escaped(value), "text/plain", TYPED));
    }
    HEADERS
        .iter()
        .find(|(head, _, _)| first.starts_with(head))
        .map(|(_, words, mime)| hit(*words, mime, TYPED))
}

/// How a `#!` line may name an interpreter `file` knows.
struct Interpreter {
    name: &'static [u8],
    /// The name ends the program's path, and a blank or line end follows;
    /// otherwise anything may follow the name, as `python3.12` does.
    exact: bool,
    /// The directories a path may name it in.
    dirs: &'static [&'static [u8]],
    /// Any directory ending in `/bin/`.
    any_bin: bool,
    /// `#!/usr/bin/env NAME` with one space after `env`.
    env: bool,
    /// The same with more than one space.
    env_spaced: bool,
    /// `#!/bin/env NAME`.
    bin_env: bool,
    /// A blank may stand between `#!` and the path.
    loose: bool,
    words: &'static str,
    mime: &'static str,
    form: Form,
}

const BIN: &[&[u8]] = &[b"/bin/"];
const BIN_USR: &[&[u8]] = &[b"/bin/", b"/usr/bin/"];
const BIN_USR_LOCAL: &[&[u8]] = &[b"/bin/", b"/usr/bin/", b"/usr/local/bin/"];
const USR: &[&[u8]] = &[b"/usr/bin/"];
const USR_LOCAL: &[&[u8]] = &[b"/usr/bin/", b"/usr/local/bin/"];
const SHELL: &str = "text/x-shellscript";

const fn interpreter(
    name: &'static [u8],
    exact: bool,
    dirs: &'static [&'static [u8]],
    words: &'static str,
    mime: &'static str,
) -> Interpreter {
    Interpreter {
        name,
        exact,
        dirs,
        any_bin: false,
        env: false,
        env_spaced: false,
        bin_env: false,
        loose: true,
        words,
        mime,
        form: SCRIPT,
    }
}

const INTERPRETERS: &[Interpreter] = &[
    interpreter(b"sh", true, BIN, "POSIX shell script", SHELL),
    Interpreter {
        env: true,
        env_spaced: true,
        bin_env: true,
        ..interpreter(
            b"bash",
            true,
            BIN_USR_LOCAL,
            "Bourne-Again shell script",
            SHELL,
        )
    },
    interpreter(b"dash", true, BIN_USR, "Dash shell script", SHELL),
    interpreter(b"ksh", true, BIN, "Korn shell script", SHELL),
    Interpreter {
        env: true,
        env_spaced: true,
        ..interpreter(
            b"zsh",
            true,
            BIN_USR_LOCAL,
            "Paul Falstad's zsh script",
            SHELL,
        )
    },
    interpreter(b"csh", true, BIN, "C shell script", SHELL),
    interpreter(b"tcsh", true, BIN_USR_LOCAL, "Tenex C shell script", SHELL),
    Interpreter {
        env: true,
        env_spaced: true,
        ..interpreter(b"fish", true, USR_LOCAL, "fish shell script", SHELL)
    },
    Interpreter {
        env: true,
        env_spaced: true,
        ..interpreter(
            b"python",
            false,
            USR_LOCAL,
            "Python script",
            "text/x-script.python",
        )
    },
    Interpreter {
        any_bin: true,
        env: true,
        form: Form::Alone,
        ..interpreter(
            b"perl",
            true,
            &[],
            "Perl script text executable",
            "text/x-perl",
        )
    },
    Interpreter {
        env: true,
        ..interpreter(b"ruby", false, USR_LOCAL, "Ruby script", "text/x-ruby")
    },
    Interpreter {
        env: true,
        loose: false,
        form: Form::Typed {
            joiner: ", ",
            executable: false,
            notes: true,
        },
        ..interpreter(
            b"node",
            false,
            BIN_USR,
            "Node.js script executable",
            "application/javascript",
        )
    },
    interpreter(b"php", false, USR_LOCAL, "PHP script", "text/x-php"),
    Interpreter {
        env: true,
        ..interpreter(b"lua", false, USR_LOCAL, "Lua script", "text/x-lua")
    },
    interpreter(b"tclsh", true, USR, "Tcl/Tk script", "text/x-tcl"),
    Interpreter {
        env: true,
        ..interpreter(b"tclsh", false, USR_LOCAL, "Tcl script", "text/x-tcl")
    },
    Interpreter {
        env: true,
        ..interpreter(b"wish", false, USR_LOCAL, "Tcl/Tk script", "text/x-tcl")
    },
    interpreter(b"awk", true, BIN_USR, "awk script", "text/x-awk"),
    interpreter(
        b"gawk",
        true,
        BIN_USR_LOCAL,
        "GNU awk script",
        "text/x-gawk",
    ),
    interpreter(
        b"nawk",
        true,
        BIN_USR_LOCAL,
        "new awk script",
        "text/x-nawk",
    ),
];

/// A program token on a `#!` line: the bytes up to a blank, carriage
/// return or line end, and whether a blank or line end follows it.
fn token(bytes: &[u8]) -> (&[u8], bool) {
    let end = bytes
        .iter()
        .position(|&byte| blank(byte) || byte == b'\r' || byte == b'\n')
        .unwrap_or(bytes.len());
    (&bytes[..end], end < bytes.len())
}

fn names(interpreter: &Interpreter, program: &[u8], followed: bool) -> bool {
    if interpreter.exact {
        program == interpreter.name && followed
    } else {
        program.starts_with(interpreter.name)
    }
}

impl Interpreter {
    fn matches(&self, loose: bool, line: &[u8]) -> bool {
        if loose && !self.loose {
            return false;
        }
        let (path, followed) = token(line);
        let rest = &line[path.len()..];
        if path == b"/usr/bin/env" || path == b"/bin/env" {
            let program = skip_blanks(rest);
            let spaces = rest.len() - program.len();
            let allowed = match (path == b"/bin/env", spaces) {
                (_, 0) => false,
                (true, _) => self.bin_env,
                (false, 1) => self.env,
                (false, _) => self.env_spaced,
            };
            let (program, followed) = token(program);
            return allowed && names(self, program, followed);
        }
        if self.any_bin {
            return path.ends_with(b"/bin/perl") && followed;
        }
        self.dirs.iter().any(|dir| {
            path.strip_prefix(*dir)
                .is_some_and(|program| names(self, program, followed))
        })
    }
}

/// A `#!` line: a known interpreter ranks with the strongest checks; an
/// unknown one is described from the line and ranks low.
fn shebang(view: &[u8]) -> Option<(u8, Hit)> {
    let (loose, line) = shebang_line(view)?;
    if let Some(known) = INTERPRETERS
        .iter()
        .find(|interpreter| interpreter.matches(loose, line))
    {
        return Some((100, hit(known.words, known.mime, known.form)));
    }
    let words = [unknown_interpreter(line), b" script".to_vec()].concat();
    Some((UNKNOWN_SHEBANG, hit(words, "text/plain", SCRIPT)))
}

/// What follows `#!` past its blanks, and whether there were any.
fn shebang_line(bytes: &[u8]) -> Option<(bool, &[u8])> {
    let after = bytes.strip_prefix(b"#!")?;
    let line = skip_blanks(after);
    Some((line.len() < after.len(), line))
}

/// `a PROGRAM`, an interpreter `file` does not know, named from the rest
/// of its line: past `/usr/bin/env` and one byte after it, trailing
/// spaces dropped.
fn unknown_interpreter(line: &[u8]) -> Vec<u8> {
    let mut named = line;
    if let Some(rest) = named.strip_prefix(b"/usr/bin/env") {
        named = skip_blanks(rest.get(1..).unwrap_or_default());
    }
    let named = first_line(named);
    let end = named
        .iter()
        .rposition(|&byte| byte != b' ')
        .map_or(0, |last| last + 1);
    [b"a ".as_slice(), &escaped(&named[..end])].concat()
}

/// The interpreters `file` still names on a `#!` line that opens a file
/// of binary data; any other is described from the line.
const BINARY_INTERPRETERS: &[Interpreter] = &[
    interpreter(b"sh", true, BIN, "POSIX shell script", SHELL),
    interpreter(
        b"bash",
        true,
        BIN_USR_LOCAL,
        "Bourne-Again shell script",
        SHELL,
    ),
    interpreter(b"ksh", true, BIN, "Korn shell script", SHELL),
    Interpreter {
        any_bin: true,
        env: true,
        form: Form::Alone,
        ..interpreter(
            b"perl",
            true,
            &[],
            "Perl script text executable",
            "text/x-perl",
        )
    },
];

/// A `#!` line that opens a file of binary data.
pub(super) fn binary_shebang(head: &[u8]) -> Option<Hit> {
    let (loose, line) = shebang_line(head)?;
    let Some(known) = BINARY_INTERPRETERS
        .iter()
        .find(|interpreter| interpreter.matches(loose, line))
    else {
        let words = [
            unknown_interpreter(line),
            b" script executable (binary data)".to_vec(),
        ]
        .concat();
        return Some(hit(words, "application/octet-stream", Form::Alone));
    };
    let words = match known.form {
        Form::Alone => known.words.as_bytes().to_vec(),
        Form::Typed { .. } => format!("{} executable (binary data)", known.words).into_bytes(),
    };
    Some(hit(words, known.mime, Form::Alone))
}

/// The rank of a `#!` line whose interpreter `file` does not know.
const UNKNOWN_SHEBANG: u8 = 10;

fn xml(view: &[u8]) -> Option<Hit> {
    let open = view.get(..5)?;
    if !open.eq_ignore_ascii_case(b"<?xml") {
        return None;
    }
    if memmem::find(view, b"<svg").is_some() {
        return Some(hit(
            "SVG Scalable Vector Graphics image",
            "image/svg+xml",
            TYPED,
        ));
    }
    if memmem::find(view, b"<!DOCTYPE html").is_some()
        || memmem::find(view, b"<html xmlns=\"http://www.w3.org/1999/xhtml\"").is_some()
    {
        return Some(hit(
            "XHTML document text (version 1.0)",
            "application/xhtml+xml",
            TYPED,
        ));
    }
    let version = view.strip_prefix(b"<?xml version=").and_then(|rest| {
        let quote = *rest.first()?;
        let body = rest.get(1..)?;
        let end = body.iter().position(|&byte| byte == quote)?;
        (quote == b'"' || quote == b'\'').then(|| &body[..end])
    });
    let words = match version {
        Some(version) => [b"XML ".as_slice(), &escaped(version), b" document"].concat(),
        None => b"XML document".to_vec(),
    };
    Some(hit(words, "text/xml", TYPED))
}

fn php(view: &[u8]) -> Option<Hit> {
    view.get(..5)?
        .eq_ignore_ascii_case(b"<?php")
        .then(|| hit("PHP script", "text/x-php", TYPED))
}

fn pem(view: &[u8]) -> Option<Hit> {
    const BLOCKS: &[(&[u8], &str, &str)] = &[
        (b"CERTIFICATE", "PEM certificate", "application/x-pem-file"),
        (
            b"PRIVATE KEY",
            "OpenSSH private key (no password)",
            "text/x-ssh-private-key",
        ),
        (
            b"RSA PRIVATE KEY",
            "PEM RSA private key",
            "text/x-ssl-private-key",
        ),
        (
            b"EC PRIVATE KEY",
            "PEM EC private key",
            "application/x-pem-file",
        ),
        (
            b"ENCRYPTED PRIVATE KEY",
            "OpenSSH private key (with password)",
            "text/plain",
        ),
        (b"PUBLIC KEY", "OpenSSH public key", "text/x-ssh-public-key"),
        (
            b"RSA PUBLIC KEY",
            "PEM RSA public key",
            "text/x-ssl-public-key",
        ),
        (
            b"OPENSSH PRIVATE KEY",
            "OpenSSH private key",
            "application/x-pem-file",
        ),
        (
            b"CERTIFICATE REQUEST",
            "PEM certificate request",
            "application/x-pem-file",
        ),
        (
            b"PGP PUBLIC KEY BLOCK",
            "PGP public key block",
            "application/pgp-keys",
        ),
        (b"PGP MESSAGE", "PGP message", "application/pgp-encrypted"),
        (
            b"PGP SIGNATURE",
            "PGP signature",
            "application/pgp-signature",
        ),
        (
            b"DSA PRIVATE KEY",
            "PEM DSA private key",
            "application/x-pem-file",
        ),
    ];
    let label = view.strip_prefix(b"-----BEGIN ")?;
    let closes = |name: &[u8]| {
        label
            .strip_prefix(name)
            .is_some_and(|rest| rest.starts_with(b"-----"))
    };
    if closes(b"NEW CERTIFICATE REQUEST") {
        return Some(hit(
            "RFC1421 Security Certificate Signing Request",
            "text/plain",
            TYPED,
        ));
    }
    BLOCKS
        .iter()
        .find(|(name, _, _)| closes(name))
        .map(|(_, words, mime)| hit(*words, mime, Form::Alone))
}

fn ssh_key(view: &[u8]) -> Option<Hit> {
    const KEYS: &[(&[u8], &str)] = &[
        (b"ssh-rsa ", "OpenSSH RSA public key"),
        (b"ssh-ed25519 ", "OpenSSH ED25519 public key"),
        (b"ssh-dss ", "OpenSSH DSA public key"),
        (b"ecdsa-sha2-nistp256 ", "OpenSSH ECDSA public key"),
        (b"ecdsa-sha2-nistp384 ", "OpenSSH ECDSA public key"),
        (b"ecdsa-sha2-nistp521 ", "OpenSSH ECDSA public key"),
        (
            b"sk-ssh-ed25519@openssh.com ",
            "OpenSSH U2F ED25519 public key",
        ),
        (
            b"sk-ecdsa-sha2-nistp256@openssh.com ",
            "OpenSSH U2F ECDSA public key",
        ),
    ];
    KEYS.iter()
        .find(|(prefix, _)| view.starts_with(prefix))
        .map(|(_, words)| hit(*words, "text/x-ssh-public-key", Form::Alone))
}

fn postscript(view: &[u8]) -> Option<Hit> {
    let rest = view.strip_prefix(b"%!PS")?;
    let mut words = b"PostScript document text".to_vec();
    if let Some(level) = rest.strip_prefix(b"-Adobe-") {
        let end = level
            .iter()
            .position(|byte| byte.is_ascii_whitespace())
            .unwrap_or(level.len());
        words.extend_from_slice(b" conforming DSC level ");
        words.extend_from_slice(&escaped(&level[..end]));
        if memmem::find(first_line(&level[end..]), b" EPSF-").is_some() {
            words.extend_from_slice(b", type EPS");
        }
    }
    Some(hit(words, "application/postscript", Form::Alone))
}

fn rtf(view: &[u8]) -> Option<Hit> {
    const CHARSETS: &[(&[u8], &str)] = &[
        (b"\\ansi", ", ANSI"),
        (b"\\mac", ", Apple Macintosh"),
        (b"\\pca", ", IBM PS/2, code page 850"),
        (b"\\pc", ", IBM PC, code page 437"),
    ];
    let rest = view.strip_prefix(b"{\\rtf")?;
    let version = rest.get(..1).unwrap_or_default();
    let mut words = [
        b"Rich Text Format data, version ".as_slice(),
        &escaped(version),
    ]
    .concat();
    let after = rest.get(1..).unwrap_or_default();
    if let Some((_, charset)) = CHARSETS.iter().find(|(name, _)| after.starts_with(name)) {
        words.extend_from_slice(charset.as_bytes());
    }
    Some(hit(words, "text/rtf", Form::Alone))
}

fn svg(view: &[u8]) -> Option<Hit> {
    if view.starts_with(b"<svg") {
        return Some(hit(
            "SVG Scalable Vector Graphics image",
            "image/svg+xml",
            TYPED,
        ));
    }
    view.starts_with(b"<!DOCTYPE svg")
        .then(|| hit("SVG XML document", "image/svg+xml", Form::Alone))
}

/// A vCard or a calendar file, and what is amiss in its first lines.
fn card(view: &[u8]) -> Option<Hit> {
    let crlf_at = |at: usize| view.get(at..at + 2) == Some(b"\r\n");
    if view.starts_with(b"BEGIN:VCARD") {
        let mut words = b"vCard visiting card".to_vec();
        if let Some(at) = memmem::find(view, b"VERSION:") {
            let version = first_line(&view[at + 8..]);
            let version = version.strip_suffix(b"\r").unwrap_or(version);
            words.extend_from_slice(b", version ");
            words.extend_from_slice(&escaped(version));
            if view.get(13..21) != Some(b"VERSION:") {
                words.extend_from_slice(b", 2nd line does not start with VERSION:");
            }
            if !crlf_at(11) {
                words.extend_from_slice(b", lines not separated by CRLF");
            }
        }
        return Some(hit(words, "text/vcard", Form::Alone));
    }
    if !view.starts_with(b"BEGIN:VCALENDAR") {
        return None;
    }
    let mut words = if memmem::find(view, b"VERSION:2.0").is_some() {
        b"iCalendar calendar file".to_vec()
    } else {
        b"vCalendar calendar file".to_vec()
    };
    if memmem::find(view, b"VERSION:").is_none() {
        words.extend_from_slice(b", without VERSION");
    }
    if !crlf_at(15) {
        words.extend_from_slice(b", without CRLF");
    }
    Some(hit(words, "text/calendar", Form::Alone))
}

fn pdf_inside(view: &[u8]) -> Option<Hit> {
    let reach = &view[..view.len().min(PDF_INSIDE + 5)];
    let start = memmem::find_iter(reach, b"%PDF-").find(|&at| at > 0)?;
    let version = view.get(start + 5..).unwrap_or_default();
    let words = [
        b"PDF document, version ".as_slice(),
        &escaped(&version[..version.len().min(3)]),
    ]
    .concat();
    Some(hit(words, "application/pdf", TYPED))
}

fn diff(view: &[u8], lines: &[(usize, &[u8])]) -> Option<(u8, Hit)> {
    let line = |index: usize| lines.get(index).map_or(&b""[..], |(_, line)| *line);
    let said = |rank: u8, words: Vec<u8>| Some((rank, hit(words, "text/x-diff", TYPED)));
    if line(0).starts_with(b"--- ") && line(1).starts_with(b"+++ ") && line(2).starts_with(b"@@") {
        return said(85, b"unified diff output".to_vec());
    }
    if view.starts_with(b"diff ") {
        if memmem::find(view, b"\n@@").is_none() {
            return said(62, b"diff output".to_vec());
        }
        let mut words = b"unified diff output text".to_vec();
        for (index, ordinal) in ["1st", "2nd", "3rd"].into_iter().enumerate() {
            words.extend_from_slice(format!(", {ordinal} line \"").as_bytes());
            words.extend_from_slice(&escaped(line(index)));
            words.push(b'"');
        }
        return said(85, words);
    }
    if view.starts_with(b"Index:") {
        return said(62, b"RCS/CVS diff output".to_vec());
    }
    if view.starts_with(b"*** ") && memmem::find(view, b"\n--- ").is_some() {
        return said(62, b"context diff output".to_vec());
    }
    if view.starts_with(b"Only in ") || view.starts_with(b"Common subdirectories: ") {
        return said(62, b"diff output".to_vec());
    }
    None
}

/// A tag that makes a file an HTML document when it opens before
/// NEAR_START, in any case.
fn html(view: &[u8]) -> bool {
    const TAGS: &[&[u8]] = &[
        b"<head",
        b"<title",
        b"<script",
        b"<style",
        b"<a href",
        b"<table",
        b"<!doctype html",
    ];
    let opens = |at: usize, tag: &[u8]| {
        view.get(at..at + tag.len())
            .is_some_and(|seen| seen.eq_ignore_ascii_case(tag))
    };
    memchr_iter(b'<', view)
        .take_while(|&at| at < NEAR_START)
        .any(|at| {
            (opens(at, b"<html") && !view.get(at + 5).copied().is_some_and(word_byte))
                || TAGS.iter().any(|tag| opens(at, tag))
        })
}

const LATEX: &[(u8, &[u8], &str)] = &[
    (78, b"\\documentclass", "LaTeX 2e document"),
    (77, b"\\documentstyle", "LaTeX document"),
    (77, b"\\section{", "LaTeX document"),
    (77, b"\\chapter{", "LaTeX document"),
    (71, b"\\begin{", "LaTeX document"),
    (71, b"\\input{", "TeX document"),
    (71, b"\\relax", "LaTeX auxiliary file"),
];

fn python() -> Hit {
    hit("Python script", "text/x-script.python", SCRIPT)
}

fn c_source() -> Hit {
    hit("C source", "text/x-c", TYPED)
}

/// `class NAME:` or `class NAME(BASES):` at the start of a line.
fn python_class(line: &[u8]) -> bool {
    let Some(rest) = line.strip_prefix(b"class").and_then(after_blanks) else {
        return false;
    };
    let Some(rest) = after_word(rest) else {
        return false;
    };
    let rest = match rest.strip_prefix(b"(") {
        Some(bases) => match bases.iter().position(|&byte| byte == b')') {
            Some(close) => &bases[close + 1..],
            None => return false,
        },
        None => rest,
    };
    rest.starts_with(b":")
}

/// A `class` line, or `if __name__ == "__main__":`, whose single quoted
/// form `file` names without the Python MIME type.
fn python_class_or_guard(lines: &[(usize, &[u8])]) -> Option<Hit> {
    if lines.iter().any(|(_, line)| python_class(line)) {
        return Some(python());
    }
    let quote = lines.iter().find_map(|(_, line)| main_guard(line))?;
    Some(if quote == b'"' {
        python()
    } else {
        hit("Python script", "text/plain", SCRIPT)
    })
}

/// `def NAME(...):` ending its line, or `try:` with an `except` line
/// after it.
fn python_def_or_try(lines: &[(usize, &[u8])]) -> Option<Hit> {
    if lines.iter().any(|(_, line)| python_def(line)) {
        return Some(python());
    }
    let tried = lines.iter().position(|(_, line)| *line == b"try:")?;
    lines[tried + 1..]
        .iter()
        .any(|(_, line)| {
            let line = skip_blanks(line);
            line.starts_with(b"except") && line.ends_with(b":")
        })
        .then(python)
}

fn python_def(line: &[u8]) -> bool {
    let Some(rest) = skip_blanks(line)
        .strip_prefix(b"def")
        .and_then(after_blanks)
    else {
        return false;
    };
    let Some(rest) = after_word(rest) else {
        return false;
    };
    skip_blanks(rest).starts_with(b"(") && line.ends_with(b"):")
}

/// The quote of an `if __name__ == "__main__":` line.
fn main_guard(line: &[u8]) -> Option<u8> {
    let rest = line.strip_prefix(b"if").and_then(after_blanks)?;
    let rest = skip_blanks(rest.strip_prefix(b"__name__")?);
    let rest = skip_blanks(rest.strip_prefix(b"==")?);
    let quote = *rest.first()?;
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    let rest = rest[1..].strip_prefix(b"__main__")?;
    let rest = skip_blanks(rest.strip_prefix(&[quote])?);
    rest.starts_with(b":").then_some(quote)
}

/// `from MODULE import ...` at the start of a line.
fn python_import(line: &[u8]) -> bool {
    let Some(rest) = line.strip_prefix(b"from").and_then(after_blanks) else {
        return false;
    };
    let module = rest
        .iter()
        .position(|&byte| blank(byte))
        .unwrap_or(rest.len());
    if module == 0 {
        return false;
    }
    after_blanks(&rest[module..])
        .and_then(|rest| rest.strip_prefix(b"import"))
        .is_some_and(|rest| rest.first().is_none_or(|&byte| blank(byte)))
}

/// An access label, a template, a `using` declaration or a named
/// namespace opening its body.
fn cplusplus_line(line: &[u8]) -> bool {
    const LABELS: &[&[u8]] = &[b"public:", b"private:", b"protected:"];
    let label = skip_blanks(line);
    if LABELS.iter().any(|word| label.starts_with(word)) {
        return true;
    }
    if line
        .strip_prefix(b"template")
        .is_some_and(|rest| skip_blanks(rest).starts_with(b"<"))
    {
        return true;
    }
    if let Some(rest) = line.strip_prefix(b"using").and_then(after_blanks) {
        if after_blanks(rest.strip_prefix(b"namespace").unwrap_or_default()).is_some()
            || after_word(rest).is_some_and(|rest| rest.starts_with(b"::"))
        {
            return true;
        }
    }
    line.strip_prefix(b"namespace")
        .and_then(after_blanks)
        .and_then(after_word)
        .is_some_and(|rest| skip_blanks(rest).starts_with(b"{"))
}

/// `class NAME {` at the start of a line with a `}` after it.
fn cplusplus_class(view: &[u8], lines: &[(usize, &[u8])]) -> Option<Hit> {
    lines
        .iter()
        .any(|&(at, line)| {
            let Some(rest) = line
                .strip_prefix(b"class")
                .and_then(after_blanks)
                .and_then(after_word)
            else {
                return false;
            };
            let rest = skip_blanks(rest);
            if !rest.starts_with(b"{") {
                return false;
            }
            let brace = at + (line.len() - rest.len());
            memchr::memchr(b'}', &view[brace..]).is_some()
        })
        .then(|| hit("C++ source", "text/x-c++", TYPED))
}

fn makefile_line(line: &[u8]) -> bool {
    line.starts_with(b"all:") || line.starts_with(b"CFLAGS") || line.starts_with(b"LDFLAGS")
}

fn troff_line(line: &[u8]) -> bool {
    const REQUESTS: &[&[u8]] = &[
        b"TH", b"SH", b"PP", b"LP", b"TL", b"ft", b"nf", b"so", b"\\\"", b"ig", b"EQ", b"TS",
        b"PS", b"ds", b"nr", b"de",
    ];
    line.strip_prefix(b".")
        .is_some_and(|rest| REQUESTS.iter().any(|request| rest.starts_with(request)))
}

/// `#pragma`, `#ifdef` or `#ifndef` with an `#endif` or `#define` line
/// after it, `main(...)` before a `{`, a `struct` line, or an `extern`
/// line.
fn c_weak(view: &[u8], lines: &[(usize, &[u8])]) -> bool {
    if lines.iter().any(|(_, line)| {
        line.starts_with(b"#pragma")
            || line
                .strip_prefix(b"extern")
                .is_some_and(|rest| rest.first().copied().is_some_and(blank))
            || struct_line(line)
    }) {
        return true;
    }
    if let Some(opened) = lines
        .iter()
        .position(|(_, line)| line.starts_with(b"#ifdef") || line.starts_with(b"#ifndef"))
    {
        if lines[opened + 1..]
            .iter()
            .any(|(_, line)| line.starts_with(b"#endif") || line.starts_with(b"#define"))
        {
            return true;
        }
    }
    memmem::find_iter(view, b"main(").any(|at| {
        let rest = &view[at + 5..];
        rest.iter()
            .position(|&byte| byte == b')')
            .is_some_and(|close| {
                rest[close + 1..]
                    .iter()
                    .find(|byte| !byte.is_ascii_whitespace())
                    == Some(&b'{')
            })
    })
}

fn struct_line(line: &[u8]) -> bool {
    let Some(rest) = line.strip_prefix(b"struct").and_then(after_blanks) else {
        return false;
    };
    let rest = after_word(rest).unwrap_or(rest);
    matches!(skip_blanks(rest).first(), Some(b'{' | b';'))
}

/// `char *NAME ...;`, the pointer star after `char` and blanks.
fn char_pointer(line: &[u8]) -> bool {
    let Some(rest) = skip_blanks(line).strip_prefix(b"char") else {
        return false;
    };
    let Some(rest) = skip_blanks(rest).strip_prefix(b"*") else {
        return false;
    };
    after_word(skip_blanks(rest)).is_some_and(|rest| rest.contains(&b';'))
}

/// The deepest nesting a JSON text may have and still be JSON to `file`.
const JSON_DEPTH: usize = 251;

/// JSON as `file` reads it: one or more objects or arrays with blanks
/// between, a trailing comma allowed; one is JSON, more are newline
/// delimited JSON.
pub(super) fn json(raw: &[u8]) -> Option<Hit> {
    let mut reader = JsonReader { bytes: raw, at: 0 };
    let mut values = 0usize;
    reader.blanks();
    while reader.at < raw.len() {
        if !matches!(reader.peek(), Some(b'{' | b'[')) {
            return None;
        }
        reader.value(1)?;
        values += 1;
        reader.blanks();
    }
    match values {
        0 => None,
        1 => Some(hit("JSON text data", "application/json", Form::Alone)),
        _ => Some(hit(
            "New Line Delimited JSON text data",
            "application/x-ndjson",
            Form::Alone,
        )),
    }
}

struct JsonReader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl JsonReader<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    fn next(&mut self) -> Option<u8> {
        let byte = self.peek()?;
        self.at += 1;
        Some(byte)
    }

    fn blanks(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, byte: u8) -> Option<()> {
        (self.next()? == byte).then_some(())
    }

    fn value(&mut self, depth: usize) -> Option<()> {
        if depth > JSON_DEPTH {
            return None;
        }
        match self.peek()? {
            b'{' => self.members(depth),
            b'[' => self.items(depth),
            b'"' => self.string(),
            b't' => self.literal(b"true"),
            b'f' => self.literal(b"false"),
            b'n' => self.literal(b"null"),
            b'-' | b'.' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn members(&mut self, depth: usize) -> Option<()> {
        self.at += 1;
        self.blanks();
        if self.peek()? == b'}' {
            self.at += 1;
            return Some(());
        }
        loop {
            self.string()?;
            self.blanks();
            self.eat(b':')?;
            self.blanks();
            self.value(depth + 1)?;
            self.blanks();
            match self.next()? {
                b'}' => return Some(()),
                b',' => {
                    self.blanks();
                    if self.peek()? == b'}' {
                        self.at += 1;
                        return Some(());
                    }
                }
                _ => return None,
            }
        }
    }

    fn items(&mut self, depth: usize) -> Option<()> {
        self.at += 1;
        self.blanks();
        if self.peek()? == b']' {
            self.at += 1;
            return Some(());
        }
        loop {
            self.value(depth + 1)?;
            self.blanks();
            match self.next()? {
                b']' => return Some(()),
                b',' => {
                    self.blanks();
                    if self.peek()? == b']' {
                        self.at += 1;
                        return Some(());
                    }
                }
                _ => return None,
            }
        }
    }

    fn string(&mut self) -> Option<()> {
        self.eat(b'"')?;
        loop {
            match self.next()? {
                b'"' => return Some(()),
                b'\\' => match self.next()? {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                    b'u' => {
                        for _ in 0..4 {
                            if !self.next()?.is_ascii_hexdigit() {
                                return None;
                            }
                        }
                    }
                    _ => return None,
                },
                _ => {}
            }
        }
    }

    fn literal(&mut self, word: &[u8]) -> Option<()> {
        let end = self.at + word.len();
        (self.bytes.get(self.at..end)? == word).then(|| self.at = end)
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Option<()> {
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        let mut digits = self.digits();
        if self.peek() == Some(b'.') {
            self.at += 1;
            digits += self.digits();
        }
        if digits == 0 {
            return None;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if self.digits() == 0 {
                return None;
            }
        }
        Some(())
    }
}

/// How many lines the CSV check reads.
const CSV_LINES: usize = 10;

/// CSV as `file` reads it: the first CSV_LINES whole lines (at least two)
/// all split into the same number, at least three, of comma separated
/// fields, a field quoted whole or not at all, and no NUL among them.
fn csv(raw: &[u8]) -> Option<Hit> {
    let mut width = None;
    let mut lines = 0;
    let mut fields = 1;
    let mut at = 0;
    while at < raw.len() && lines < CSV_LINES {
        if raw[at] == b'"' {
            at += 1;
            loop {
                let close = at + memchr::memchr(b'"', raw.get(at..)?)?;
                at = close + 1;
                if raw.get(at) == Some(&b'"') {
                    at += 1;
                } else {
                    break;
                }
            }
            if raw.get(at) == Some(&b'\r') {
                at += 1;
            }
            match raw.get(at) {
                None | Some(b',' | b'\n') => {}
                Some(_) => return None,
            }
        } else {
            while let Some(&byte) = raw.get(at) {
                match byte {
                    b',' | b'\n' => break,
                    b'"' | 0 => return None,
                    _ => at += 1,
                }
            }
        }
        match raw.get(at) {
            Some(b',') => fields += 1,
            Some(b'\n') => {
                if *width.get_or_insert(fields) != fields {
                    return None;
                }
                lines += 1;
                fields = 1;
            }
            _ => {}
        }
        at += 1;
    }
    (lines >= 2 && width.is_some_and(|width| width >= 3)).then(|| {
        hit(
            "CSV",
            "text/csv",
            Form::Typed {
                joiner: " ",
                executable: false,
                notes: false,
            },
        )
    })
}
