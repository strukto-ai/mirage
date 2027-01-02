//! ls's typed values (coreutils 9.7), and the column layouts of `-C`,
//! `-x` and `-m`. Each `--sort`, `--time`, `--hyperlink`, `--color`,
//! `--classify`, `--indicator-style`, `--format`, `--quoting-style`,
//! `--block-size`, `-w` and `-T` is checked where it was typed, so the
//! first bad one names the refusal; `--time-style` is read once the
//! options are, its last value only, and not at all on a tape the host
//! cut at a word its getopt refused, where ls's option loop stops. The last of `-t -S -X -v -U -f
//! --sort` sets the sort, of `-c -u --time` the time, of `-F --classify -p
//! --file-type --indicator-style` the indicator, of `-l -g -o -n
//! --full-time -1 -C -x -m --format` the format (`-1` leaves a long one
//! long), of `-b -N -Q --quoting-style` the quoting, of `-q
//! --show-control-chars` whether controls print as `?`, and the later of
//! `-h`, `--si` and `--block-size` the size scale. The host sends a bare
//! `--classify`, `--hyperlink` or `--color` as `always`, the word they are
//! read as, and appends `QUOTING_STYLE` and `COLUMNS` as `quoting_env` and
//! `columns_env` when the session sets them: each is read only where no
//! option gives its value, and a bad one is a warning, not a refusal.

use serde::Deserialize;
use serde_json::{Value as Json, json};

use crate::commands::builtin::utils::number;
use crate::commands::builtin::utils::word::{self, Choice};
use crate::commands::spec::scan_grammar::{REFUSED, Typed, Values, unknown};
use crate::utils::quote::escaped;
use crate::utils::width::{TAB_WIDTH, char_width};
use crate::{Stream, StreamError, byte_text, parse_config, quoted};

const SORT: &[Choice] = &[
    &["none"],
    &["size"],
    &["time"],
    &["version"],
    &["extension"],
    &["name"],
    &["width"],
];
const TIME: &[Choice] = &[
    &["atime", "access", "use"],
    &["ctime", "status"],
    &["mtime", "modification"],
    &["birth", "creation"],
];
const WHEN: &[Choice] = &[
    &["always", "yes", "force"],
    &["never", "no", "none"],
    &["auto", "tty", "if-tty"],
];
const INDICATOR: &[Choice] = &[&["none"], &["slash"], &["file-type"], &["classify"]];
const TIME_STYLE: &[Choice] = &[&["full-iso"], &["long-iso"], &["iso"], &["locale"]];
const FORMAT: &[Choice] = &[
    &["verbose", "long"],
    &["commas"],
    &["horizontal", "across"],
    &["vertical"],
    &["single-column"],
];
const QUOTING: &[Choice] = &[
    &["literal"],
    &["shell"],
    &["shell-always"],
    &["shell-escape"],
    &["shell-escape-always"],
    &["c"],
    &["c-maybe"],
    &["escape"],
    &["locale"],
    &["clocale"],
];
/// The width a listing in columns fills when nothing names one.
const LINE_WIDTH: u64 = 80;
/// The fewest columns a column of `-C` or `-x` takes, its gap included.
const NARROWEST: i64 = 3;
/// Past this a width is wider than any listing, and stays exact in JSON.
const WIDEST: u64 = 1 << 53;

/// The `--time-style` choices as GNU lists them, patterns rather than
/// words.
const TIME_STYLES_LISTED: &str = "Valid arguments are:\n  - [posix-]full-iso\n  \
     - [posix-]long-iso\n  - [posix-]iso\n  - [posix-]locale\n  \
     - +FORMAT (e.g., +%H:%M) for a 'date'-style format\n\
     Try 'ls --help' for more information.";

