// Adapted from OfficeCLI 1.0.161.
// https://github.com/iOfficeAI/OfficeCLI/tree/v1.0.161
// Licensed under Apache-2.0. See licenses/third_party/officecli.txt.
//! office's workbook commands as OfficeCLI 1.0.161 (iOfficeAI,
//! Apache-2.0) answers them: `create`, `get`, `query`, `set`, `remove` and
//! `batch` over an .xlsx the host spools, with its paths (`/`, `/Sheet`,
//! `/Sheet/A1`, `/Sheet/A1:B2`, `/Sheet/row[N]`, `Sheet!A1`,
//! `/Sheet/comment[N]`), its selectors, output lines, `--json` envelopes,
//! messages and exit codes. A command rewrites only the parts it changes
//! and copies every other part from the spool as it stands. Divergences: a
//! formula without a cached or supported computed value shows a placeholder, `query` reads
//! cells, rows, comments and sheets only, and `batch` runs `get`, `query`,
//! `set` and `remove` items. A .docx or .pptx goes to `package`, which reads
//! it as OfficeCLI's Word and PowerPoint handlers do.

mod batch;
mod blank;
mod book;
mod document;
mod errors;
mod formula;
pub(crate) mod help;
mod media;
mod node;
mod package;
mod query;
mod raw;
mod read;
mod sheet;
mod slides;
pub(crate) mod stream;
mod style;
#[cfg(test)]
mod tests;
mod tree;
mod types;
mod units;
mod word;
mod workbook;
mod xml;

use self::batch::Item;
use self::book::{Book, Refusal, package, relationships, rels_of};
use self::errors::{Fail, SetFail};
use self::node::{Json, Node, lines, matches};
use self::query::Scope;
use self::read::{Doc, Grid, comment_node, comments, related};
use self::sheet::{
    Edits, Refused, Styles, Val, cell_ref, col_name, date_serial, notes, without_refs,
    without_shape,
};
use self::types::{Advice, Config, Out, Outcome, Output, unsupported_text};
use self::xml::{HEAD, Kind, MAIN, REL, before_end, retag, strip, tags, text};
use crate::request::{Opening, Request, WriteMode, failed, failure_text};
use crate::task::Host;
use crate::zip::{Piece, write_out};

/// What a path names; a sheet as typed, resolved against the workbook.
#[derive(Debug, PartialEq)]
enum Target {
    Workbook,
    Sheet(String),
    Cell(String, (u32, u32)),
    Range(String, (u32, u32), (u32, u32)),
    Row(String, Option<u32>),
    Comment(String, usize),
    Run(String, (u32, u32), usize),
}

impl Target {
    fn sheet(&self) -> Option<&str> {
        match self {
            Target::Workbook => None,
            Target::Sheet(s)
            | Target::Cell(s, _)
            | Target::Range(s, ..)
            | Target::Row(s, _)
            | Target::Comment(s, _)
            | Target::Run(s, ..) => Some(s),
        }
    }

    fn cell(&self) -> Option<(u32, u32)> {
        match self {
            Target::Cell(_, at) | Target::Range(_, at, _) | Target::Run(_, at, _) => Some(*at),
            _ => None,
        }
    }
}

fn range_ref(text: &str) -> Option<((u32, u32), (u32, u32))> {
    let (a, b) = text.split_once(':')?;
    Some((cell_ref(a)?, cell_ref(b)?))
}

fn target(path: &str) -> Option<Target> {
    if path == "/" {
        return Some(Target::Workbook);
    }
    if !path.starts_with('/') {
        let (name, at) = path.rsplit_once('!')?;
        let name = name
            .strip_prefix('\'')
            .and_then(|n| n.strip_suffix('\''))
            .unwrap_or(name)
            .to_string();
        if let Some((a, b)) = range_ref(at) {
            return Some(Target::Range(name, a, b));
        }
        return Some(Target::Cell(name, cell_ref(at)?));
    }
    let rest = &path[1..];
    let Some((name, tail)) = rest.split_once('/') else {
        return (!rest.is_empty()).then(|| Target::Sheet(rest.to_string()));
    };
    let name = name.to_string();
    if let Some(n) = tail
        .strip_prefix("comment[")
        .and_then(|t| t.strip_suffix(']'))
    {
        return Some(Target::Comment(name, n.parse().ok()?));
    }
    if let Some(n) = tail.strip_prefix("row[").and_then(|t| t.strip_suffix(']')) {
        if n.eq_ignore_ascii_case("last()") {
            return Some(Target::Row(name, None));
        }
        return Some(Target::Row(name, Some(n.parse().ok()?)));
    }
    if let Some((at, sub)) = tail.split_once('/') {
        let cell = cell_ref(at)?;
        let n = sub
            .strip_prefix("run[")
            .and_then(|t| t.strip_suffix(']'))?
            .parse()
            .ok()?;
        return Some(Target::Run(name, cell, n));
    }
    if let Some((a, b)) = range_ref(tail) {
        return Some(Target::Range(name, a, b));
    }
    Some(Target::Cell(name, cell_ref(tail)?))
}

/// Why a set or remove path names nothing it changes: a cell path with a
/// tail is a cell not found, as OfficeCLI reads it.
fn unsupported_path(command: &str, path: &str) -> Fail {
    let tail = path.trim_start_matches('/').split_once('/').map(|(_, t)| t);
    match tail {
        Some(t)
            if command == "remove"
                && t.split_once('/')
                    .is_some_and(|(head, _)| cell_ref(head).is_some()) =>
        {
            Fail::of(format!("Cell {t} not found"))
        }
        _ => Fail::of(format!("Unsupported path: {path}")),
    }
}

async fn open_book<'h>(host: &'h Host, config: &Config) -> Result<(Book<'h>, Doc), Fail> {
    let mut book = match Book::open(host, &config.file).await {
        Ok(book) => book,
        Err(Refusal::Missing) => return Err(Fail::missing(&config.absolute)),
        Err(Refusal::Unreadable) => {
            return Err(Fail::of(format!(
                "Not a workbook 'office' reads: {}",
                text(&config.file)
            )));
        }
        Err(Refusal::Host(why)) => return Err(Fail::of(text(&why))),
    };
    let Some(doc) = Doc::load(&mut book).await else {
        return Err(Fail::of(format!(
            "Not a workbook 'office' reads: {}",
            text(&config.file)
        )));
    };
    Ok((book, doc))
}

