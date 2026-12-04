// Adapted from OfficeCLI 1.0.161.
// https://github.com/iOfficeAI/OfficeCLI/tree/v1.0.161
// Licensed under Apache-2.0. See licenses/third_party/officecli.txt.

use super::batch::{self, Item};
use super::book::Book;
use super::document::{self, Kind};
use super::errors::Fail;
use super::package::Pkg;
use super::types::{Config, Out, Outcome};
use super::xml::text;
use super::{batch_source, item_warnings, open_book, print_batch, run_item};
use crate::request::failure_text;
use crate::task::{self, Host};
use crate::{Stream, StreamError, parse_config};

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    Ok(task::spawn(|host| run(host, config)))
}

/// A Word document or a deck runs on its package; anything else is a
/// workbook.
async fn run(host: Host, config: Config) -> i32 {
    if config.command == "raw" {
        return super::raw::run(&host, &config).await;
    }
    let kind = Kind::of(&text(&config.file));
    if config.command == "batch" {
        let out = Out {
            program: &config.name,
            host: &host,
            json: config.json,
        };
        return run_batch(&out, &config, kind).await;
    }
    if let Some(kind) = kind {
        return document::run(&host, &config, kind).await;
    }
    super::run(host, config).await
}

async fn run_batch(out: &Out<'_>, config: &Config, kind: Option<Kind>) -> i32 {
    enum File<'h> {
        Workbook(Box<Book<'h>>),
        Document(Kind, Box<Pkg<'h>>),
    }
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
    let opened = match kind {
        Some(kind) => Pkg::open(host, config)
            .await
            .map(|pkg| File::Document(kind, Box::new(pkg))),
        None => open_book(host, config)
            .await
            .map(|(book, _)| File::Workbook(Box::new(book))),
    };
    let mut file = match opened {
        Ok(file) => file,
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
        let mut notes = Vec::new();
        let result = match &mut file {
            File::Workbook(book) => {
                let mark = book.mark();
                let result = run_item(book, item, out, &mut notes).await;
                if result.is_err() {
                    book.restore(mark);
                }
                result
            }
            File::Document(kind, pkg) => {
                document::run_item(pkg, *kind, item, out, &mut notes).await
            }
        };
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
    if !rolled_back {
        let failure = match file {
            File::Workbook(book) if book.changed() => book.save(host, &config.absolute).await,
            File::Document(_, pkg) if pkg.dirty() => pkg.save(host, &config.absolute).await,
            _ => None,
        };
        if let Some(reply) = failure {
            return out.fail(&Fail::of(text(&failure_text(&reply))));
        }
    }
    print_batch(out, &items, &outcomes, rolled_back, &stderr);
    i32::from(any_failed)
}