pub(crate) fn scan(options: &[Typed]) -> Result<Values, StreamError> {
    let mut sort = Json::Null;
    let mut time = "mtime";
    let mut indicator = "none";
    let mut hyperlink = false;
    let mut block = Json::Null;
    let mut time_style: Option<&[u8]> = None;
    let mut format = "single-column";
    let mut quoting: Option<&str> = None;
    let mut hide_control = false;
    let mut width: Option<Option<u64>> = None;
    let mut tabsize = TAB_WIDTH;
    let mut warnings: Vec<String> = Vec::new();
    let mut cut = false;
    for (name, raw) in options {
        match name.as_str() {
            "sort" => sort = Json::from(word::choose("ls", "--sort", raw, SORT, 1)?),
            "t" => sort = json!("time"),
            "S" => sort = json!("size"),
            "X" => sort = json!("extension"),
            "v" => sort = json!("version"),
            "U" | "f" => sort = json!("none"),
            "args_l" | "g" | "o" | "numeric_uid_gid" => format = "verbose",
            "full_time" => {
                format = "verbose";
                time_style = Some(b"full-iso");
            }
            "args_1" if format != "verbose" => format = "single-column",
            "args_1" => {}
            "C" => format = "vertical",
            "x" => format = "horizontal",
            "m" => format = "commas",
            "format" => format = word::choose("ls", "--format", raw, FORMAT, 1)?,
            "quoting_style" => {
                quoting = Some(word::choose("ls", "--quoting-style", raw, QUOTING, 1)?);
            }
            "escape" => quoting = Some("escape"),
            "literal" => quoting = Some("literal"),
            "quote_name" => quoting = Some("c"),
            "quoting_env" => {
                if quoting.is_none() {
                    match word::matched(raw, QUOTING) {
                        Ok(style) => quoting = Some(style),
                        Err(_) => warnings.push(format!(
                            "ls: ignoring invalid value of environment variable \
                             QUOTING_STYLE: '{}'",
                            quoted(raw)
                        )),
                    }
                }
            }
            "hide_control_chars" => hide_control = true,
            "show_control_chars" => hide_control = false,
            // Takes back every format but a long one, and how a name prints.
            "zero" => {
                if format != "verbose" {
                    format = "single-column";
                }
                quoting = Some("literal");
                hide_control = false;
            }
            "width" => {
                let wide = line_width(raw).ok_or_else(|| {
                    StreamError::refusal(
                        format!("ls: invalid line width: '{}'", quoted(raw)).as_bytes(),
                        2,
                    )
                })?;
                width = Some(wide);
            }
            "columns_env" => {
                let laid_out = matches!(format, "vertical" | "horizontal" | "commas");
                if width.is_none() && laid_out && !raw.is_empty() {
                    match line_width(raw) {
                        Some(wide) => width = Some(wide),
                        None => warnings.push(format!(
                            "ls: ignoring invalid width in environment variable COLUMNS: '{}'",
                            quoted(raw)
                        )),
                    }
                }
            }
            "tabsize" => tabsize = tab_size(raw)?,
            "si" => {
                block = crate::commands::builtin::utils::block_size::parse(
                    b"si", "ls", "--si", 2, false,
                )?
            }
            "time" => time = word::choose("ls", "--time", raw, TIME, 1)?,
            "c" => time = "ctime",
            "u" => time = "atime",
            "hyperlink" => hyperlink = word::choose("ls", "--hyperlink", raw, WHEN, 1)? == "always",
            "color" => {
                word::choose("ls", "--color", raw, WHEN, 1)?;
            }
            // `never` and `auto` leave the indicator as it stands.
            "classify" => {
                if word::choose("ls", "--classify", raw, WHEN, 1)? == "always" {
                    indicator = "classify";
                }
            }
            "indicator_style" => {
                indicator = word::choose("ls", "--indicator-style", raw, INDICATOR, 1)?;
            }
            "p" => indicator = "slash",
            "file_type" => indicator = "file-type",
            "block_size" => {
                block = crate::commands::builtin::utils::block_size::parse(
                    raw,
                    "ls",
                    "--block-size",
                    2,
                    false,
                )?
            }
            "human_readable" => block = Json::Null,
            "time_style" => time_style = Some(raw),
            REFUSED => {
                cut = true;
                break;
            }
            _ => return Err(unknown("ls", name)),
        }
    }
    if cut {
        time_style = None;
    }
    let mut values = Values::new();
    values.insert("sort".to_owned(), sort);
    values.insert("time".to_owned(), json!(time));
    values.insert("indicator".to_owned(), json!(indicator));
    values.insert("hyperlink".to_owned(), json!(hyperlink));
    values.insert("block_size".to_owned(), block);
    values.insert(
        "time_style".to_owned(),
        json!(time_style.map_or(Ok("locale".to_owned()), style)?),
    );
    values.insert("format".to_owned(), json!(format));
    values.insert("quoting".to_owned(), json!(quoting.unwrap_or("literal")));
    values.insert("hide_control".to_owned(), json!(hide_control));
    values.insert("width".to_owned(), json!(width.unwrap_or(Some(LINE_WIDTH))));
    values.insert("tabsize".to_owned(), json!(tabsize));
    values.insert("warnings".to_owned(), json!(warnings));
    Ok(values)
}

/// `-w` or `COLUMNS` read as `strtoumax` reads a count: blanks, a `+`, a
/// base-0 number and nothing after it. Zero is no limit, and so is a width
/// past any listing, a number too large for its type included. None for a
/// word that holds no such number.
fn line_width(raw: &[u8]) -> Option<Option<u64>> {
    let parts = number::parts(raw, true);
    if !parts.whole() || parts.negative() {
        return None;
    }
    let wide = parts.saturating();
    Some((wide != 0 && wide < u128::from(WIDEST)).then_some(wide as u64))
}

