// Adapted from OfficeCLI 1.0.161.
// https://github.com/iOfficeAI/OfficeCLI/tree/v1.0.161
// Licensed under Apache-2.0. See licenses/third_party/officecli.txt.

use super::{errors::Fail, types::Out};
use crate::{Stream, StreamError, parse_config, task};
use flate2::read::ZlibDecoder;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{BufRead, BufReader, Read},
    sync::OnceLock,
};

const FORMATS: &[(&str, &str)] = &[
    ("docx", "docx"),
    ("word", "docx"),
    ("xlsx", "xlsx"),
    ("excel", "xlsx"),
    ("pptx", "pptx"),
    ("ppt", "pptx"),
    ("powerpoint", "pptx"),
];
const VERBS: &[&str] = &["add", "set", "get", "query", "remove"];

#[derive(Deserialize)]
struct Config {
    name: Option<String>,
    topics: Vec<String>,
    json: bool,
    jsonl: bool,
    commands: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct Index {
    elements: BTreeMap<String, BTreeMap<String, String>>,
    pages: BTreeMap<String, Vec<(usize, usize)>>,
}

struct Catalog {
    index: Index,
    data: &'static [u8],
}

fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let bytes = include_bytes!("help/catalog.bin");
        let (length, rest) = bytes.split_first_chunk::<4>().expect("office help header");
        let (header, data) = rest.split_at(u32::from_le_bytes(*length) as usize);
        Catalog {
            index: serde_json::from_slice(header).expect("office help index"),
            data,
        }
    })
}

fn page(key: &str) -> Box<dyn Read + Send> {
    let Catalog { index, data } = catalog();
    let mut page: Box<dyn Read + Send> = Box::new(std::io::empty());
    for &(offset, length) in &index.pages[key] {
        let member = ZlibDecoder::new(&data[offset..offset + length]);
        page = Box::new(page.chain(member));
    }
    page
}

pub(crate) fn open(bytes: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(bytes)?;
    Ok(task::spawn(|host| async move { run(&host, config).await }))
}

// The reference is static upstream text. When an embedder renames the CLI,
// render its examples using the installed name, escaping it in JSON strings.
fn print_reference(host: &task::Host, text: &str, program: &str, json: bool) {
    if program == "officecli" || !text.contains("officecli ") {
        host.print(text.as_bytes());
        return;
    }
    let escaped;
    let name = if json {
        escaped = serde_json::to_string(program).expect("CLI name is a string");
        &escaped[1..escaped.len() - 1]
    } else {
        program
    };
    host.print(text.replace("officecli ", &format!("{name} ")).as_bytes());
}

async fn print_page(host: &task::Host, key: &str, program: &str, json: bool) -> i32 {
    // Flush on a line boundary so an example command never spans two chunks.
    let mut reader = BufReader::new(page(key));
    let mut text = String::new();
    loop {
        if reader.read_line(&mut text).expect("office help line") == 0 {
            print_reference(host, &text, program, json);
            return 0;
        }
        if text.len() >= 8192 {
            print_reference(host, &text, program, json);
            text.clear();
            host.pause().await;
        }
    }
}

fn refuse(host: &task::Host, message: &str) -> i32 {
    host.warn(format!("error: {message}\n").as_bytes());
    1
}

// Optimal string alignment, including OfficeCLI's adjacent transposition
// rule. The short, fixed catalog name determines the width of each row.
fn distance(input: &str, name: &str) -> usize {
    let target = name.as_bytes();
    let mut prev: Vec<usize> = (0..=target.len()).collect();
    let mut older = prev.clone();
    let mut row = prev.clone();
    let mut last = 0;
    for (i, ch) in input.encode_utf16().enumerate() {
        row[0] = i + 1;
        for (j, &letter) in target.iter().enumerate() {
            row[j + 1] = (row[j] + 1)
                .min(prev[j + 1] + 1)
                .min(prev[j] + usize::from(ch != u16::from(letter)));
            if i > 0 && j > 0 && ch == u16::from(target[j - 1]) && last == u16::from(letter) {
                row[j + 1] = row[j + 1].min(older[j - 1] + 1);
            }
        }
        std::mem::swap(&mut older, &mut prev);
        std::mem::swap(&mut prev, &mut row);
        last = ch;
    }
    prev[target.len()]
}

fn suggestion<'a>(input: &str, choices: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let lower = input.to_lowercase();
    let len = lower.encode_utf16().count();
    let limit = 2.max(len / 3);
    let mut best = None;
    let mut best_distance = limit + 1;
    let mut substring = None;
    for name in choices {
        let folded = name.to_ascii_lowercase();
        if substring.is_none() && (folded.contains(&lower) || lower.contains(&folded)) {
            substring = Some(name);
        }
        if len.abs_diff(name.len()) < best_distance {
            let d = distance(&lower, &folded);
            if d < best_distance {
                best_distance = d;
                best = Some(name);
            }
        }
    }
    best.or(substring)
}