async fn run(host: Host, config: Config) -> i32 {
    let out = Out {
        program: &config.name,
        host: &host,
        json: config.json,
    };
    let path = config.path.clone().unwrap_or_else(|| "/".to_string());
    match config.command.as_str() {
        "create" => create(&out, &config).await,
        "query" => {
            if path.trim().is_empty() {
                return out.fail(&Fail::coded(
                    "'query' requires a selector (e.g. paragraph, shape, row[Score>80])."
                        .to_string(),
                    "invalid_input",
                ));
            }
            let (mut book, doc) = match open_book(&host, &config).await {
                Ok(b) => b,
                Err(f) => return out.fail(&f),
            };
            let mut inputs = formula::InputCache::default();
            let scope = scope(&mut book, &doc, &path, out.json, &mut inputs).await;
            let status = match search(&scope, &path, config.find.as_deref()) {
                Ok((mut results, warnings)) => {
                    for note in scope.notes.borrow().iter() {
                        host.warn(format!("{note}\n").as_bytes());
                    }
                    if out.json {
                        hydrate(&doc, &scope, &mut results);
                        let w = (!warnings.is_empty()).then(|| {
                            Json::Arr(warnings.iter().map(query::Warning::json).collect())
                        });
                        out.data(matches(&results), w, true);
                    } else {
                        for w in &warnings {
                            host.warn(format!("{}\n", w.message).as_bytes());
                        }
                        if !results.is_empty() {
                            host.print(format!("{}\n", lines(&results)).as_bytes());
                        } else {
                            let file = text(&config.file);
                            let ext = file
                                .rsplit_once('.')
                                .map_or(String::new(), |(_, e)| e.to_ascii_lowercase());
                            host.warn(
                                format!(
                                    "No matches. Run '{} help {ext} query' for selector syntax.\n",
                                    config.name
                                )
                                .as_bytes(),
                            );
                        }
                    }
                    0
                }
                Err(f) => out.fail(&f),
            };
            scope.release(&mut book);
            inputs.release(&mut book);
            status
        }
        "get" => {
            let (mut book, doc) = match open_book(&host, &config).await {
                Ok(b) => b,
                Err(f) => return out.fail(&f),
            };
            let depth = config.depth.unwrap_or(1);
            if depth < 0 {
                return out.fail(&Fail::coded(
                    format!("Invalid --depth {depth}: must be >= 0."),
                    "invalid_value",
                ));
            }
            match fetch(&mut book, &doc, &path, (depth as usize).max(1)).await {
                Ok(mut node) => {
                    if depth == 0 {
                        node.children.clear();
                    }
                    if out.json {
                        out.data(matches(&[node]), None, true);
                    } else {
                        host.print(node.tree().as_bytes());
                    }
                    0
                }
                Err(f) => out.fail(&f),
            }
        }
        "set" | "remove" => {
            let Some(goal) = target(&path) else {
                return out.fail(&unsupported_path(&config.command, &path));
            };
            if config.command == "set" && config.props.is_empty() {
                return out.fail(&Fail::of(format!(
                    "No properties to set at {path}. Pass at least one --prop key=value."
                )));
            }
            let (mut book, doc) = match open_book(&host, &config).await {
                Ok(b) => b,
                Err(f) => return out.fail(&f),
            };
            let done = if config.command == "set" {
                set(&mut book, &doc, &goal, &path, &pairs(&config.props)).await
            } else {
                remove(&mut book, &doc, &goal, &path)
                    .await
                    .map_err(SetFail::Fail)
            };
            let (line, left) = match done {
                Ok(line) => (line, None),
                Err(SetFail::Partial {
                    message,
                    keys,
                    element,
                    valid,
                    ..
                }) => (message, Some((keys, element, valid))),
                Err(SetFail::Fail(f)) => return out.fail(&f),
                Err(SetFail::Unsupported {
                    keys,
                    element,
                    valid,
                }) => return out.unsupported(&path, &keys, element, valid),
            };
            if book.changed() {
                if let Some(reply) = book.save(&host, &config.absolute).await {
                    return out.fail(&Fail::of(text(&failure_text(&reply))));
                }
            }
            match left {
                Some((keys, element, valid)) => out.partly(&line, &keys, element, valid),
                None => out.done(&line),
            }
        }
        "add" => add_command(&out, &config, &path).await,
        "batch" => run_batch(&out, &config).await,
        other => out.fail(&Fail::of(format!("Unknown command: {other}"))),
    }
}

/// Why an `add` names no element to make, or where to put it twice.
fn add_usage(config: &Config) -> Option<Fail> {
    let placed = usize::from(config.index.is_some())
        + usize::from(config.after.is_some())
        + usize::from(config.before.is_some());
    if placed > 1 {
        let mut fail = Fail::coded(
            "--index, --after, and --before are mutually exclusive. Use only one.".to_string(),
            "invalid_argument",
        );
        fail.suggestion = Some(
            "Use --index for positional insert, or --after/--before for anchor-based insert."
                .to_string(),
        );
        return Some(fail);
    }
    let kind = config.kind.as_deref().unwrap_or_default();
    let from = config.from.as_deref().unwrap_or_default();
    if kind.is_empty() && from.is_empty() {
        let mut fail = Fail::coded(
            "Either --type or --from must be specified.".to_string(),
            "missing_argument",
        );
        fail.suggestion = Some(
            "Use --type to specify element type, or --from to copy an existing element."
                .to_string(),
        );
        fail.help = Some("add <file> <parent> --type <type> --prop src=<file>".into());
        return Some(fail);
    }
    if !from.is_empty() && !config.props.is_empty() {
        let mut fail = Fail::coded(
            "--prop cannot be combined with --from; use `set` on the copied path to modify properties.".to_string(),
            "invalid_argument",
        );
        fail.suggestion = Some(
            "Run `add --from` first, then `set <new-path> --prop k=v` on the result.".to_string(),
        );
        return Some(fail);
    }
    None
}

/// The line `add` prints once the element is made, a placed shape's
/// position, its advisories, and the props it did not read, which print as
/// unsupported and exit 2.
fn added(
    out: &Out<'_>,
    kind: &str,
    at: &str,
    unread: &[String],
    spatial: Option<&str>,
    advice: &[Advice],
) -> i32 {
    let message = format!("Added {} at {at}", kind.to_lowercase());
    if out.json {
        let data = match spatial {
            Some(line) => format!("{message}\n  {line}"),
            None => message.clone(),
        };
        let mut warnings: Vec<Json> = advice
            .iter()
            .map(|a| {
                let mut fields = vec![
                    ("message", Json::Str(a.message.clone())),
                    ("code", Json::Str(a.code.to_string())),
                ];
                if let Some(s) = &a.suggestion {
                    fields.push(("suggestion", Json::Str(s.clone())));
                }
                Json::obj(fields)
            })
            .collect();
        warnings.extend(unread.iter().map(|k| {
            Json::obj(vec![
                ("message", Json::Str(format!("Unsupported property: {k}"))),
                ("code", Json::Str("unsupported_property".to_string())),
            ])
        }));
        let mut env = vec![
            ("success", Json::Bool(true)),
            ("data", Json::Str(data.clone())),
            ("message", Json::Str(data)),
        ];
        if !warnings.is_empty() {
            env.push(("warnings", Json::Arr(warnings)));
        }
        out.host
            .print(format!("{}\n", Json::obj(env).pretty()).as_bytes());
    } else {
        out.host.print(format!("{message}\n").as_bytes());
        if let Some(line) = spatial {
            out.host.print(format!("  {line}\n").as_bytes());
        }
        for a in advice {
            out.host
                .warn(format!("  WARNING: {}\n", a.message).as_bytes());
        }
        if !unread.is_empty() {
            out.host.warn(
                format!(
                    "UNSUPPORTED props: {}. Run '{} help <format> <element>' to see valid props, or raw-set for raw XML.\n",
                    unread.join(", "), out.program
                )
                .as_bytes(),
            );
        }
    }
    i32::from(!unread.is_empty()) * 2
}

/// The element types `add` makes in a workbook, as OfficeCLI lists them.
const XLSX_TYPES: &str = "sheet, row, cell, col, namedrange, comment, validation, autofilter, cf, databar, colorscale, iconset, formulacf, cellis, ole, picture, shape, slicer, sparkline, table, chart, pivottable";

