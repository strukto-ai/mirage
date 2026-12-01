// Adapted from OfficeCLI 1.0.161.
// https://github.com/iOfficeAI/OfficeCLI/tree/v1.0.161
// Licensed under Apache-2.0. See licenses/third_party/officecli.txt.
//! The slides commands the package dispatcher runs.

use super::super::book::Book;
use super::super::errors::{Fail, SetFail};
use super::super::node::Node;
use super::super::package::{Pkg, relationships, rels_name};
use super::super::tree;
use super::deck::{Deck, ordered_parts};
use super::edit;

/// Load an owner's index and relationships only. Their bytes and parsed trees
/// can be released before looking at the next master or the selected part.
async fn index(book: &mut Book<'_>, owner: &str, kind: &str) -> Vec<String> {
    let held = book.held;
    let root = book
        .keep(owner)
        .await
        .and_then(|xml| tree::parse(&xml).ok());
    let links = book
        .part(&rels_name(owner))
        .await
        .and_then(|xml| tree::parse(&xml).ok())
        .map(|t| relationships(t.root()))
        .unwrap_or_default();
    let parts = ordered_parts(owner, root.as_ref().map(tree::Tree::root), &links, kind);
    book.held = held;
    parts
}

pub(in super::super) async fn raw_numbered(
    book: &mut Book<'_>,
    main: &str,
    kind: &str,
    n: usize,
) -> Result<String, Fail> {
    let mut total = 0;
    if kind == "slideLayout" {
        for master in index(book, main, "slideMaster").await {
            let layouts = index(book, &master, kind).await;
            if let Some(part) = layouts.get(n - total) {
                return Ok(part.clone());
            }
            total += layouts.len();
        }
    } else {
        let parts = index(book, main, kind).await;
        if let Some(part) = parts.get(n) {
            return Ok(part.clone());
        }
        total = parts.len();
    }
    Err(Fail::of(format!(
        "{kind}[{}] not found (total: {total})",
        n + 1
    )))
}

pub(in super::super) fn get(pkg: &Pkg<'_>, path: &str, depth: usize) -> Result<Node, Fail> {
    Deck::new(pkg).get(path, depth)
}

pub(in super::super) fn query(pkg: &Pkg<'_>, selector: &str) -> Result<Vec<Node>, Fail> {
    Deck::new(pkg).query(selector)
}

pub(in super::super) fn set(
    pkg: &mut Pkg<'_>,
    path: &str,
    props: &[(String, String)],
) -> Result<(String, Vec<String>), SetFail> {
    edit::set(pkg, path, props)
}

pub(in super::super) fn remove(
    pkg: &mut Pkg<'_>,
    path: &str,
) -> Result<(String, Vec<String>), Fail> {
    edit::remove(pkg, path)
}
