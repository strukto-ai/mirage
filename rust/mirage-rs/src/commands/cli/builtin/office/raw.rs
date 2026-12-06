// Adapted from OfficeCLI 1.0.161, licensed under Apache-2.0.
// See licenses/third_party/officecli.txt.

use super::book::{Book, Refusal, relationships, rels_of};
use super::errors::Fail;
use super::node::Json;
use super::sheet::{Coordinates, col_name};
use super::tree::{self, Kid, Tree};
use super::types::{Config, Out};
use super::xml::{Kind, tags, text};
use crate::task::Host;
use std::collections::HashSet;

pub(super) async fn run(host: &Host, config: &Config) -> i32 {
    let out = Out {
        host,
        program: &config.name,
        json: config.json,
    };
    match part(host, config).await {
        Ok(xml) => {
            if out.json {
                out.data(Json::Str(xml), None, true);
            } else {
                host.print(format!("{xml}\n").as_bytes());
            }
            0
        }
        Err(f) => out.fail(&f),
    }
}

async fn rels(book: &mut Book<'_>, part: &str) -> Vec<(String, String, String)> {
    let raw = book.part(&rels_of(part)).await.unwrap_or_default();
    relationships(&raw, part)
}

fn filter_rows(doc: &mut Tree, cfg: &Config) {
    let root = doc.root();
    if root.name() != "worksheet" {
        return;
    }
    let Some(rows) = root.elements().find(|e| e.name() == "sheetData") else {
        return;
    };
    let cols = cfg.cols.as_ref().map(|s| {
        s.split(',')
            .map(|s| s.trim().to_ascii_uppercase())
            .collect::<HashSet<_>>()
    });
    let mut remove = HashSet::new();
    let mut parents = vec![rows.id];
    let mut coords = Coordinates::default();
    for row in rows.elements().filter(|e| e.name() == "row") {
        let n = i64::from(coords.row(row.attr("r")));
        if cfg.start.is_some_and(|i| n < i) || cfg.end.is_some_and(|i| n > i) {
            remove.insert(row.id);
        } else if let Some(names) = &cols {
            parents.push(row.id);
            for cell in row.elements().filter(|e| e.name() == "c") {
                let (_, col) = coords.cell(cell.attr("r"));
                if !names.contains(&col_name(col)) {
                    remove.insert(cell.id);
                }
            }
        }
    }
    for parent in parents {
        doc.nodes[parent]
            .kids
            .retain(|kid| !matches!(kid,Kid::El(id) if remove.contains(id)));
    }
    for id in remove {
        doc.nodes[id].parent = None;
    }
}

fn indexed(path: &str) -> Option<(&str, usize)> {
    let (name, index) = path.strip_suffix(']')?.rsplit_once('[')?;
    Some((name, index.parse::<usize>().ok()?.checked_sub(1)?))
}

/// Chart frames live in drawing XML. The frame order determines the chart number.
async fn sheet_charts(book: &mut Book<'_>, sheet: &str) -> Vec<String> {
    let mut charts = Vec::new();
    for (_, _, drawing) in rels(book, sheet)
        .await
        .into_iter()
        .filter(|(_, k, _)| k.ends_with("/drawing"))
    {
        let Some(xml) = book.part(&drawing).await else {
            continue;
        };
        let links: std::collections::HashMap<_, _> = rels(book, &drawing)
            .await
            .into_iter()
            .filter(|(_, k, _)| k.ends_with("/chart") || k.ends_with("/chartEx"))
            .map(|(id, _, target)| (id, target))
            .collect();
        for tag in tags(&xml).filter(|t| t.kind != Kind::End && t.is("chart")) {
            if let Some(target) = tag.attr("id").and_then(|id| links.get(&id)) {
                charts.push(target.clone());
            }
        }
    }
    charts
}

