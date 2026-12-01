// Adapted from OfficeCLI 1.0.161, licensed under Apache-2.0.
// See licenses/third_party/officecli.txt.

use super::book::{Book, Refusal, relationships, rels_of};
use super::errors::Fail;
use super::node::Json;
use super::tree::{self, Tree};
use super::types::{Config, Out};
use super::xml::{Kind, tags, text};
use crate::task::Host;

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
            .collect::<Vec<_>>()
    });
    let mut remove = Vec::new();
    for row in rows.elements().filter(|e| e.name() == "row") {
        let n = row
            .attr("r")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        if cfg.start.is_some_and(|i| n < i) || cfg.end.is_some_and(|i| n > i) {
            remove.push(row.id);
        } else if let Some(names) = &cols {
            for cell in row.elements().filter(|e| e.name() == "c") {
                let col = cell
                    .attr("r")
                    .unwrap_or("A1")
                    .trim_end_matches(|c: char| c.is_ascii_digit());
                if !names.iter().any(|name| name.eq_ignore_ascii_case(col)) {
                    remove.push(cell.id);
                }
            }
        }
    }
    for id in remove {
        doc.detach(id);
    }
}

async fn part(host: &Host, cfg: &Config) -> Result<String, Fail> {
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
    let path = cfg.path.as_deref().unwrap_or("/document");
    let leaf = path.trim_start_matches('/');
    let uri = leaf.trim().split(['?', '#']).next().unwrap_or("");
    let ext = uri.to_ascii_lowercase();
    let literal = ext.ends_with(".xml") || ext.ends_with(".rels");
    let relations = rels(&mut book, &main).await;
    let file = text(&cfg.file).to_ascii_lowercase();
    let excel = file.ends_with(".xlsx");
    let word = file.ends_with(".docx");
    let available = if excel {
        "/workbook, /styles, /sharedstrings, /theme, /<SheetName>, /<SheetName>/drawing, /<SheetName>/chart[N], /chart[N], /<SheetName>/<relId>"
    } else if word {
        "/document, /styles, /settings, /numbering, /comments, /footnotes, /endnotes, /theme, /header[n], /footer[n], /chart[n]"
    } else {
        "/presentation, /theme, /slide[N], /slideMaster[N], /slideLayout[N]"
    };
    let unknown = || Fail::of(format!("Unknown part: {path}. Available: {available}"));
    let mut target = None;
    if literal {
        target = Some(uri.to_owned());
    } else if (excel && matches!(path, "/" | "/workbook"))
        || (word && path.eq_ignore_ascii_case("/document"))
        || (!word && !excel && matches!(path, "/" | "/presentation"))
    {
        target = Some(main.clone());
    } else {
        if excel {
            let wb = book.part(&main).await.ok_or_else(unknown)?;
            let (sheet, sub) = leaf.split_once('/').unwrap_or((leaf, ""));
            let rid = tags(&wb)
                .find(|t| {
                    t.kind != Kind::End
                        && t.is("sheet")
                        && t.attr("name")
                            .is_some_and(|n| n.eq_ignore_ascii_case(sheet))
                })
                .and_then(|t| t.attr("id"));
            if let Some((_, _, sheet)) =
                relations.iter().find(|(id, _, _)| Some(id) == rid.as_ref())
            {
                if sub.is_empty() {
                    target = Some(sheet.clone());
                } else {
                    target = rels(&mut book, sheet)
                        .await
                        .into_iter()
                        .find(|(id, k, _)| {
                            id == sub || (sub == "drawing" && k.ends_with("/drawing"))
                        })
                        .map(|(_, _, t)| t);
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