/// `-T`: a count as `-w` reads one, refused when it is none or too large to
/// keep. A stop past any listing is kept as `WIDEST`, which it lays out as.
fn tab_size(raw: &[u8]) -> Result<u64, StreamError> {
    let parts = number::parts(raw, true);
    let refused = |clause: &str| {
        StreamError::refusal(
            format!("ls: invalid tab size: '{}'{clause}", quoted(raw)).as_bytes(),
            2,
        )
    };
    if !parts.whole() || parts.negative() {
        return Err(refused(""));
    }
    parts
        .value()
        .filter(|&size| size <= i64::MAX as u128)
        .map(|size| (size as u64).min(WIDEST))
        .ok_or_else(|| refused(&format!(": {}", number::EOVERFLOW)))
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Layout {
    Vertical,
    Horizontal,
    Commas,
    /// Each row's width, one to a line, which `--sort=width` compares.
    Widths,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LayoutConfig {
    format: Layout,
    /// The line width, None for no limit.
    #[serde(default)]
    width: Option<u64>,
    #[serde(default)]
    tabsize: u64,
    /// Whether the locale is a UTF-8 one, None where nothing names one.
    utf8: Option<bool>,
}

/// What ls prints for an entry: what leads the name, the name and its mark.
type Row<'a> = [&'a [u8]; 3];

/// `-C`, `-x` and `-m` over the rows the host rendered, each of a row's
/// three parts ended by a NUL: the lines, each ended by a newline.
pub(crate) fn open_columns(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let LayoutConfig {
        format,
        width,
        tabsize,
        utf8,
    } = parse_config(config)?;
    Ok(Box::new(Columns {
        format,
        width,
        tabsize,
        utf8,
        held: Vec::new(),
        finished: false,
    }))
}

struct Columns {
    format: Layout,
    width: Option<u64>,
    tabsize: u64,
    utf8: Option<bool>,
    held: Vec<u8>,
    finished: bool,
}

impl Stream for Columns {
    fn feed(&mut self, input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.finished {
            self.held.extend_from_slice(input);
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if std::mem::replace(&mut self.finished, true) {
            return Ok(());
        }
        let held = std::mem::take(&mut self.held);
        let parts: Vec<&[u8]> = held.split(|&b| b == 0).collect();
        let (rows, _) = parts.as_chunks::<3>();
        let widths: Vec<i64> = rows
            .iter()
            .map(|parts| parts.iter().map(|text| text_width(text, self.utf8)).sum())
            .collect();
        match self.format {
            Layout::Widths => {
                for wide in widths {
                    out.extend_from_slice(format!("{wide}\n").as_bytes());
                }
            }
            Layout::Commas => commas(rows, &widths, self.width, out),
            Layout::Vertical | Layout::Horizontal => grid(
                rows,
                &widths,
                matches!(self.format, Layout::Vertical),
                self.width,
                self.tabsize,
                out,
            ),
        }
        Ok(())
    }
}

/// The columns ls counts a text as: in UTF-8 each character's display
/// width, and -1 for a text with one it cannot print or a byte that is no
/// UTF-8; elsewhere one for each printable ASCII byte (coreutils 9.7). Where
/// nothing names a locale, UTF-8's widths, with none for what it cannot
/// print. A `--hyperlink` escape takes none.
fn text_width(text: &[u8], utf8: Option<bool>) -> i64 {
    const LINK: &[u8] = b"\x1b]8;;";
    let mut wide = 0;
    let mut rest = text;
    loop {
        let link = rest.windows(LINK.len()).position(|w| w == LINK);
        let Some(shown) = shown_width(&rest[..link.unwrap_or(rest.len())], utf8) else {
            return -1;
        };
        wide += shown;
        let Some(at) = link else {
            return wide;
        };
        let after = &rest[at + LINK.len()..];
        rest = after
            .iter()
            .position(|&b| b == 0x07)
            .map_or(&[][..], |end| &after[end + 1..]);
    }
}

fn shown_width(text: &[u8], utf8: Option<bool>) -> Option<i64> {
    if utf8 == Some(false) {
        return Some(text.iter().filter(|b| (b' '..=b'~').contains(b)).count() as i64);
    }
    let mut wide = 0;
    for chunk in text.utf8_chunks() {
        let (shown, hidden): (Vec<char>, Vec<char>) =
            chunk.valid().chars().partition(|&c| !escaped(Some(c)));
        if utf8.is_some() && !(hidden.is_empty() && chunk.invalid().is_empty()) {
            return None;
        }
        wide += shown
            .iter()
            .map(|&c| char_width(u32::from(c)) as i64)
            .sum::<i64>();
    }
    Some(wide)
}

/// `-m`: the rows on a line, `, ` between them, a line ending after a
/// comma where the next row and two columns more reach the width, or where
/// the row before counts as -1 and is alone on it.
fn commas(rows: &[Row], widths: &[i64], width: Option<u64>, out: &mut Vec<u8>) {
    let mut at = 0i64;
    for (i, (row, wide)) in rows.iter().zip(widths).enumerate() {
        if i > 0 {
            if width.is_some_and(|limit| at < 0 || at + wide + 2 >= limit as i64) {
                out.extend_from_slice(b",\n");
                at = 0;
            } else {
                out.extend_from_slice(b", ");
                at += 2;
            }
        }
        out.extend_from_slice(&row.concat());
        at += wide;
    }
    if !rows.is_empty() {
        out.push(b'\n');
    }
}

/// `-C` (down each column) and `-x` (across each line): the most columns,
/// up to one per three columns of the width with the last needing only
/// one, whose line, two columns between them and each column at least
/// three wide, stays under the width. A count no row widens past those
/// three columns (one-column names, longer ones only in the last column)
/// is taken as it stands, as coreutils 9.7 lays it out, though its line
/// may reach the width. With no width, one line, two spaces between the
/// rows. A count whose line cannot fit by a bound read from the widths
/// alone is passed over unmeasured, and so is a count down the columns
/// that leaves one empty, which lays out as the count it fills; so a wide
/// line over many rows measures only the counts near the one it takes. A
/// row of -1 columns makes the last column one of -1, whatever else is in it,
/// but for a count whose line the rows before it have made too wide already.
fn grid(
    rows: &[Row],
    widths: &[i64],
    down: bool,
    width: Option<u64>,
    tabsize: u64,
    out: &mut Vec<u8>,
) {
    let count = rows.len();
    if count == 0 {
        return;
    }
    let Some(limit) = width else {
        let rows: Vec<Vec<u8>> = rows.iter().map(|row| row.concat()).collect();
        out.extend_from_slice(&rows.join(&b"  "[..]));
        out.push(b'\n');
        return;
    };
    let most = usize::try_from(limit.div_ceil(NARROWEST as u64))
        .unwrap_or(usize::MAX)
        .clamp(1, count);
    let limit = limit as i64;
    let total: i64 = widths.iter().sum();
    let widest = widths.iter().copied().max().unwrap_or(0);
    let narrowest = widths.iter().copied().min().unwrap_or(0);
    // What the last column may hide.
    let hidden = if narrowest < 0 { widest } else { 0 };
    let place = |at: usize, columns: usize, lines: usize| {
        if down { at / lines } else { at % columns }
    };
    let wider: Vec<usize> = (0..count).filter(|&at| widths[at] > 1).collect();
    let unwidened = |columns: usize, lines: usize| {
        widest <= NARROWEST
            && wider
                .iter()
                .all(|&at| place(at, columns, lines) + 1 == columns)
    };
    let mut chosen = (1, count, vec![widest]);
    for columns in (2..=most).rev() {
        let lines = count.div_ceil(columns);
        if down && count.div_ceil(lines) < columns {
            continue;
        }
        if unwidened(columns, lines) {
            chosen = (columns, lines, vec![NARROWEST; columns]);
            break;
        }
        let gaps = 2 * (columns as i64 - 1);
        let floor = (total / lines as i64).max(widest + (columns as i64 - 1) * narrowest);
        if floor - hidden + gaps >= limit {
            continue;
        }
        let mut spans = vec![NARROWEST; columns];
        let mut line = NARROWEST * columns as i64;
        for (at, wide) in widths.iter().enumerate() {
            if line >= limit {
                break;
            }
            let column = place(at, columns, lines);
            let last = column + 1 == columns;
            let span = if last && (*wide < 0 || spans[column] < 0) {
                -1
            } else {
                spans[column].max(wide + if last { 0 } else { 2 })
            };
            line += span - spans[column];
            spans[column] = span;
        }
        if line < limit {
            chosen = (columns, lines, spans);
            break;
        }
    }
    let (columns, lines, spans) = chosen;
    for line in 0..lines {
        let mut at = 0i64;
        let mut start = 0i64;
        let members: Vec<usize> = if down {
            (0..columns)
                .map(|column| column * lines + line)
                .filter(|&i| i < count)
                .collect()
        } else {
            (line * columns..((line + 1) * columns).min(count)).collect()
        };
        for (k, &i) in members.iter().enumerate() {
            if k > 0 {
                pad(at, start, tabsize, out);
                at = start;
            }
            out.extend_from_slice(&rows[i].concat());
            at += widths[i];
            start += spans[place(i, columns, lines)];
        }
        out.push(b'\n');
    }
}

/// Move from column `from` to `to`: a tab wherever one does not pass `to`,
/// spaces for the rest, spaces only when `tabsize` is 0. Nothing moves from
/// column -1, where a line's first row of that width leaves it.
fn pad(from: i64, to: i64, tabsize: u64, out: &mut Vec<u8>) {
    let (Ok(mut from), to) = (u64::try_from(from), to.max(0) as u64) else {
        return;
    };
    while from < to {
        if tabsize != 0 && to / tabsize > (from + 1) / tabsize {
            out.push(b'\t');
            from += tabsize - from % tabsize;
        } else {
            out.push(b' ');
            from += 1;
        }
    }
}

/// `--time-style`: any `posix-` spelling is the locale style, since there
/// is no other locale; `+FORMAT` comes back whole; anything else is one
/// of the named styles, refused with exit 2.
fn style(raw: &[u8]) -> Result<String, StreamError> {
    if raw.starts_with(b"posix-") {
        return Ok("locale".to_owned());
    }
    if raw.starts_with(b"+") {
        return Ok(byte_text(raw));
    }
    word::matched(raw, TIME_STYLE)
        .map(str::to_owned)
        .map_err(|why| {
            let refused = format!(
                "{}\n{TIME_STYLES_LISTED}",
                word::line("ls", "time style", raw, why)
            );
            StreamError::refusal(refused.as_bytes(), 2)
        })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::commands::spec::scan::tests::{refusal, scan};

    fn values(typed: &[(&str, &[u8])]) -> serde_json::Value {
        scan("ls", typed).expect("read")
    }

    #[test]
    fn with_no_option_every_value_is_its_default() {
        assert_eq!(
            values(&[]),
            json!({
                "sort": null,
                "time": "mtime",
                "indicator": "none",
                "hyperlink": false,
                "block_size": null,
                "time_style": "locale",
                "format": "single-column",
                "quoting": "literal",
                "hide_control": false,
                "width": 80,
                "tabsize": 8,
                "warnings": [],
            })
        );
    }

    // Lines from coreutils 9.7 (debian:stable-slim): `ls --sort=bogus
    // --nope` refuses the word and `ls -w x --nope` the width, while `ls
    // --time-style=bogus --nope` refuses only the option, since ls reads
    // the time style once its option loop is done.
    #[test]
    fn a_tape_cut_at_a_refused_word_reads_only_what_came_before() {
        let (stderr, status) = refusal("ls", &[("sort", b"bogus"), ("?", b"")]);
        assert!(stderr.starts_with("ls: invalid argument 'bogus' for '--sort'\n"));
        assert_eq!(status, 1);
        assert_eq!(
            refusal("ls", &[("width", b"x"), ("?", b""), ("sort", b"bogus")]),
            ("ls: invalid line width: 'x'".to_owned(), 2)
        );
        values(&[("time_style", b"bogus"), ("?", b"")]);
        values(&[("sort", b"size"), ("?", b""), ("sort", b"bogus")]);
    }

    #[test]
    fn the_last_format_wins_but_one_per_line_leaves_long_long() {
        for (typed, format) in [
            (&[("args_l", &b""[..]), ("C", b"")][..], "vertical"),
            (&[("C", b""), ("args_l", b"")], "verbose"),
            (&[("g", b""), ("C", b"")], "vertical"),
            (&[("args_l", b""), ("args_1", b"")], "verbose"),
            (&[("args_1", b""), ("args_l", b"")], "verbose"),
            (&[("x", b""), ("args_1", b"")], "single-column"),
            (&[("full_time", b""), ("args_1", b"")], "verbose"),
            (&[("m", b""), ("numeric_uid_gid", b"")], "verbose"),
            (&[("args_l", b""), ("m", b"")], "commas"),
            (&[("format", b"across")], "horizontal"),
            (&[("format", b"long"), ("args_1", b"")], "verbose"),
            (&[("format", b"si")], "single-column"),
        ] {
            assert_eq!(values(typed)["format"], json!(format), "{typed:?}");
        }
        assert_eq!(
            values(&[("full_time", b""), ("time_style", b"iso")])["time_style"],
            json!("iso")
        );
        assert_eq!(
            values(&[("time_style", b"iso"), ("full_time", b"")])["time_style"],
            json!("full-iso")
        );
        assert_eq!(values(&[("f", b"")])["sort"], json!("none"));
        assert_eq!(values(&[("f", b""), ("t", b"")])["sort"], json!("time"));
        assert_eq!(
            values(&[("human_readable", b""), ("si", b"")])["block_size"],
            json!({"divisor": "1000", "suffix": "", "human_base": 1000})
        );
        assert_eq!(
            values(&[("si", b""), ("human_readable", b"")])["block_size"],
            json!(null)
        );
        assert_eq!(
            refusal("ls", &[("format", b"x")]),
            (
                "ls: invalid argument 'x' for '--format'\nValid arguments are:\n  \
                 - 'verbose', 'long'\n  - 'commas'\n  - 'horizontal', 'across'\n  \
                 - 'vertical'\n  - 'single-column'\nTry 'ls --help' for more information."
                    .to_owned(),
                1
            )
        );
    }

    #[test]
    fn the_last_quoting_option_wins_over_quoting_style_in_the_environment() {
        for (typed, style) in [
            (&[("escape", &b""[..]), ("literal", b"")][..], "literal"),
            (&[("literal", b""), ("escape", b"")], "escape"),
            (
                &[("quote_name", b""), ("quoting_style", b"literal")],
                "literal",
            ),
            (&[("quoting_style", b"literal"), ("quote_name", b"")], "c"),
            (&[("quoting_style", b"shell-a")], "shell-always"),
            (&[("quoting_env", b"c")], "c"),
            (&[("quoting_env", b"shell-a")], "shell-always"),
            (&[("escape", b""), ("quoting_env", b"bogus")], "escape"),
        ] {
            assert_eq!(values(typed)["quoting"], json!(style), "{typed:?}");
            assert_eq!(values(typed)["warnings"], json!([]), "{typed:?}");
        }
        for raw in [&b"sh"[..], b"", b"bogus"] {
            let read = values(&[("quoting_env", raw)]);
            assert_eq!(read["quoting"], json!("literal"));
            assert_eq!(
                read["warnings"],
                json!([format!(
                    "ls: ignoring invalid value of environment variable QUOTING_STYLE: '{}'",
                    String::from_utf8_lossy(raw)
                )])
            );
        }
        assert_eq!(
            refusal("ls", &[("quoting_style", b"sh")]).0.lines().next(),
            Some("ls: ambiguous argument 'sh' for '--quoting-style'")
        );
        let typed: &[(&str, &[u8])] = &[("hide_control_chars", b""), ("show_control_chars", b"")];
        assert_eq!(values(typed)["hide_control"], json!(false));
        let typed: &[(&str, &[u8])] = &[("show_control_chars", b""), ("hide_control_chars", b"")];
        assert_eq!(values(typed)["hide_control"], json!(true));
    }

    #[test]
    fn widths_and_tab_sizes_read_as_base_zero_counts() {
        for (raw, width) in [
            (&b"+5"[..], json!(5)),
            (b"010", json!(8)),
            (b"0x10", json!(16)),
            (b" 5", json!(5)),
            (b"0", json!(null)),
            (b"00", json!(null)),
            (b"18446744073709551616", json!(null)),
        ] {
            assert_eq!(values(&[("width", raw)])["width"], width, "{raw:?}");
        }
        for raw in [&b"5k"[..], b"-0", b"", b"-1", b"09", b"0x"] {
            assert_eq!(
                refusal("ls", &[("width", raw)]),
                (
                    format!("ls: invalid line width: '{}'", String::from_utf8_lossy(raw)),
                    2
                ),
                "{raw:?}"
            );
        }
        for (raw, size) in [
            (&b"+3"[..], 3),
            (b"010", 8),
            (b"0x3", 3),
            (b" 3", 3),
            (b"0", 0),
            (b"9223372036854775807", super::WIDEST),
        ] {
            assert_eq!(
                values(&[("tabsize", raw)])["tabsize"],
                json!(size),
                "{raw:?}"
            );
        }
        for raw in [&b"3k"[..], b"-0", b""] {
            assert_eq!(refusal("ls", &[("tabsize", raw)]).1, 2, "{raw:?}");
        }
        for raw in ["9223372036854775808", "99999999999999999999"] {
            assert_eq!(
                refusal("ls", &[("tabsize", raw.as_bytes())]).0,
                format!("ls: invalid tab size: '{raw}': Value too large for defined data type")
            );
        }
        let typed: &[(&str, &[u8])] = &[("width", b"x"), ("format", b"y")];
        assert_eq!(refusal("ls", typed).1, 2);
    }

    #[test]
    fn columns_is_read_only_for_a_layout_no_width_was_typed_for() {
        let typed: &[(&str, &[u8])] = &[("C", b""), ("columns_env", b"30")];
        assert_eq!(values(typed)["width"], json!(30));
        let typed: &[(&str, &[u8])] = &[("C", b""), ("columns_env", b" +20")];
        assert_eq!(values(typed)["width"], json!(20));
        let typed: &[(&str, &[u8])] = &[("C", b""), ("columns_env", b"")];
        assert_eq!(values(typed)["warnings"], json!([]));
        for typed in [
            &[("columns_env", &b"x"[..])][..],
            &[("args_l", b""), ("columns_env", b"x")],
            &[("C", b""), ("width", b"20"), ("columns_env", b"x")],
        ] {
            assert_eq!(values(typed)["warnings"], json!([]), "{typed:?}");
        }
        let typed: &[(&str, &[u8])] = &[("m", b""), ("columns_env", b"-5")];
        let read = values(typed);
        assert_eq!(read["width"], json!(80));
        assert_eq!(
            read["warnings"],
            json!(["ls: ignoring invalid width in environment variable COLUMNS: '-5'"])
        );
    }

    fn laid_out(format: &str, width: Option<u64>, tabsize: u64, rows: &[&str]) -> String {
        let rows: Vec<[&str; 3]> = rows.iter().map(|name| ["", name, ""]).collect();
        in_locale(Some(false), format, width, tabsize, &rows)
    }

    fn in_locale(
        utf8: Option<bool>,
        format: &str,
        width: Option<u64>,
        tabsize: u64,
        rows: &[[&str; 3]],
    ) -> String {
        let config =
            json!({"format": format, "width": width, "tabsize": tabsize, "utf8": utf8}).to_string();
        let mut stream = crate::open("ls_columns", config.as_bytes()).expect("layout");
        let mut out = Vec::new();
        for part in rows.iter().flatten() {
            stream.feed(part.as_bytes(), &mut out).unwrap();
            stream.feed(b"\0", &mut out).unwrap();
        }
        stream.finish(&mut out).unwrap();
        String::from_utf8(out).expect("utf-8")
    }

    // Each pinned on debian:stable-slim (coreutils 9.7), under C.UTF-8 and C.
    #[test]
    fn a_name_utf8_cannot_print_counts_as_minus_one_and_c_counts_what_it_can() {
        let names = [
            "a.txt",
            "bel\u{1}x",
            "c.log",
            "data-10.json",
            "größe λ",
            "nl\nname",
            "notes.md",
            "quote'd",
            "tab\tname",
        ];
        let rows: Vec<[&str; 3]> = names.iter().map(|name| ["", name, ""]).collect();
        assert_eq!(
            in_locale(Some(true), "widths", None, 0, &rows),
            "5\n-1\n5\n12\n7\n-1\n8\n7\n-1\n"
        );
        assert_eq!(
            in_locale(Some(false), "widths", None, 0, &rows),
            "5\n4\n5\n12\n4\n6\n8\n7\n7\n"
        );
        assert_eq!(
            in_locale(None, "widths", None, 0, &rows),
            "5\n4\n5\n12\n7\n6\n8\n7\n7\n"
        );
        let few = ["\t", "aaaa", "bbbb", "cccc", "zz\u{1}"];
        let bare: Vec<[&str; 3]> = few.iter().map(|name| ["", name, ""]).collect();
        assert_eq!(
            in_locale(Some(true), "horizontal", Some(20), 0, &bare),
            "\taaaa  bbbb  cccc\nzz\u{1}\n"
        );
        assert_eq!(
            in_locale(Some(true), "commas", Some(10), 0, &bare),
            "\t,\naaaa,\nbbbb,\ncccc, zz\u{1}\n"
        );
        let sized: Vec<[&str; 3]> = few.iter().map(|name| ["4 ", name, ""]).collect();
        assert_eq!(
            in_locale(Some(true), "commas", Some(20), 0, &sized),
            "4 \t, 4 aaaa, 4 bbbb,\n4 cccc, 4 zz\u{1}\n"
        );
        assert_eq!(
            in_locale(Some(true), "horizontal", Some(30), 0, &sized),
            "4 \t  4 aaaa  4 bbbb  4 cccc\n4 zz\u{1}\n"
        );
    }

    // Each layout pinned on debian:stable-slim (coreutils 9.7).
    #[test]
    fn columns_fill_down_or_across_under_the_width_with_tabs_where_they_fit() {
        let names = [
            "alpha", "beta", "delta", "dir", "epsilon", "eta", "gamma", "iota", "kappa", "lambda",
            "mu", "nu", "omicron", "pi", "rho", "sigma", "tau", "theta", "upsilon", "xi", "zeta",
        ];
        assert_eq!(
            laid_out("vertical", Some(80), 8, &names),
            "alpha  delta  epsilon  gamma  kappa   mu  omicron  rho\t  tau\t upsilon  zeta\n\
             beta   dir    eta      iota   lambda  nu  pi\t   sigma  theta  xi\n"
        );
        assert_eq!(
            laid_out("vertical", Some(40), 8, &names),
            "alpha\t eta\t mu\t  sigma    zeta\nbeta\t gamma\t nu\t  tau\n\
             delta\t iota\t omicron  theta\ndir\t kappa\t pi\t  upsilon\n\
             epsilon  lambda  rho\t  xi\n"
        );
        assert_eq!(
            laid_out("vertical", Some(40), 0, &names),
            "alpha    eta     mu       sigma    zeta\nbeta     gamma   nu       tau\n\
             delta    iota    omicron  theta\ndir      kappa   pi       upsilon\n\
             epsilon  lambda  rho      xi\n"
        );
        assert_eq!(
            laid_out("horizontal", Some(40), 8, &names),
            "alpha  beta   delta    dir\tepsilon\neta    gamma  iota     kappa\tlambda\n\
             mu     nu     omicron  pi\trho\nsigma  tau    theta    upsilon\txi\nzeta\n"
        );
        assert_eq!(
            laid_out("commas", Some(40), 8, &names),
            "alpha, beta, delta, dir, epsilon, eta,\ngamma, iota, kappa, lambda, mu, nu,\n\
             omicron, pi, rho, sigma, tau, theta,\nupsilon, xi, zeta\n"
        );
        assert_eq!(
            laid_out("vertical", None, 8, &names),
            names.join("  ") + "\n"
        );
        let linked = ["\x1b]8;;file:///d/a\x07a\x1b]8;;\x07", "bb", "c"];
        assert_eq!(
            laid_out("vertical", Some(11), 8, &linked),
            "\x1b]8;;file:///d/a\x07a\x1b]8;;\x07  bb  c\n"
        );
        assert_eq!(laid_out("vertical", Some(8), 0, &["cxc", "y"]), "cxc\ny\n");
        assert_eq!(laid_out("vertical", Some(9), 0, &["cxc", "y"]), "cxc  y\n");
        let unprinted = ["c\x01c", "d\td", "e\u{85}e", "y"];
        assert_eq!(
            laid_out("vertical", Some(15), 0, &unprinted),
            "c\x01c  e\u{85}e\nd\td  y\n"
        );
        assert_eq!(
            laid_out("vertical", Some(16), 0, &unprinted),
            "c\x01c  d\td  e\u{85}e  y\n"
        );
        let short = ["a", "back~", "big", "cx", "d"];
        assert_eq!(
            laid_out("vertical", Some(30), 3, &short),
            "a\tback~  big\tcx  d\n"
        );
        assert_eq!(laid_out("vertical", Some(80), 8, &[]), "");
        assert_eq!(laid_out("commas", Some(80), 8, &[]), "");
    }

    #[test]
    fn a_line_fits_only_under_the_width_and_commas_count_the_one_to_follow() {
        let four = ["aaaa", "bbbb", "cccc", "dddd"];
        assert_eq!(
            laid_out("vertical", Some(22), 8, &four),
            "aaaa  cccc\nbbbb  dddd\n"
        );
        assert_eq!(
            laid_out("vertical", Some(23), 8, &four),
            "aaaa  bbbb  cccc  dddd\n"
        );
        assert_eq!(
            laid_out("horizontal", Some(22), 8, &four),
            "aaaa  bbbb  cccc\ndddd\n"
        );
        for (width, out) in [
            (10, "aaaa,\nbbbb,\ncccc,\ndddd\n"),
            (11, "aaaa, bbbb,\ncccc, dddd\n"),
            (16, "aaaa, bbbb,\ncccc, dddd\n"),
            (17, "aaaa, bbbb, cccc,\ndddd\n"),
            (22, "aaaa, bbbb, cccc,\ndddd\n"),
            (23, "aaaa, bbbb, cccc, dddd\n"),
        ] {
            assert_eq!(laid_out("commas", Some(width), 8, &four), out, "{width}");
        }
    }

    // Each pinned on debian:stable-slim (coreutils 9.7): a row no column
    // widens past three stands though it reaches the width.
    #[test]
    fn narrow_names_take_a_column_per_three_of_the_width() {
        let five = ["a", "b", "c", "dd", "ee"];
        assert_eq!(laid_out("vertical", Some(3), 0, &five), "a\nb\nc\ndd\nee\n");
        assert_eq!(laid_out("vertical", Some(4), 0, &five), "a  dd\nb  ee\nc\n");
        assert_eq!(
            laid_out("vertical", Some(10), 0, &five),
            "a  dd\nb  ee\nc\n"
        );
        assert_eq!(
            laid_out("vertical", Some(11), 0, &five),
            "a  c   ee\nb  dd\n"
        );
        assert_eq!(
            laid_out("horizontal", Some(4), 0, &five),
            "a\nb\nc\ndd\nee\n"
        );
        let ten = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
        assert_eq!(
            laid_out("vertical", Some(7), 0, &ten),
            "a  e  i\nb  f  j\nc  g\nd  h\n"
        );
        assert_eq!(
            laid_out("horizontal", Some(4), 0, &ten),
            "a  b\nc  d\ne  f\ng  h\ni  j\n"
        );
        let three = ["a", "bb", "c"];
        assert_eq!(laid_out("horizontal", Some(4), 0, &three), "a  bb\nc\n");
        assert_eq!(laid_out("vertical", Some(4), 0, &three), "a\nbb\nc\n");
    }

    #[test]
    fn a_wide_line_over_many_rows_measures_only_the_counts_near_its_own() {
        let rows: Vec<String> = (0..20_000).map(|i| format!("name{i:05}")).collect();
        let rows: Vec<&str> = rows.iter().map(String::as_str).collect();
        let started = std::time::Instant::now();
        let out = laid_out("vertical", Some(150_000), 8, &rows);
        assert_eq!(out.lines().count(), 2);
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn the_last_spelling_of_each_setting_wins() {
        let typed: &[(&str, &[u8])] = &[("sort", b"non"), ("t", b"")];
        assert_eq!(values(typed)["sort"], json!("time"));
        let typed: &[(&str, &[u8])] = &[("S", b""), ("sort", b"ver")];
        assert_eq!(values(typed)["sort"], json!("version"));
        let typed: &[(&str, &[u8])] = &[("time", b"a"), ("c", b"")];
        assert_eq!(values(typed)["time"], json!("ctime"));
        let typed: &[(&str, &[u8])] = &[("u", b""), ("time", b"birth")];
        assert_eq!(values(typed)["time"], json!("birth"));
        let typed: &[(&str, &[u8])] = &[("classify", b"always"), ("p", b"")];
        assert_eq!(values(typed)["indicator"], json!("slash"));
        let typed: &[(&str, &[u8])] = &[("file_type", b""), ("classify", b"never")];
        assert_eq!(values(typed)["indicator"], json!("file-type"));
        let typed: &[(&str, &[u8])] = &[("p", b""), ("indicator_style", b"c")];
        assert_eq!(values(typed)["indicator"], json!("classify"));
        let typed: &[(&str, &[u8])] = &[("hyperlink", b"always"), ("hyperlink", b"auto")];
        assert_eq!(values(typed)["hyperlink"], json!(false));
        let typed: &[(&str, &[u8])] = &[("hyperlink", b"yes")];
        assert_eq!(values(typed)["hyperlink"], json!(true));
    }

    #[test]
    fn zero_takes_back_the_format_and_the_quoting_typed_before_it() {
        for (typed, format, quoting, hides) in [
            (["C", "zero"], "single-column", "literal", false),
            (["m", "zero"], "single-column", "literal", false),
            (["zero", "C"], "vertical", "literal", false),
            (["args_l", "zero"], "verbose", "literal", false),
            (["quote_name", "zero"], "single-column", "literal", false),
            (["zero", "escape"], "single-column", "escape", false),
            (
                ["hide_control_chars", "zero"],
                "single-column",
                "literal",
                false,
            ),
            (
                ["zero", "hide_control_chars"],
                "single-column",
                "literal",
                true,
            ),
        ] {
            let found = values(&typed.map(|name| (name, b"".as_slice())));
            assert_eq!(found["format"], json!(format), "{typed:?}");
            assert_eq!(found["quoting"], json!(quoting), "{typed:?}");
            assert_eq!(found["hide_control"], json!(hides), "{typed:?}");
        }
    }

    #[test]
    fn the_later_of_h_and_block_size_wins() {
        let typed: &[(&str, &[u8])] = &[("block_size", b"K"), ("human_readable", b"")];
        assert_eq!(values(typed)["block_size"], json!(null));
        let typed: &[(&str, &[u8])] = &[("human_readable", b""), ("block_size", b"K")];
        assert_eq!(
            values(typed)["block_size"],
            json!({"divisor": "1024", "suffix": "K", "human_base": null})
        );
        let typed: &[(&str, &[u8])] = &[("block_size", b"x"), ("human_readable", b"")];
        assert_eq!(refusal("ls", typed).1, 2);
    }

    #[test]
    fn a_block_size_is_a_count_then_a_unit() {
        for (raw, divisor, suffix, base) in [
            ("human-readable", "1024", "", json!(1024)),
            ("si", "1000", "", json!(1000)),
            ("4", "4", "", json!(null)),
            (" +1", "1", "", json!(null)),
            ("k", "1024", "K", json!(null)),
            ("K", "1024", "K", json!(null)),
            ("KB", "1000", "kB", json!(null)),
            ("KiB", "1024", "KiB", json!(null)),
            ("MB", "1000000", "MB", json!(null)),
            ("2K", "2048", "", json!(null)),
            ("010", "10", "", json!(null)),
            ("15E", "17293822569102704640", "", json!(null)),
            (
                "18446744073709551615",
                "18446744073709551615",
                "",
                json!(null),
            ),
        ] {
            assert_eq!(
                values(&[("block_size", raw.as_bytes())])["block_size"],
                json!({"divisor": divisor, "suffix": suffix, "human_base": base}),
                "{raw}"
            );
        }
    }

    #[test]
    fn a_block_size_refusal_quotes_the_word_unescaped_and_exits_two() {
        let shown = |raw: &str, how: &str| match how {
            "suffix" => format!("ls: invalid suffix in --block-size argument '{raw}'"),
            "large" => format!("ls: --block-size argument '{raw}' too large"),
            _ => format!("ls: invalid --block-size argument '{raw}'"),
        };
        for (raw, how) in [
            ("x", "invalid"),
            ("0", "invalid"),
            ("0K", "invalid"),
            ("iB", "invalid"),
            ("B", "invalid"),
            ("-1K", "invalid"),
            ("", "invalid"),
            ("+K", "invalid"),
            (" K", "invalid"),
            ("+ 1", "invalid"),
            ("bogus", "invalid"),
            ("1x", "suffix"),
            ("1e", "suffix"),
            ("Kx", "suffix"),
            ("1Ki", "suffix"),
            ("1.5K", "suffix"),
            ("1R", "suffix"),
            ("1 ", "suffix"),
            ("1p", "suffix"),
            ("Y", "large"),
            ("16E", "large"),
            ("18446744073709551616", "large"),
            (&"9".repeat(50), "large"),
        ] {
            assert_eq!(
                refusal("ls", &[("block_size", raw.as_bytes())]),
                (shown(raw, how), 2),
                "{raw:?}"
            );
        }
        assert_eq!(
            refusal("ls", &[("block_size", "1\u{e9}".as_bytes())]).0,
            "ls: invalid suffix in --block-size argument '1\u{e9}'"
        );
    }

    #[test]
    fn each_word_is_checked_where_it_was_typed() {
        let typed: &[(&str, &[u8])] = &[("sort", b"bogus"), ("sort", b"size")];
        assert!(
            refusal("ls", typed)
                .0
                .starts_with("ls: invalid argument 'bogus' for '--sort'")
        );
        let typed: &[(&str, &[u8])] = &[("time", b"x"), ("sort", b"y")];
        assert!(
            refusal("ls", typed)
                .0
                .starts_with("ls: invalid argument 'x' for '--time'")
        );
        let typed: &[(&str, &[u8])] = &[("time_style", b"x"), ("block_size", b"y")];
        assert!(
            refusal("ls", typed)
                .0
                .starts_with("ls: invalid --block-size")
        );
        let typed: &[(&str, &[u8])] = &[("color", b"x")];
        assert_eq!(refusal("ls", typed).1, 1);
        let typed: &[(&str, &[u8])] = &[("classify", b""), ("p", b"")];
        assert!(
            refusal("ls", typed)
                .0
                .starts_with("ls: ambiguous argument '' for '--classify'")
        );
    }

    #[test]
    fn a_word_refusal_lists_the_choices_and_exits_one() {
        assert_eq!(
            refusal("ls", &[("sort", b"n")]),
            (
                "ls: ambiguous argument 'n' for '--sort'\nValid arguments are:\n  - 'none'\n  \
                 - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  \
                 - 'width'\nTry 'ls --help' for more information."
                    .to_owned(),
                1
            )
        );
        assert_eq!(
            refusal("ls", &[("hyperlink", b"a")]).0,
            "ls: ambiguous argument 'a' for '--hyperlink'\nValid arguments are:\n  \
             - 'always', 'yes', 'force'\n  - 'never', 'no', 'none'\n  \
             - 'auto', 'tty', 'if-tty'\nTry 'ls --help' for more information."
        );
    }

    #[test]
    fn the_time_style_is_its_last_value_read_after_the_loop() {
        for (raw, style) in [
            ("full", "full-iso"),
            ("long-iso", "long-iso"),
            ("iso", "iso"),
            ("posix-zzz", "locale"),
            ("posix-", "locale"),
            ("+%Y/%m", "+%Y/%m"),
            ("+%Y\n%H", "+%Y\n%H"),
        ] {
            assert_eq!(
                values(&[("time_style", raw.as_bytes())])["time_style"],
                json!(style),
                "{raw:?}"
            );
        }
        let typed: &[(&str, &[u8])] = &[("time_style", b"x"), ("time_style", b"iso")];
        assert_eq!(values(typed)["time_style"], json!("iso"));
        let listed = "Valid arguments are:\n  - [posix-]full-iso\n  - [posix-]long-iso\n  \
                      - [posix-]iso\n  - [posix-]locale\n  \
                      - +FORMAT (e.g., +%H:%M) for a 'date'-style format\n\
                      Try 'ls --help' for more information.";
        assert_eq!(
            refusal("ls", &[("time_style", b"")]),
            (
                format!("ls: ambiguous argument '' for 'time style'\n{listed}"),
                2
            )
        );
        assert_eq!(
            refusal("ls", &[("time_style", b"x\x01")]).0,
            format!("ls: invalid argument 'x\\001' for 'time style'\n{listed}")
        );
        let typed: &[(&str, &[u8])] = &[("time_style", b"x"), ("sort", b"y")];
        assert!(refusal("ls", typed).0.contains("for '--sort'"));
    }
}