async fn add_cell(
    book: &mut Book<'_>,
    doc: &Doc,
    parent: &str,
    props: &[(String, String)],
) -> Result<(String, Vec<String>), Fail> {
    let (sheet, tail) = parent
        .trim_start_matches('/')
        .split_once('/')
        .unwrap_or((parent.trim_start_matches('/'), ""));
    let (_, entry) = resolve_sheet(doc, sheet, None)?;
    let row = tail
        .strip_prefix("row[")
        .and_then(|s| s.strip_suffix(']'))
        .and_then(|s| s.parse::<u32>().ok());
    let path_ref = cell_ref(tail).or_else(|| {
        tail.strip_prefix("cell[")
            .and_then(|s| s.strip_suffix(']'))
            .and_then(cell_ref)
    });
    if !tail.is_empty() && path_ref.is_none() && row.is_none() {
        return Err(Fail::of(format!("Invalid cell parent path: {parent}")));
    }
    let specified = props
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("ref"))
        .or_else(|| {
            props
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("address"))
        });
    let pos = if let Some((_, address)) = specified {
        cell_ref(address).ok_or_else(|| Fail::of(format!("Invalid cell reference: '{address}'")))?
    } else if let Some(pos) = path_ref {
        pos
    } else {
        let row = row.unwrap_or(1);
        if !(1..=1_048_576).contains(&row) {
            return Err(Fail::of(format!("Invalid row index: {row}")));
        }
        let grid = Grid::load(book, &entry.part).await;
        let occupied: std::collections::HashSet<u32> = grid
            .rows
            .iter()
            .find(|r| r.r == row)
            .into_iter()
            .flat_map(|r| r.cells.iter().map(|c| c.col))
            .collect();
        let col = (1..=16_384)
            .find(|col| !occupied.contains(col))
            .ok_or_else(|| Fail::of(format!("Row {row} is full")))?;
        (row, col)
    };
    let path = format!("/{}/{}{}", entry.name, col_name(pos.1), pos.0);
    let goal = Target::Cell(entry.name.clone(), pos);
    let mut applied = Vec::new();
    let mut unread = Vec::new();
    for (k, v) in props {
        let key = k.to_ascii_lowercase();
        if matches!(key.as_str(), "ref" | "address") {
            continue;
        }
        if CELL_PROPS.contains(&key.as_str()) {
            applied.push((k.clone(), v.clone()));
        } else {
            unread.push(k.clone());
        }
    }
    if applied.is_empty() {
        let xml = book
            .part(&entry.part)
            .await
            .ok_or_else(|| Fail::of("worksheet part missing".into()))?;
        if Grid::read(xml.clone()).find(pos.0, pos.1).is_none() {
            let mut edits = Edits::new();
            edits.entry(pos.0).or_default().insert(pos.1, Val::Blank);
            let changed = sheet::rewrite(&xml, edits, &mut None)
                .map_err(|_| Fail::of("worksheet has no sheetData".into()))?;
            book.put(&entry.part, changed.xml);
        }
        return Ok((path, unread));
    }
    match set(book, doc, &goal, &path, &applied).await {
        Err(SetFail::Fail(f)) => return Err(f),
        Err(_) => return Err(Fail::of(format!("Could not add cell at {path}"))),
        Ok(_) => {}
    }
    Ok((path, unread))
}

/// Append a row and fill the columns named by c1, c2, etc.
async fn append_row(
    book: &mut Book<'_>,
    doc: &Doc,
    parent: &str,
    props: &[(String, String)],
    positioned: bool,
) -> Result<(String, Vec<String>), Fail> {
    if positioned {
        return Err(Fail::of(
            "Positional row insertion is unavailable. Append a row using its sheet path.".into(),
        ));
    }
    let (_, entry) = resolve_sheet(doc, parent.trim_start_matches('/'), None)?;
    let xml = book
        .part(&entry.part)
        .await
        .ok_or_else(|| Fail::of("worksheet part missing".into()))?;
    let grid = Grid::read(xml.clone());
    let row = grid
        .rows
        .iter()
        .map(|r| r.r)
        .max()
        .unwrap_or(0)
        .checked_add(1)
        .filter(|r| *r <= 1_048_576)
        .ok_or_else(|| Fail::of("Worksheet row limit exceeded".into()))?;
    let cols = match props.iter().rev().find(|(k, _)| k.eq_ignore_ascii_case("cols")) {
        Some((_, value)) => value.parse::<u32>().ok().filter(|n| (1..=16_384).contains(n))
            .ok_or_else(|| Fail::of(format!("Invalid 'cols' value: '{value}'. Expected a positive integer (number of columns to create).")))?,
        None => 0,
    };
    let mut edits = Edits::new();
    let cells = edits.entry(row).or_default();
    let mut unread = Vec::new();
    for (key, value) in props {
        let key_lower = key.to_ascii_lowercase();
        if key_lower == "cols" {
            continue;
        }
        if let Some(col) = key_lower
            .strip_prefix('c')
            .and_then(|c| c.parse::<u32>().ok())
            .filter(|c| (1..=cols).contains(c))
        {
            if let Some(fault) = cell_text_fault(value, &format!("{}{row}", col_name(col))) {
                return Err(Fail::of(fault));
            }
            cells.insert(col, Val::Str(value.clone()));
        } else {
            unread.push(key.clone());
        }
    }
    let changed = sheet::rewrite(&xml, edits, &mut None)
        .map_err(|_| Fail::of("worksheet has no sheetData".into()))?;
    book.put(&entry.part, changed.xml);
    Ok((format!("/{}/row[{row}]", entry.name), unread))
}

async fn add_command(out: &Out<'_>, config: &Config, parent: &str) -> i32 {
    if let Some(fail) = add_usage(config) {
        return out.fail(&fail);
    }
    if config.from.as_deref().is_some_and(|f| !f.is_empty()) {
        return out.fail(&Fail::of(
            "add --from on .xlsx is not available yet".to_string(),
        ));
    }
    let kind = config.kind.clone().unwrap_or_default();
    let lower = kind.to_ascii_lowercase();
    let foreign = match lower.as_str() {
        "slide" | "slidemaster" | "slidelayout" | "notes" => Some("pptx"),
        "paragraph" | "p" | "field" => Some("docx/pptx"),
        "section" | "header" | "footer" => Some("docx"),
        _ => None,
    };
    if let Some(format) = foreign {
        return out.fail(&Fail::of(format!(
            "Invalid element type '{kind}' for xlsx files (belongs to {format}). Valid values: {XLSX_TYPES}."
        )));
    }
    let (mut book, doc) = match open_book(out.host, config).await {
        Ok(b) => b,
        Err(f) => return out.fail(&f),
    };
    let props = pairs(&config.props);
    let done = match lower.as_str() {
        "sheet" => workbook::add(&mut book, &doc, parent, &props).await,
        "row" => {
            append_row(
                &mut book,
                &doc,
                parent,
                &props,
                config.index.is_some() || config.before.is_some() || config.after.is_some(),
            )
            .await
        }
        "cell" => add_cell(&mut book, &doc, parent, &props).await,
        t if XLSX_TYPES.split(", ").any(|v| v == t) => Err(Fail::of(format!(
            "add --type {kind} on .xlsx is not available yet"
        ))),
        _ => {
            let name = parent
                .trim_start_matches('/')
                .split('/')
                .next()
                .unwrap_or("");
            Err(Fail::of(format!("Sheet not found: {name}")))
        }
    };
    let (at, unread) = match done {
        Ok(d) => d,
        Err(f) => return out.fail(&f),
    };
    if let Some(reply) = book.save(out.host, &config.absolute).await {
        return out.fail(&Fail::of(text(&failure_text(&reply))));
    }
    added(out, &kind, &at, &unread, None, &[])
}

/// `--prop` values as key and value pairs, a bare key taking an empty
/// value; a `text`, `value` or `cN` value has its `\n`, `\t`, `\r`,
/// `\v` and `\\` escapes resolved, as OfficeCLI reads them.
fn pairs(props: &[String]) -> Vec<(String, String)> {
    props
        .iter()
        .map(|p| match p.split_once('=') {
            Some((k, v)) => {
                let key = k.trim().to_string();
                let cell = key.len() >= 2
                    && key.starts_with(['c', 'C'])
                    && key[1..].bytes().all(|b| b.is_ascii_digit());
                let escaped =
                    key.eq_ignore_ascii_case("text") || key.eq_ignore_ascii_case("value") || cell;
                (
                    key,
                    if escaped {
                        resolve_escapes(v)
                    } else {
                        v.to_string()
                    },
                )
            }
            None => (p.trim().to_string(), String::new()),
        })
        .collect()
}

/// `\n`, `\t`, `\r`, `\v` and `\\` in `value` as the characters they
/// stand for; any other backslash stays.
fn resolve_escapes(value: &str) -> String {
    if !value.contains('\\') {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        let mapped = match chars.peek() {
            Some('\\') => Some('\\'),
            Some('n') => Some('\n'),
            Some('t') => Some('\t'),
            Some('r') => Some('\r'),
            Some('v') => Some('\u{0B}'),
            _ => None,
        };
        match mapped {
            Some(m) => {
                out.push(m);
                chars.next();
            }
            None => out.push('\\'),
        }
    }
    out
}