async fn run(host: &task::Host, config: Config) -> i32 {
    let Config {
        name,
        topics,
        json,
        jsonl,
        commands,
    } = config;
    let program = name.as_deref().unwrap_or("officecli");
    let mut words = topics.iter().map(String::as_str);
    let raw_format = words.next().unwrap_or_default();
    let second = words.next();
    let third = words.next();
    let format = FORMATS
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(raw_format))
        .map(|(_, fmt)| *fmt);
    let verb = second.filter(|word| VERBS.iter().any(|v| v.eq_ignore_ascii_case(word)));
    if format.is_some() && third.is_some() && verb.is_none() {
        return refuse(
            host,
            &format!(
                "unknown verb '{}'. Valid: add, set, get, query, remove.",
                second.unwrap_or_default()
            ),
        );
    }
    if json && jsonl {
        return refuse(host, "--json and --jsonl are mutually exclusive.");
    }
    let mode = if json {
        "--json"
    } else if jsonl {
        "--jsonl"
    } else {
        "text"
    };
    if raw_format.eq_ignore_ascii_case("all") {
        if second.is_some() {
            return refuse(
                host,
                "'help all' takes no further arguments. Pipe to grep to filter.",
            );
        }
        return print_page(host, &format!("all/{mode}"), program, json || jsonl).await;
    }
    let command = if format.is_some() && third.is_none() {
        second.unwrap_or_default()
    } else if format.is_none()
        && (second.is_none()
            || third.is_some()
            || VERBS.iter().any(|v| v.eq_ignore_ascii_case(raw_format)))
    {
        raw_format
    } else {
        ""
    };
    if verb.is_none()
        && let Some((command, usage)) = commands.get_key_value(&command.to_lowercase())
    {
        if let Some(fmt) = format {
            host.print(format!("'{command}' is a command, not a {fmt} element — showing command help. Element reference: {program} help {fmt} <element>\n\n").as_bytes());
        }
        host.print(usage.as_bytes());
        return 0;
    }
    let out = Out {
        host,
        json,
        program,
    };
    let Some(fmt) = format else {
        let hint = suggestion(raw_format, FORMATS.iter().map(|(alias, _)| *alias))
            .map(|name| format!(" Did you mean: {name}?"))
            .unwrap_or_default();
        return out.fail(&Fail::of(format!(
            "error: unknown format '{raw_format}'.{hint}\nUse: {program} help"
        )));
    };
    let element = if verb.is_some() { third } else { second };
    let Some(element) = element else {
        let key = match verb {
            Some(v) if !VERBS.contains(&v) => {
                host.print(format!("No elements in {fmt} support '{v}'.\n").as_bytes());
                return 0;
            }
            Some(v) => format!("{fmt}/{v}"),
            None => fmt.to_owned(),
        };
        return print_page(host, &key, program, false).await;
    };
    if verb.is_none() && element.eq_ignore_ascii_case("all") {
        return print_page(host, &format!("{fmt}/all/{mode}"), program, json || jsonl).await;
    }
    let lookup = match (fmt, element) {
        ("docx", "/") => "document".into(),
        ("xlsx", "/") => "workbook".into(),
        ("pptx", "/") => "presentation".into(),
        _ => element.to_lowercase(),
    };
    let names = &catalog().index.elements[fmt];
    let Some(name) = names.get(&lookup) else {
        let canonical: BTreeSet<_> = names.values().map(String::as_str).collect();
        let hint = suggestion(element, canonical.into_iter())
            .map(|n| format!("\nDid you mean: {n}?"))
            .unwrap_or_default();
        let shown = if element.encode_utf16().count() > 64 {
            let mut width = 0;
            let head: String = element
                .chars()
                .take_while(|ch| {
                    width += ch.len_utf16();
                    width <= 64
                })
                .collect();
            format!("{head}…")
        } else {
            element.to_owned()
        };
        return out.fail(&Fail::of(format!(
            "error: unknown element '{shown}' for format '{fmt}'.{hint}\nUse: {program} help {fmt}"
        )));
    };
    let views: BTreeMap<String, String> =
        serde_json::from_reader(page(&format!("{fmt}/element/{name}"))).expect("office help views");
    if let Some(v) = verb.filter(|v| !VERBS.contains(v))
        && !json
    {
        let schema: serde_json::Value =
            serde_json::from_str(&views["json"]).expect("office help schema");
        let fmt = schema["format"].as_str().unwrap_or("");
        let el = schema["element"].as_str().unwrap_or("");
        let title = format!("{fmt} {v} {el}");
        host.print(
            format!(
                "{title}\n{}\n'{v}' is not supported on {fmt} {el}.\n",
                "-".repeat(title.len().max(14))
            )
            .as_bytes(),
        );
    } else {
        let which = if json && verb.is_none() && views.contains_key("default-json") {
            "default-json"
        } else if json {
            "json"
        } else {
            verb.unwrap_or("")
        };
        print_reference(host, &views[which], program, which == "json");
    }
    0
}
