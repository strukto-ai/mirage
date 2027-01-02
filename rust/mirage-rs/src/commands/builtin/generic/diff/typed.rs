//! diff's options as it reads them: each one is checked where it was typed,
//! so a line that breaks two rules is refused for the first of them.

use serde::{Deserialize, Serialize};

use crate::utils::regex::{Options as RegexOptions, Regex, Syntax};
use crate::{StreamError, commands::builtin::utils::number};

const HINT: &[u8] = b"diff: Try 'diff --help' for more information.";
/// The widest `-W` mirage lays out: the reference takes any width and pads
/// every side-by-side row to half of it, so a wider one only writes blanks.
/// A tab is spaced out no wider either, where the reference spaces it out to
/// any `--tabsize`; `-E` still compares at the size typed.
pub(super) const WIDEST: usize = 1 << 16;
/// The largest `--tabsize` kept as typed, JavaScript's largest exact
/// integer, so both hosts carry it: a tab stop past the end of every line
/// compares the same at any larger size.
const LARGEST_TAB: i128 = (1 << 53) - 1;

const WHEN: [&str; 3] = ["always", "never", "auto"];
const LINE_FORMAT: &str = "%l\n";

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    Normal,
    Unified,
    Ed,
    Context,
    Rcs,
    Sides,
    /// Both files as one, written by the line and group formats.
    Merged,
}

fn refusal(parts: &[&[u8]]) -> StreamError {
    StreamError::refusal(&parts.concat(), 2)
}

pub(super) fn typed_bytes(text: &str) -> Result<Vec<u8>, StreamError> {
    crate::latin1_bytes(text)
        .ok_or_else(|| StreamError::new("a diff value holds a character past U+00FF"))
}

/// Each pattern compiled as a basic expression, refused as the reference
/// refuses it: `diff: PATTERN: why`.
pub(super) fn patterns(typed: &[String], utf8: bool) -> Result<Vec<Regex>, StreamError> {
    typed
        .iter()
        .map(|text| {
            let raw = typed_bytes(text)?;
            let options = RegexOptions {
                syntax: Syntax::Basic,
                ignore_case: false,
                utf8,
                word: false,
                line: false,
                terminator: b'\n',
                extents: false,
                inside: false,
            };
            Regex::compile(std::slice::from_ref(&raw), &options)
                .map(|compiled| compiled.regex)
                .map_err(|why| refusal(&[b"diff: ", &raw, b": ", &why.words(&[])]))
        })
        .collect()
}

/// What the typed options settle: the output style, the context, the tab
/// stops, and the line and group formats of a merged output, each format
/// one character per byte.
pub(super) struct Settled {
    pub(super) mode: Mode,
    pub(super) context: usize,
    pub(super) tab_size: usize,
    pub(super) line_formats: [String; 3],
    pub(super) group_formats: [String; 4],
}

fn conflicting(option: &str, value: &str) -> Result<StreamError, StreamError> {
    Ok(refusal(&[
        b"diff: conflicting ",
        option.as_bytes(),
        b" option value '",
        &typed_bytes(value)?,
        b"'\n",
        HINT,
    ]))
}

/// One value an option may give only once: the first typed holds, the same
/// again is fine, and another is refused under the option's name.
fn fix<'a>(held: &mut Option<&'a str>, option: &str, value: &'a str) -> Result<(), StreamError> {
    match *held {
        Some(first) if first != value => Err(conflicting(option, value)?),
        _ => {
            *held = Some(value);
            Ok(())
        }
    }
}

fn fix_format(held: &mut Option<String>, option: &str, value: String) -> Result<(), StreamError> {
    match held {
        Some(first) if *first != value => Err(conflicting(option, &value)?),
        _ => {
            *held = Some(value);
            Ok(())
        }
    }
}

fn style(held: &mut Option<Mode>, mode: Mode) -> Result<(), StreamError> {
    if held.is_some_and(|first| first != mode) {
        return Err(refusal(&[
            b"diff: conflicting output style options\n",
            HINT,
        ]));
    }
    *held = Some(mode);
    Ok(())
}

/// One context length as diffutils 3.10 reads it typed: a bare long option
/// is 3, an empty value 0, and any other a whole decimal past blanks with
/// one sign, refused below 0, a value past `intmax_t` the largest.
fn length(text: Option<&str>) -> Result<usize, StreamError> {
    let Some(text) = text else {
        return Ok(3);
    };
    let raw = typed_bytes(text)?;
    let value = if raw.is_empty() {
        Some(0)
    } else {
        number::signed_decimal(&raw).filter(|&value| value >= 0)
    };
    let Some(value) = value else {
        return Err(refusal(&[
            b"diff: invalid context length '",
            &raw,
            b"'\n",
            HINT,
        ]));
    };
    Ok(usize::try_from(value.min(i128::from(i64::MAX))).unwrap_or(usize::MAX))
}

/// One `-W` or `--tabsize` value: a positive decimal, and the same number
/// as every one typed before it.
pub(super) fn positive(held: &mut Option<i128>, what: &str, text: &str) -> Result<(), StreamError> {
    let raw = typed_bytes(text)?;
    let Some(value) = number::signed_decimal(&raw).filter(|&value| value > 0) else {
        return Err(refusal(&[
            b"diff: invalid ",
            what.as_bytes(),
            b" '",
            &raw,
            b"'\n",
            HINT,
        ]));
    };
    if held.is_some_and(|first| first != value) {
        return Err(refusal(&[
            b"diff: conflicting ",
            what.as_bytes(),
            b" options",
        ]));
    }
    *held = Some(value);
    Ok(())
}