async fn create(out: &Out<'_>, config: &Config) -> i32 {
    let file = text(&config.file);
    let lower = file.to_ascii_lowercase();
    let make: fn(&str) -> blank::Parts = if lower.ends_with(".xlsx") {
        blank::workbook_parts
    } else if lower.ends_with(".docx") {
        blank::document_parts
    } else if lower.ends_with(".pptx") {
        blank::deck_parts
    } else {
        let ext = file
            .rsplit_once('.')
            .map_or(String::new(), |(_, e)| format!(".{e}"));
        return out.fail(&Fail::of(format!("Unsupported file type: {ext}. Supported: .docx, .xlsx, .pptx, or any extension served by an installed format-handler plugin that implements `create`.")));
    };
    if !config.force && out.host.stat(&config.absolute).await.is_some() {
        let mut fail = Fail::coded(
            format!("File already exists: {file}. Use --force to overwrite."),
            "file_exists",
        );
        fail.suggestion = Some("Add --force flag or remove the file first.".to_string());
        return out.fail(&fail);
    }
    let now = blank::now(out.host).await;
    if let Some(reply) = write_out(
        out.host,
        &config.absolute,
        vec![Piece::Made(package(&make(&now)))],
        WriteMode::Replace,
    )
    .await
    {
        return out.fail(&Fail::of(text(&failure_text(&reply))));
    }
    let status = out.done(&format!(
        "Created: {}",
        if out.json {
            text(&config.absolute)
        } else {
            file
        }
    ));
    if lower.ends_with(".pptx") && !out.json {
        out.host
            .print(b"  totalSlides: 0\n  slideWidth: 960pt\n  slideHeight: 540pt\n");
    }
    status
}
const STYLES_TYPE: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml";

/// The styles part of a blank workbook: one font, fill pair, border and
/// cell format.
fn default_styles() -> String {
    format!(
        "{HEAD}<styleSheet xmlns=\"{MAIN}\"><fonts count=\"1\"><font><sz val=\"11\"/><name val=\"Calibri\"/></font></fonts><fills count=\"2\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill></fills><borders count=\"1\"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs><cellXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/></cellXfs><cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles></styleSheet>"
    )
}

/// The sheet a typed name stands for: by name without case, or
/// `sheet[N]` / `sheet[last()]` by position.
fn resolve_sheet<'d>(
    doc: &'d Doc,
    name: &str,
    cell: Option<(u32, u32)>,
) -> Result<(usize, &'d read::Entry), Fail> {
    let lower = name.to_ascii_lowercase();
    if let Some(n) = lower
        .strip_prefix("sheet[")
        .and_then(|t| t.strip_suffix(']'))
    {
        let index = if n == "last()" {
            doc.sheets.len()
        } else {
            n.parse().unwrap_or(0)
        };
        if let Some(entry) = index.checked_sub(1).and_then(|i| doc.sheets.get(i)) {
            return Ok((index - 1, entry));
        }
    }
    doc.sheet(name)
        .ok_or_else(|| Fail::of(doc.missing(name, cell)))
}

/// The node a path names, children `depth` levels down.
async fn fetch(book: &mut Book<'_>, doc: &Doc, path: &str, depth: usize) -> Result<Node, Fail> {
    let Some(goal) = target(path) else {
        let tail = path
            .trim_start_matches('/')
            .split_once('/')
            .map_or(path, |(_, t)| t);
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Fail::of(format!(
                "Invalid cell reference: '{tail}'. Expected format like 'A1', 'B2'."
            )));
        }
        if tail
            .split_once('/')
            .is_some_and(|(head, _)| cell_ref(head).is_some())
        {
            return Err(Fail::of(format!(
                "Invalid cell reference: '{tail}'. Expected format like 'A1', 'B2', 'XFD1048576'."
            )));
        }
        return Err(Fail::of(format!("Element not found: {tail}")));
    };
    if goal == Target::Workbook {
        return Ok(workbook_node(doc, book, depth).await);
    }
    let typed = goal.sheet().unwrap_or_default().to_string();
    let (index, entry) = resolve_sheet(doc, &typed, goal.cell())?;
    let shown = if typed.to_ascii_lowercase().starts_with("sheet[") {
        entry.name.clone()
    } else {
        typed.clone()
    };
    if let Target::Comment(_, n) = goal {
        let list = sheet_comments(book, &entry.part).await;
        if list.is_empty() {
            return Err(Fail::of(format!(
                "comment[{n}] not found (sheet has no comments)"
            )));
        }
        let comment = n
            .checked_sub(1)
            .and_then(|i| list.get(i))
            .ok_or_else(|| Fail::of(format!("comment[{n}] not found")))?;
        return Ok(comment_node(&shown, comment, n));
    }
    let mut grid = Grid::load(book, &entry.part).await;
    let preview_cell = match &goal {
        Target::Cell(_, at) | Target::Run(_, at, _) => Some(*at),
        _ => None,
    };
    let mut inputs = formula::InputCache::default();
    grid.calculate(doc, book, index, preview_cell, &mut inputs)
        .await;
    inputs.release(book);
    Ok(match goal {
        Target::Workbook => unreachable!("the workbook is answered above"),
        Target::Sheet(_) => doc.sheet_node(&grid, index, &format!("/{shown}"), depth),
        Target::Cell(_, (r, c)) => match grid.find(r, c) {
            Some(cell) => doc.cell_node(&grid, &shown, cell, depth),
            None => doc.empty_cell(&grid, &shown, r, c),
        },
        Target::Range(_, a, b) => doc.range_node(&grid, &shown, a, b),
        Target::Row(_, at) => {
            let index = at.unwrap_or_else(|| grid.rows.iter().map(|r| r.r).max().unwrap_or(0));
            if at.is_none() && index == 0 {
                let mut node = Node::new(format!("/{shown}/row[last()]"), "row");
                node.text = Some("(empty)".to_string());
                return Ok(node);
            }
            doc.row_node(
                &grid,
                &shown,
                &format!("/{shown}/row[{index}]"),
                index,
                depth,
            )
        }
        Target::Comment(..) => unreachable!("comment lookup is answered before reading cells"),
        Target::Run(_, (r, c), n) => {
            let at = format!("{}{r}", col_name(c));
            let cell = grid
                .find(r, c)
                .ok_or_else(|| Fail::of(format!("Cell {at} not found")))?;
            let Some(count) = doc.runs_of(cell) else {
                return Err(Fail::of(format!("Cell {at} is not a rich text cell")));
            };
            let node = doc.cell_node(&grid, &shown, cell, 1);
            node.children
                .into_iter()
                .nth(n.wrapping_sub(1))
                .ok_or_else(|| Fail::of(format!("Run index {n} out of range (1-{count})")))?
        }
    })
}

async fn workbook_node(doc: &Doc, book: &mut Book<'_>, depth: usize) -> Node {
    let mut node = doc.workbook_properties(book).await;
    let mut inputs = formula::InputCache::default();
    for (index, entry) in doc.sheets.iter().enumerate() {
        let mut grid = Grid::load(book, &entry.part).await;
        if depth > 1 {
            grid.calculate(doc, book, index, None, &mut inputs).await;
        }
        let mut sheet = Node::new(format!("/{}", entry.name), "sheet");
        sheet.preview = Some(entry.name.clone());
        sheet.child_count = grid.distinct_rows() + grid.charts;
        if depth > 1 {
            sheet.children = doc.listing(&grid, &entry.name, depth - 1);
            sheet.child_count = sheet.children.len();
        }
        node.children.push(sheet);
    }
    inputs.release(book);
    node.child_count = node.children.len();
    node
}

async fn sheet_comments(book: &mut Book<'_>, part: &str) -> Vec<read::Comment> {
    match related(book, part, "/comments").await {
        Some(p) => comments(&book.part(&p).await.unwrap_or_default()),
        None => Vec::new(),
    }
}

