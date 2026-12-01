// Adapted from OfficeCLI 1.0.161.
// https://github.com/iOfficeAI/OfficeCLI/tree/v1.0.161
// Licensed under Apache-2.0. See licenses/third_party/officecli.txt.
//! The slides commands the package dispatcher runs.

use super::super::errors::{Fail, SetFail};
use super::super::node::Node;
use super::super::package::Pkg;
use super::deck::Deck;
use super::edit;

/// Resolve numbered raw parts using the same presentation order as get and query.
pub(in super::super) async fn raw_numbered(
    host: &crate::task::Host,
    cfg: &super::super::types::Config,
    kind: &str,
    n: usize,
) -> Result<String, Fail> {
    let pkg = Pkg::open(host, cfg).await?;
    let deck = Deck::new(&pkg);
    let parts = match kind {
        "slide" => deck.slide_parts(),
        "slideMaster" => deck.masters(),
        _ => deck.all_layouts(),
    };
    let part = parts.get(n).ok_or_else(|| {
        Fail::of(format!(
            "{kind}[{}] not found (total: {})",
            n + 1,
            parts.len()
        ))
    })?;
    let root = deck
        .root_of(part)
        .ok_or_else(|| Fail::of(format!("Missing part: {part}")))?;
    Ok(super::super::tree::part_xml(root))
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