/// The columns a positive option value comes to, none past the widest
/// mirage lays out.
pub(super) fn columns(value: Option<i128>, unset: usize) -> usize {
    value.map_or(unset, |value| {
        usize::try_from(value.min(WIDEST as i128)).unwrap_or(WIDEST)
    })
}

/// Read the options in the order typed, `[name, value]` each, the name the
/// option's spec name and a bare option's value null; a pattern is read as
/// the comparison reads it, as UTF-8 under `utf8`.
pub(super) fn settle(
    typed: &[(String, Option<String>)],
    utf8: bool,
) -> Result<Settled, StreamError> {
    let mut mode = None;
    let mut c_function = false;
    let mut context: Option<usize> = None;
    let mut width = None;
    let mut tab = None;
    let mut labels = 0;
    let mut files: [Option<&str>; 3] = [None; 3];
    let mut lines: [Option<&str>; 3] = [None; 3];
    let mut groups: [Option<String>; 4] = [None, None, None, None];
    for (name, value) in typed {
        let bare = value.as_deref();
        let text = bare.unwrap_or("");
        match name.as_str() {
            "normal" => style(&mut mode, Mode::Normal)?,
            "ed" => style(&mut mode, Mode::Ed)?,
            "rcs" => style(&mut mode, Mode::Rcs)?,
            "side_by_side" => style(&mut mode, Mode::Sides)?,
            // -c and -u ask for the usual context at least.
            "c" | "u" => {
                context = context.max(Some(3));
                let asked = if name == "c" {
                    Mode::Context
                } else {
                    Mode::Unified
                };
                style(&mut mode, asked)?;
            }
            "C" | "context" | "U" | "unified" => {
                context = context.max(Some(length(bare)?));
                let asked = if matches!(name.as_str(), "C" | "context") {
                    Mode::Context
                } else {
                    Mode::Unified
                };
                style(&mut mode, asked)?;
            }
            "show_c_function" => c_function = true,
            "width" => positive(&mut width, "width", text)?,
            "tabsize" => positive(&mut tab, "tabsize", text)?,
            "horizon_lines" => {
                let raw = typed_bytes(text)?;
                if raw.is_empty() || !raw.iter().all(u8::is_ascii_digit) {
                    return Err(refusal(&[
                        b"diff: invalid horizon length '",
                        &raw,
                        b"'\n",
                        HINT,
                    ]));
                }
            }
            "color" => {
                if bare.is_some_and(|when| !WHEN.contains(&when)) {
                    return Err(refusal(&[
                        b"diff: invalid color '",
                        &typed_bytes(text)?,
                        b"'\n",
                        HINT,
                    ]));
                }
            }
            "label" => {
                labels += 1;
                if labels > 2 {
                    return Err(refusal(&[b"diff: too many file label options"]));
                }
            }
            "ignore_matching_lines" | "show_function_line" => {
                patterns(std::slice::from_ref(&text.to_owned()), utf8)?;
            }
            "starting_file" => fix(&mut files[0], "-S", text)?,
            "from_file" => fix(&mut files[1], "--from-file", text)?,
            "to_file" => fix(&mut files[2], "--to-file", text)?,
            "ifdef" => {
                style(&mut mode, Mode::Merged)?;
                let formats = [
                    format!("#ifndef {text}\n%<#endif /* ! {text} */\n"),
                    format!("#ifdef {text}\n%>#endif /* {text} */\n"),
                    "%=".to_owned(),
                    format!("#ifndef {text}\n%<#else /* {text} */\n%>#endif /* {text} */\n"),
                ];
                for (held, format) in groups.iter_mut().zip(formats) {
                    fix_format(held, "-D", format)?;
                }
            }
            "line_format" => {
                style(&mut mode, Mode::Merged)?;
                for held in &mut lines {
                    fix(held, "--line-format", text)?;
                }
            }
            "old_line_format" | "new_line_format" | "unchanged_line_format" => {
                style(&mut mode, Mode::Merged)?;
                let (slot, option) = match name.as_str() {
                    "old_line_format" => (0, "--old-line-format"),
                    "new_line_format" => (1, "--new-line-format"),
                    _ => (2, "--unchanged-line-format"),
                };
                fix(&mut lines[slot], option, text)?;
            }
            "old_group_format"
            | "new_group_format"
            | "unchanged_group_format"
            | "changed_group_format" => {
                style(&mut mode, Mode::Merged)?;
                let (slot, option) = match name.as_str() {
                    "old_group_format" => (0, "--old-group-format"),
                    "new_group_format" => (1, "--new-group-format"),
                    "unchanged_group_format" => (2, "--unchanged-group-format"),
                    _ => (3, "--changed-group-format"),
                };
                fix_format(&mut groups[slot], option, text.to_owned())?;
            }
            other => {
                return Err(StreamError::new(format!(
                    "diff reads no typed option {other}"
                )));
            }
        }
    }
    let [old, new, unchanged, changed] = groups;
    let old = old
        .or_else(|| changed.clone())
        .unwrap_or_else(|| "%<".to_owned());
    let new = new
        .or_else(|| changed.clone())
        .unwrap_or_else(|| "%>".to_owned());
    let changed = changed.unwrap_or_else(|| [old.as_str(), new.as_str()].concat());
    Ok(Settled {
        mode: mode.unwrap_or(if c_function {
            Mode::Context
        } else {
            Mode::Normal
        }),
        context: context.unwrap_or(3),
        tab_size: tab.map_or(8, |value| {
            usize::try_from(value.min(LARGEST_TAB)).unwrap_or(usize::MAX)
        }),
        line_formats: lines.map(|format| format.unwrap_or(LINE_FORMAT).to_owned()),
        group_formats: [
            old,
            new,
            unchanged.unwrap_or_else(|| "%=".to_owned()),
            changed,
        ],
    })
}