/// Every sheet read for a query.
async fn scope<'d>(
    book: &mut Book<'_>,
    doc: &'d Doc,
    selector: &str,
    hydrate: bool,
    inputs: &mut formula::InputCache,
) -> Scope<'d> {
    let mut grids = Vec::new();
    let mut notes = Vec::new();
    let mut tables = Vec::new();
    let mut sheet_counts = Vec::new();
    let comments_only = query::only_elements(selector, &["comment", "note"]);
    let just_counts = !hydrate && query::only_elements(selector, &["sheet", "comment", "note"]);
    for (index, entry) in doc.sheets.iter().enumerate() {
        notes.push(sheet_comments(book, &entry.part).await);
        if comments_only {
            sheet_counts.push(0);
            grids.push(Grid::default());
            tables.push(Vec::new());
            continue;
        }
        let mut grid = Grid::load_retained(book, &entry.part).await;
        sheet_counts.push(grid.rows.len() + grid.charts);
        if just_counts {
            book.held -= grid.retained_parse;
            grids.push(Grid::default());
            tables.push(Vec::new());
            continue;
        }
        grid.calculate(doc, book, index, None, inputs).await;
        grids.push(grid);
        tables.push(read::tables(book, &entry.part).await);
    }
    Scope {
        doc,
        grids,
        sheet_counts,
        comments: notes,
        tables,
        notes: Default::default(),
    }
}

impl Scope<'_> {
    fn release(self, book: &mut Book<'_>) {
        book.held -= self
            .grids
            .iter()
            .map(|grid| grid.retained_parse)
            .sum::<u64>();
    }
}

/// A query's matches, narrowed by `--find`.
fn search(
    scope: &Scope<'_>,
    selector: &str,
    find: Option<&str>,
) -> Result<(Vec<Node>, Vec<query::Warning>), Fail> {
    let (mut results, warnings) = scope.filter(selector)?;
    if let Some(f) = find.filter(|f| !f.is_empty()) {
        let mut kept = Vec::new();
        for n in results {
            if let Some(t) = &n.text {
                if query::text_matches(t, f)? {
                    kept.push(n);
                }
            }
        }
        results = kept;
    }
    Ok((results, warnings))
}

/// Each match that counts children it does not list given them, as the
/// JSON form lists them.
fn hydrate(doc: &Doc, scope: &Scope<'_>, results: &mut [Node]) {
    for n in results
        .iter_mut()
        .filter(|n| n.child_count > 0 && n.children.is_empty())
    {
        let Some(goal) = target(&n.path) else {
            continue;
        };
        let Some((index, _)) = goal.sheet().and_then(|s| doc.sheet(s)) else {
            continue;
        };
        let grid = &scope.grids[index];
        let name = goal.sheet().unwrap_or_default().to_string();
        n.children = match goal {
            Target::Sheet(_) => doc.listing(grid, &name, 1),
            Target::Row(_, Some(r)) => doc.row_node(grid, &name, &n.path, r, 1).children,
            _ => continue,
        };
    }
}

/// A number as the text office stores, or None when `value` is not one.
fn number(value: &str) -> Option<String> {
    let v = value.trim();
    let ok = !v.is_empty()
        && v.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'-' | b'+' | b'.' | b'e' | b'E'));
    let n: f64 = v.parse().ok().filter(|n: &f64| ok && n.is_finite())?;
    Some(if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    })
}

async fn styles_of(book: &mut Book<'_>, wb_part: &str) -> Option<(String, Styles)> {
    let part = related(book, wb_part, "/styles").await?;
    let xml = book.part(&part).await?;
    Some((part, Styles::new(xml)))
}

/// The workbook's styles, or a blank workbook's added to the package when
/// it has none, as OfficeCLI adds a stylesheet before it formats a cell.
async fn styles_or_new(book: &mut Book<'_>, wb_part: &str) -> Option<(String, Styles)> {
    if let Some(found) = styles_of(book, wb_part).await {
        return Some(found);
    }
    let part = book::resolve(wb_part, "styles.xml");
    if book.size(&part).is_some() {
        return None;
    }
    let rels_part = rels_of(wb_part);
    let rels = book.part(&rels_part).await?;
    let types = book.part("[Content_Types].xml").await?;
    let ids: Vec<String> = relationships(&rels, wb_part)
        .into_iter()
        .map(|(id, _, _)| id)
        .collect();
    let id = (1..)
        .map(|n| format!("rId{n}"))
        .find(|id| !ids.contains(id))?;
    let rel = format!("Id=\"{id}\" Type=\"{REL}/styles\" Target=\"styles.xml\"");
    let kind = format!("PartName=\"/{part}\" ContentType=\"{STYLES_TYPE}\"");
    let rels = before_end(&rels, "Relationships", "Relationship", &rel)?;
    let types = before_end(&types, "Types", "Override", &kind)?;
    let xml = default_styles().into_bytes();
    book.put(&part, xml.clone());
    book.put(&rels_part, rels);
    book.put("[Content_Types].xml", types);
    Some((part, Styles::new(xml)))
}

/// Why a cell cannot hold `value`, in OfficeCLI's words: past Excel's
/// length limit, or holding a character XML cannot carry.
fn cell_text_fault(value: &str, at: &str) -> Option<String> {
    let length = value.encode_utf16().count();
    if length > 32_767 {
        return Some(format!(
            "Cell value at {at} exceeds Excel's 32767-character limit (got {length})"
        ));
    }
    let mut position = 0;
    for c in value.chars() {
        let code = c as u32;
        if code < 0x20 && !matches!(c, '\t' | '\n' | '\r') {
            return Some(format!(
                "cell value at {at} contains XML-illegal control character U+{code:04X} at position {position}. Allowed control chars: \\t, \\n, \\r."
            ));
        }
        if matches!(c, '\u{FFFE}' | '\u{FFFF}') {
            return Some(format!(
                "cell value at {at} contains the XML-illegal noncharacter U+{code:04X} at position {position}."
            ));
        }
        position += c.len_utf16();
    }
    None
}

const CELL_PROPS: &[&str] = &[
    "value",
    "formula",
    "type",
    "clear",
    "numberformat",
    "numfmt",
    "format",
];
const SHEET_PROPS: &[&str] = &["hidden", "name"];