async fn part(host: &Host, cfg: &Config) -> Result<String, Fail> {
    let file = text(&cfg.file).to_ascii_lowercase();
    let path = cfg.path.as_deref().unwrap_or("/document");
    let leaf = path.trim_start_matches('/');
    let mut book = Book::open(host, &cfg.file).await.map_err(|f| match f {
        Refusal::Missing => Fail::missing(&cfg.absolute),
        Refusal::Host(why) => Fail::of(text(&why)),
        Refusal::Unreadable => Fail::of(format!("Not an Office document: {}", text(&cfg.file))),
    })?;
    let main = rels(&mut book, "")
        .await
        .into_iter()
        .find(|(_, k, _)| k.ends_with("/officeDocument"))
        .ok_or_else(|| Fail::of("Missing officeDocument relationship".into()))?
        .2;
    if file.ends_with(".pptx")
        && let Some((kind, n)) = indexed(leaf)
        && matches!(kind, "slide" | "slideMaster" | "slideLayout")
    {
        book.tag_cost = super::package::TAG_COST;
        let part = super::slides::api::raw_numbered(&mut book, &main, kind, n).await?;
        let root = book
            .part(&part)
            .await
            .and_then(|xml| tree::parse(&xml).ok())
            .ok_or_else(|| Fail::of(format!("Missing part: {part}")))?;
        return Ok(tree::part_xml(root.root()));
    }
    let uri = leaf.trim().split(['?', '#']).next().unwrap_or("");
    let ext = uri.to_ascii_lowercase();
    let literal = ext.ends_with(".xml") || ext.ends_with(".rels");
    let excel = file.ends_with(".xlsx");
    let word = file.ends_with(".docx");
    let available = if excel {
        "/workbook, /styles, /sharedstrings, /theme, /<SheetName>, /<SheetName>/drawing, /<SheetName>/chart[N], /chart[N], /<SheetName>/<relId>"
    } else if word {
        "/document, /styles, /settings, /numbering, /comments, /footnotes, /endnotes, /theme, /header[n], /footer[n], /chart[n]"
    } else {
        "/presentation, /theme, /slide[N], /slideMaster[N], /slideLayout[N]"
    };
    let unknown = || {
        if excel && literal {
            return Fail::of(format!(
                "Unknown part: {path}. The path was treated as a zip-internal URI but no matching part exists in the package. Use semantic paths (/workbook, /Sheet1, /chart[N]) for stable identification."
            ));
        }
        Fail::of(format!("Unknown part: {path}. Available: {available}"))
    };
    let mut target = None;
    if literal {
        target = Some(uri.to_owned());
    } else if (excel && matches!(path, "/" | "/workbook"))
        || (word && path.eq_ignore_ascii_case("/document"))
        || (!word && !excel && matches!(path, "/" | "/presentation"))
    {
        target = Some(main.clone());
    } else {
        let relations = rels(&mut book, &main).await;
        if excel {
            let wb = book.part(&main).await.ok_or_else(unknown)?;
            let (sheet, sub) = leaf.split_once('/').unwrap_or((leaf, ""));
            let worksheets: std::collections::HashMap<_, _> = relations
                .iter()
                .filter(|(_, k, _)| k.ends_with("/worksheet"))
                .map(|(id, _, part)| (id.as_str(), part))
                .collect();
            let mut sheets = tags(&wb)
                .filter(|t| t.kind != Kind::End && t.is("sheet"))
                .filter_map(|t| {
                    let rid = t.attr("id")?;
                    let part = *worksheets.get(rid.as_str())?;
                    Some((t.attr("name")?, part))
                });
            if let Some(("chart", mut n)) = indexed(leaf) {
                for (_, sheet) in sheets {
                    let charts = sheet_charts(&mut book, sheet).await;
                    if n < charts.len() {
                        target = Some(charts[n].clone());
                        break;
                    }
                    n -= charts.len();
                }
                if target.is_none() {
                    return Err(unknown());
                }
            } else if let Some((_, sheet)) =
                sheets.find(|(name, _)| name.eq_ignore_ascii_case(sheet))
            {
                if sub.is_empty() {
                    target = Some(sheet.clone());
                } else if let Some(("chart", n)) = indexed(sub) {
                    target = sheet_charts(&mut book, sheet).await.into_iter().nth(n);
                } else {
                    target = rels(&mut book, sheet)
                        .await
                        .into_iter()
                        .find(|(id, k, _)| {
                            id == sub || (sub == "drawing" && k.ends_with("/drawing"))
                        })
                        .map(|(_, _, target)| target);
                }
            }
        }
        if target.is_none() {
            let (alias, n) = match leaf.strip_suffix(']').and_then(|s| s.rsplit_once('[')) {
                Some((name, index)) => (
                    name,
                    index
                        .parse::<usize>()
                        .ok()
                        .filter(|&i| i > 0)
                        .ok_or_else(unknown)?,
                ),
                None => (leaf, 1),
            };
            let kind = match alias.to_ascii_lowercase().as_str() {
                "styles" => "styles",
                "theme" => "theme",
                "sharedstrings" => "sharedStrings",
                "settings" => "settings",
                "numbering" => "numbering",
                "comments" => "comments",
                "footnotes" => "footnotes",
                "endnotes" => "endnotes",
                "fonttable" => "fontTable",
                "websettings" => "webSettings",
                "header" => "header",
                "footer" => "footer",
                "chart" => "chart",
                "slide" => "slide",
                "slidemaster" => "slideMaster",
                _ => return Err(unknown()),
            };
            target = relations
                .iter()
                .filter(|(_, k, _)| k.rsplit('/').next() == Some(kind))
                .nth(n - 1)
                .map(|(_, _, t)| t.clone());
            if target.is_none() && !leaf.contains('[') {
                return Ok(format!(
                    "(no {})",
                    if kind == "sharedStrings" {
                        "shared strings"
                    } else {
                        kind
                    }
                ));
            }
        }
    }
    let xml = book
        .part(&target.ok_or_else(unknown)?)
        .await
        .ok_or_else(unknown)?;
    if literal && (ext.ends_with(".rels") || uri.eq_ignore_ascii_case("[Content_Types].xml")) {
        return Ok(text(&xml));
    }
    let mut doc = tree::parse(&xml).map_err(|_| Fail::of(format!("Invalid XML in {path}")))?;
    if cfg.start.is_some() || cfg.end.is_some() || cfg.cols.is_some() {
        filter_rows(&mut doc, cfg);
    }
    // OfficeCLI normally renders spreadsheet elements with x:. Keep the authored
    // prefixes when an extension already uses x in any nested scope.
    if doc.nodes.iter().any(|e| {
        e.decls
            .iter()
            .any(|(p, ns)| p == "x" && ns != super::xml::MAIN)
    }) {
        return Ok(tree::part_xml(doc.root()));
    }
    for element in &mut doc.nodes {
        if element.prefix.is_empty() && element.ns.as_ref() == super::xml::MAIN {
            element.prefix = "x".into();
            element
                .decls
                .retain(|(prefix, ns)| !prefix.is_empty() || ns != super::xml::MAIN);
        }
    }
    Ok(tree::part_xml(doc.root()))
}