/// The line office prints once the change is saved, or why nothing
/// changed.
async fn set(
    book: &mut Book<'_>,
    doc: &Doc,
    goal: &Target,
    path: &str,
    pairs: &[(String, String)],
) -> Result<String, SetFail> {
    let (valid, element) = match goal {
        Target::Cell(..) => (CELL_PROPS, "cell"),
        Target::Sheet(_) => (SHEET_PROPS, "sheet"),
        _ => return Err(Fail::of(format!("Unsupported path: {path}")).into()),
    };
    let keys: Vec<String> = pairs
        .iter()
        .map(|(k, _)| k.clone())
        .filter(|k| !valid.contains(&k.to_ascii_lowercase().as_str()))
        .collect();
    if !keys.is_empty() {
        return Err(SetFail::Unsupported {
            keys,
            element,
            valid,
        });
    }
    let get = |key: &str| {
        pairs
            .iter()
            .rev()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.clone())
    };
    let shown: Vec<String> = pairs.iter().map(|(k, v)| format!("{k}={v}")).collect();
    match goal {
        Target::Sheet(name) => {
            let (_, entry) = resolve_sheet(doc, name, None)?;
            let mut current = entry.name.clone();
            if let Some(new) = get("name") {
                workbook::rename(book, doc, entry, &new).await?;
                current = new;
            }
            if get("hidden").is_none() {
                return Ok(format!("Updated {path}: {}", shown.join(", ")));
            }
            let hide = matches!(
                get("hidden")
                    .unwrap_or_default()
                    .to_ascii_lowercase()
                    .as_str(),
                "true" | "1" | "yes"
            );
            if hide
                && !doc
                    .sheets
                    .iter()
                    .any(|s| s.name != entry.name && !s.hidden())
            {
                return Err(Fail::of(format!("Cannot hide sheet '{}': a workbook must keep at least one visible sheet, or Excel refuses to open the file. Unhide another sheet first.", entry.name)).into());
            }
            let Some(xml) = book.part(&doc.wb_part).await else {
                return Err(Fail::of("workbook part missing".to_string()).into());
            };
            let mut out = Vec::with_capacity(xml.len());
            let mut last = 0;
            for tag in tags(&xml) {
                if tag.kind != Kind::End
                    && tag.is("sheet")
                    && tag.attr("name").as_deref() == Some(current.as_str())
                {
                    out.extend_from_slice(&xml[last..tag.start]);
                    out.extend(retag(
                        &tag,
                        &[("state", hide.then_some("hidden"))],
                        tag.kind,
                    ));
                    last = tag.end;
                }
            }
            out.extend_from_slice(&xml[last..]);
            book.put(&doc.wb_part, out);
            Ok(format!("Updated {path}: {}", shown.join(", ")))
        }
        Target::Cell(name, (row, col)) => {
            let (_, entry) = resolve_sheet(doc, name, Some((*row, *col)))?;
            let at = format!("{}{row}", col_name(*col));
            if let Some(fault) = get("value").and_then(|v| cell_text_fault(&v, &at)) {
                return Err(Fail::of(fault).into());
            }
            let kind = get("type").map(|t| t.to_ascii_lowercase());
            let format = pairs
                .iter()
                .rev()
                .find(|(key, _)| {
                    matches!(
                        key.to_ascii_lowercase().as_str(),
                        "numberformat" | "numfmt" | "format"
                    )
                })
                .map(|(_, code)| code.clone());
            if let Some(fault) = format
                .as_deref()
                .and_then(|code| cell_text_fault(code, &at))
            {
                return Err(Fail::of(fault).into());
            }
            let clear = get("clear").is_some_and(|value| {
                matches!(value.to_ascii_lowercase().as_str(), "true" | "1" | "yes")
            });
            let val = match (get("formula"), get("value")) {
                (Some(f), _) => Val::Formula(f.trim_start_matches('=').to_string()),
                (None, Some(v)) if v.is_empty() => Val::Clear,
                (None, Some(v)) => match kind.as_deref() {
                    Some("string") => Val::Str(v),
                    Some("number") => match number(&v) {
                        Some(n) => Val::Num(n),
                        None => {
                            return Err(Fail::of(format!("Invalid number for {path}: {v}")).into());
                        }
                    },
                    _ => number(&v)
                        .map(Val::Num)
                        .or_else(|| date_serial(&v, doc.date1904).map(Val::Date))
                        .unwrap_or(Val::Str(v)),
                },
                (None, None) if clear => Val::Clear,
                (None, None) if format.is_some() => Val::Format(format.clone().unwrap_or_default()),
                (None, None) => {
                    return Err(Fail::of(format!(
                        "No properties to set at {path}. Pass at least one --prop key=value."
                    ))
                    .into());
                }
            };
            let style_only = matches!(val, Val::Format(_));
            let mut styles = if format.is_some() || matches!(val, Val::Date(_)) {
                Some(
                    styles_or_new(book, &doc.wb_part)
                        .await
                        .ok_or_else(|| Fail::of("workbook styles are unavailable".to_string()))?
                        .1,
                )
            } else {
                None
            };
            let Some(xml) = book.part(&entry.part).await else {
                return Err(Fail::of("worksheet part missing".to_string()).into());
            };
            let mut edits = Edits::new();
            edits.entry(*row).or_default().insert(*col, val);
            let rewritten = match sheet::rewrite(&xml, edits, &mut styles) {
                Ok(r) => r,
                Err(Refused::Shared(cell)) => return Err(Fail::of(format!("{cell} is the master of a shared formula that other cells use, which 'office' here does not rewrite")).into()),
                Err(Refused::NoSheetData) => return Err(Fail::of("worksheet has no sheetData".to_string()).into()),
            };
            let formatted = match &format {
                Some(code) if !style_only => {
                    let mut edits = Edits::new();
                    edits
                        .entry(*row)
                        .or_default()
                        .insert(*col, Val::Format(code.clone()));
                    sheet::rewrite(&rewritten.xml, edits, &mut styles)
                        .map_err(|_| Fail::of("worksheet has no sheetData".to_string()))?
                        .xml
                }
                _ => rewritten.xml,
            };
            book.put(&entry.part, formatted);
            if let Some(st) = styles.filter(|s| s.dirty) {
                if let Some((part, _)) = styles_of(book, &doc.wb_part).await {
                    book.put(&part, st.xml);
                }
            }
            if rewritten.formula_replaced {
                drop_calc_chain(book, &doc.wb_part).await;
            }
            if get("formula").is_some() {
                full_calc_on_load(book, &doc.wb_part).await;
            }
            let applied = match kind.as_deref() {
                Some("string") => " (applied: type=String)",
                Some("number") => " (applied: type=Number)",
                _ => "",
            };
            Ok(format!("Updated {path}: {}{applied}", shown.join(", ")))
        }
        _ => Err(Fail::of(format!("Unsupported path: {path}")).into()),
    }
}

/// The workbook set to recalculate when opened, as a formula was written
/// without a computed value: `calcPr` added in schema order when absent.
async fn full_calc_on_load(book: &mut Book<'_>, wb_part: &str) {
    let Some(xml) = book.part(wb_part).await else {
        return;
    };
    let calc = tags(&xml).find(|t| t.kind != Kind::End && t.is("calcPr"));
    let updated = match calc {
        Some(tag) => {
            if tag.attr("fullCalcOnLoad").as_deref() == Some("1") {
                return;
            }
            [
                &xml[..tag.start],
                &retag(&tag, &[("fullCalcOnLoad", Some("1"))], tag.kind)[..],
                &xml[tag.end..],
            ]
            .concat()
        }
        None => {
            let anchor = tags(&xml).find(|t| {
                t.kind != Kind::End
                    && (t.is("oleSize") || t.is("customWorkbookViews") || t.is("pivotCaches"))
            });
            match anchor {
                Some(tag) => {
                    let prefix = String::from_utf8_lossy(tag.prefix()).into_owned();
                    let entry = format!("<{prefix}calcPr fullCalcOnLoad=\"1\"/>");
                    [&xml[..tag.start], entry.as_bytes(), &xml[tag.start..]].concat()
                }
                None => match before_end(&xml, "workbook", "calcPr", "fullCalcOnLoad=\"1\"") {
                    Some(done) => done,
                    None => return,
                },
            }
        }
    };
    book.put(wb_part, updated);
}

/// The calculation chain dropped, as a formula it lists was overwritten;
/// Excel rebuilds it on open.
async fn drop_calc_chain(book: &mut Book<'_>, wb_part: &str) {
    let Some(chain) = related(book, wb_part, "/calcChain").await else {
        return;
    };
    let rels = rels_of(wb_part);
    if let Some(xml) = book.part(&rels).await {
        let id = relationships(&xml, wb_part)
            .into_iter()
            .find(|(_, k, _)| k.ends_with("/calcChain"))
            .map(|(id, _, _)| id);
        if let Some(id) = id {
            book.put(
                &rels,
                strip(&xml, "Relationship", |t| {
                    t.attr("Id").as_deref() == Some(id.as_str())
                }),
            );
        }
    }
    if let Some(types) = book.part("[Content_Types].xml").await {
        let name = format!("/{chain}");
        book.put(
            "[Content_Types].xml",
            strip(&types, "Override", |t| {
                t.attr("PartName")
                    .is_some_and(|p| p.eq_ignore_ascii_case(&name))
            }),
        );
    }
    book.drop_part(&chain);
}

async fn remove(book: &mut Book<'_>, doc: &Doc, goal: &Target, path: &str) -> Result<String, Fail> {
    if let Target::Sheet(name) = goal {
        let (_, entry) = resolve_sheet(doc, name, None)?;
        workbook::remove(book, doc, entry).await?;
        return Ok(format!("Removed {path}"));
    }
    let Target::Comment(name, index) = goal else {
        return Err(Fail::of(format!("Unsupported path: {path}")));
    };
    let (_, entry) = resolve_sheet(doc, name, None)?;
    let part = related(book, &entry.part, "/comments").await;
    let xml = match &part {
        Some(p) => book.part(p).await.unwrap_or_default(),
        None => Vec::new(),
    };
    let all = notes(&xml);
    if all.is_empty() {
        return Err(Fail::of("No comments found in sheet".to_string()));
    }
    let note = index
        .checked_sub(1)
        .and_then(|i| all.get(i))
        .ok_or_else(|| {
            Fail::of(format!(
                "Comment index {index} out of range (1..{})",
                all.len()
            ))
        })?;
    let cell = note.cell.clone();
    let rest = [&xml[..note.span.0], &xml[note.span.1..]].concat();
    if let Some(p) = &part {
        book.put(p, rest);
    }
    if let (Some(vml), Some(at)) = (
        related(book, &entry.part, "/vmlDrawing").await,
        cell_ref(&cell),
    ) {
        if let Some(data) = book.part(&vml).await {
            let trimmed = without_shape(&data, at);
            if trimmed != data {
                book.put(&vml, trimmed);
            }
        }
    }
    if let Some(threaded) = related(book, &entry.part, "/threadedComment").await {
        if let Some(data) = book.part(&threaded).await {
            let trimmed = without_refs(&data, "threadedComment", &cell);
            if trimmed != data {
                book.put(&threaded, trimmed);
            }
        }
    }
    Ok(format!("Removed {path}"))
}

const VERBS: [&str; 14] = [
    "meta", "get", "query", "set", "add", "import", "remove", "move", "swap", "view", "raw",
    "raw-set", "add-part", "validate",
];

/// One batch item against the open workbook.
async fn run_item(
    book: &mut Book<'_>,
    item: &Item,
    out: &Out<'_>,
    notes: &mut Vec<String>,
) -> Result<Output, (String, Option<&'static str>)> {
    let fail = |f: Fail| (f.message, f.code);
    let verb = item.command.to_ascii_lowercase();
    let Some(doc) = Doc::load(book).await else {
        return Err(("Not a workbook 'office' reads".to_string(), None));
    };
    match verb.as_str() {
        "meta" => Ok(Output::Text("meta".to_string())),
        "get" => {
            let path = item.path.clone().unwrap_or_else(|| "/".to_string());
            let depth = item.depth.unwrap_or(1).max(0) as usize;
            let node = fetch(book, &doc, &path, depth).await.map_err(fail)?;
            Ok(if out.json {
                Output::Data(matches(&[node]))
            } else {
                Output::Text(node.tree())
            })
        }
        "query" => {
            let selector = item
                .selector
                .clone()
                .or_else(|| item.path.clone())
                .unwrap_or_default();
            if selector.is_empty() {
                return Err(("'query' command requires 'selector' field. Example: {\"command\": \"query\", \"selector\": \"row[Score>80]\"}".to_string(), None));
            }
            let mut inputs = formula::InputCache::default();
            let scope = scope(book, &doc, &selector, false, &mut inputs).await;
            let result = search(&scope, &selector, item.text.as_deref())
                .map(|(results, warnings)| {
                    notes.extend(scope.notes.borrow().iter().cloned());
                    notes.extend(warnings.into_iter().map(|w| w.message));
                    if out.json {
                        Output::Data(matches(&results))
                    } else {
                        Output::Text(lines(&results))
                    }
                })
                .map_err(fail);
            scope.release(book);
            inputs.release(book);
            result
        }
        "set" => {
            let Some(path) = item.path.clone().filter(|p| !p.is_empty()) else {
                return Err(("'set' command requires 'path' field. Example: {\"command\": \"set\", \"path\": \"/slide[1]\", \"props\": {\"bold\": \"true\"}}".to_string(), None));
            };
            let pairs = item.props.clone().unwrap_or_default();
            if pairs.is_empty() {
                return Err(("'set' command requires 'props' field with at least one key=value. Got empty/missing props.".to_string(), None));
            }
            let Some(goal) = target(&path) else {
                return Err((format!("Unsupported path: {path}"), None));
            };
            match set(book, &doc, &goal, &path, &pairs).await {
                Ok(line) => Ok(Output::Text(
                    line.replace(" (applied: type=String)", "")
                        .replace(" (applied: type=Number)", ""),
                )),
                Err(SetFail::Partial {
                    message,
                    keys,
                    element,
                    valid,
                    ..
                }) => Ok(Output::Text(format!(
                    "{message}\n{}",
                    unsupported_text(&keys, element, valid, out.program)
                ))),
                Err(SetFail::Fail(f)) => Err(fail(f)),
                Err(SetFail::Unsupported {
                    keys,
                    element,
                    valid,
                }) => Err((unsupported_text(&keys, element, valid, out.program), None)),
            }
        }
        "remove" => {
            let Some(path) = item.path.clone().filter(|p| !p.is_empty()) else {
                return Err(("'remove' command requires 'path' field. Example: {\"command\": \"remove\", \"path\": \"/slide[1]/shape[2]\"}".to_string(), None));
            };
            let Some(goal) = target(&path) else {
                return Err(fail(unsupported_path("remove", &path)));
            };
            remove(book, &doc, &goal, &path)
                .await
                .map(Output::Text)
                .map_err(fail)
        }
        "add" => {
            let Some(parent) = item
                .field("parent")
                .or_else(|| item.path.clone())
                .filter(|p| !p.is_empty())
            else {
                return Err(("'add' command requires 'parent' field. Example: {\"command\": \"add\", \"parent\": \"/slide[1]\", \"type\": \"shape\", \"props\": {\"text\": \"Hello\"}}".to_string(), None));
            };
            let kind = item.field("type").unwrap_or_default();
            if kind.is_empty() && item.field("from").is_none_or(|f| f.is_empty()) {
                return Err(("'add' command requires 'type' or 'from' field. Example: {\"command\": \"add\", \"parent\": \"/\", \"type\": \"slide\"}".to_string(), None));
            }
            let props = item.props.clone().unwrap_or_default();
            let (at, unread) = match kind.to_ascii_lowercase().as_str() {
                "cell" => add_cell(book, &doc, &parent, &props).await,
                "row" => {
                    append_row(
                        book,
                        &doc,
                        &parent,
                        &props,
                        ["index", "before", "after"]
                            .iter()
                            .any(|key| item.field(key).is_some()),
                    )
                    .await
                }
                "sheet" => workbook::add(book, &doc, &parent, &props).await,
                _ => {
                    return Err((
                        format!("add --type {kind} on .xlsx is not available yet"),
                        None,
                    ));
                }
            }
            .map_err(fail)?;
            let mut message = format!("Added {kind} at {at}");
            if !unread.is_empty() {
                message.push_str(&format!(
                    "\nWARNING: UNSUPPORTED props: {}. Run '{} help <format> <element>' to see valid props, or raw-set for raw XML.",
                    unread.join(", "), out.program
                ));
            }
            Ok(Output::Text(message))
        }
        v if VERBS.contains(&v) => Err((
            format!(
                "Command '{}' is not supported here. Supported commands: meta, get, query, set, add, remove.",
                item.command
            ),
            None,
        )),
        _ => Err((
            format!(
                "Unknown command: '{}'. Valid commands: {}. Run `help batch` for the JSON item schema.",
                item.command,
                VERBS.join(", ")
            ),
            None,
        )),
    }
}

/// The batch's JSON as `--commands` gives it, or `--input` names, or
/// stdin holds.
async fn batch_source(host: &Host, config: &Config) -> Result<String, Fail> {
    if config.commands.is_some() && config.input.is_some() {
        return Err(Fail::of(
            "batch: --commands and --input are mutually exclusive. Pick one source.".to_string(),
        ));
    }
    if let Some(c) = &config.commands {
        return Ok(c.clone());
    }
    let (name, opening) = match &config.input {
        Some(name) if name.as_slice() != b"-" => (name.clone(), Opening::Operand(2)),
        _ => (b"-".to_vec(), Opening::Name),
    };
    let mut data = Vec::new();
    let mut open = Some((name, opening));
    loop {
        let (reply, mut chunk) = host
            .ask(Request::Read {
                fd: 9,
                open: open.take(),
                least: u64::MAX,
            })
            .await;
        if failed(&reply) {
            if reply.names(&["ENOENT", "ENOTDIR"]) {
                let shown = config
                    .input_absolute
                    .clone()
                    .or_else(|| config.input.clone())
                    .unwrap_or_default();
                return Err(Fail::of(format!("Input file not found: {}", text(&shown))));
            }
            return Err(Fail::of(text(&failure_text(&reply))));
        }
        data.append(&mut chunk);
        if reply.end {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&data).into_owned())
}

/// The warnings a batch item raises before it runs.
fn item_warnings(item: &Item) -> Vec<String> {
    let mut warnings = Vec::new();
    let verb = item.command.to_ascii_lowercase();
    if matches!(verb.as_str(), "get" | "query" | "view") {
        if let Some(props) = item.props.as_ref().filter(|p| !p.is_empty()) {
            let keys = props
                .iter()
                .map(|(k, _)| format!("\"{k}\""))
                .collect::<Vec<_>>()
                .join(", ");
            let hint = match verb.as_str() {
                "query" => {
                    "Put the output options on the item itself: \"compact\": true, \"fields\": \"x,y\"."
                }
                "view" => {
                    "A bounded view (start/end/max-lines/cols/range) is not available inside a batch yet — run `view` as its own command."
                }
                _ => "A get item takes \"path\" and \"depth\" only.",
            };
            warnings.push(format!(
                "'{}' ignores props ({keys}): a read item takes no props. {hint}",
                item.command
            ));
        }
    }
    let mut misplaced = Vec::new();
    if item.compact.is_some() {
        misplaced.push("\"compact\"");
    }
    if item.fields.is_some() {
        misplaced.push("\"fields\"");
    }
    if !misplaced.is_empty() && verb != "query" {
        warnings.push(format!(
            "'{}' does not read {}: they are query-item options. Ignored.",
            item.command,
            misplaced.join(" or ")
        ));
    }
    warnings
}

async fn run_batch(out: &Out<'_>, config: &Config) -> i32 {
    let host = out.host;
    let source = match batch_source(host, config).await {
        Ok(s) => s,
        Err(f) => return out.fail(&f),
    };
    let items: Vec<Item> = match batch::items(&source) {
        Ok(items) => items
            .into_iter()
            .filter(|i| !i.command.eq_ignore_ascii_case("meta"))
            .collect(),
        Err(message) => return out.fail(&Fail::of(message)),
    };
    if items.is_empty() {
        if host.stat(&config.absolute).await.is_none() {
            return out.fail(&Fail::missing(&config.absolute));
        }
        print_batch(out, &items, &[], false, &[]);
        return 0;
    }
    let (mut book, _) = match open_book(host, config).await {
        Ok(b) => b,
        Err(f) => return out.fail(&f),
    };
    let atomic = !config.best_effort
        && items.iter().any(|i| {
            !matches!(
                i.command.to_ascii_lowercase().as_str(),
                "get" | "query" | "view" | "validate" | "meta"
            )
        });
    let mut outcomes = Vec::new();
    let mut stderr = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let warnings = item_warnings(item);
        let mark = book.mark();
        let mut notes = Vec::new();
        let result = run_item(&mut book, item, out, &mut notes).await;
        if result.is_err() {
            book.restore(mark);
        }
        if config.json {
            stderr.extend(notes);
        } else {
            for n in &notes {
                host.warn(format!("{n}\n").as_bytes());
            }
        }
        let stop = result.is_err() && config.stop_on_error;
        outcomes.push(Outcome {
            index,
            result,
            warnings,
        });
        if stop {
            break;
        }
    }
    let any_failed = outcomes.iter().any(|o| o.result.is_err());
    let rolled_back = atomic && any_failed;
    if !rolled_back && book.changed() {
        if let Some(reply) = book.save(host, &config.absolute).await {
            return out.fail(&Fail::of(text(&failure_text(&reply))));
        }
    }
    print_batch(out, &items, &outcomes, rolled_back, &stderr);
    i32::from(any_failed)
}

/// What a batch run printed to stderr, as `--json` carries it.
fn stderr_warnings(lines: &[String]) -> Option<Json> {
    let list: Vec<Json> = lines
        .iter()
        .map(|l| {
            let code = if l.contains("UNSUPPORTED") {
                "unsupported_property"
            } else {
                "warning"
            };
            Json::obj(vec![
                ("message", Json::Str(l.trim().to_string())),
                ("code", Json::Str(code.to_string())),
            ])
        })
        .collect();
    (!list.is_empty()).then_some(Json::Arr(list))
}

fn print_batch(
    out: &Out<'_>,
    items: &[Item],
    outcomes: &[Outcome],
    rolled_back: bool,
    stderr: &[String],
) {
    let succeeded = outcomes.iter().filter(|o| o.result.is_ok()).count();
    let failed = outcomes.len() - succeeded;
    if out.json {
        let results = outcomes
            .iter()
            .map(|o| {
                let mut fields = vec![
                    ("index", Json::Int(o.index as i64)),
                    ("success", Json::Bool(o.result.is_ok())),
                ];
                match &o.result {
                    Ok(Output::Text(t)) => fields.push(("output", Json::Str(t.clone()))),
                    Ok(Output::Data(d)) => fields.push(("output", d.clone())),
                    Err((message, code)) => {
                        fields.push(("error", Json::Str(message.clone())));
                        if let Some(c) = code {
                            fields.push(("code", Json::Str(c.to_string())));
                        }
                        fields.push(("item", items[o.index].echo()));
                    }
                }
                if !o.warnings.is_empty() {
                    let w = o
                        .warnings
                        .iter()
                        .map(|m| {
                            Json::obj(vec![
                                ("message", Json::Str(m.clone())),
                                ("code", Json::Str("unsupported_property".to_string())),
                            ])
                        })
                        .collect();
                    fields.push(("warnings", Json::Arr(w)));
                }
                Json::obj(fields)
            })
            .collect();
        let mut summary = vec![
            ("total", Json::Int(items.len() as i64)),
            ("executed", Json::Int(outcomes.len() as i64)),
            ("succeeded", Json::Int(succeeded as i64)),
            ("failed", Json::Int(failed as i64)),
            ("skipped", Json::Int((items.len() - outcomes.len()) as i64)),
        ];
        if rolled_back {
            summary.push(("atomicRolledBack", Json::Bool(true)));
        }
        out.data(
            Json::obj(vec![
                ("results", Json::Arr(results)),
                ("summary", Json::obj(summary)),
            ]),
            stderr_warnings(stderr),
            failed == 0,
        );
        return;
    }
    let mut text = String::new();
    for (i, o) in outcomes.iter().enumerate() {
        match &o.result {
            Ok(Output::Text(t)) if !t.is_empty() => text.push_str(&format!("[{}] {t}\n", i + 1)),
            Ok(_) => text.push_str(&format!("[{}] OK\n", i + 1)),
            Err((message, _)) => text.push_str(&format!("[{}] ERROR: {message}\n", i + 1)),
        }
        for w in &o.warnings {
            text.push_str(&format!("  WARNING: {w}\n"));
        }
    }
    let note = if rolled_back {
        " (atomic: no changes were applied)"
    } else {
        ""
    };
    text.push_str(&format!(
        "\nBatch complete: {succeeded} succeeded, {failed} failed, {} total{note}\n",
        outcomes.len()
    ));
    out.host.print(text.as_bytes());
}
