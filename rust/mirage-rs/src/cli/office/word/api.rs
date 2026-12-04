// Adapted from OfficeCLI 1.0.161.
// https://github.com/iOfficeAI/OfficeCLI/tree/v1.0.161
// Licensed under Apache-2.0. See licenses/third_party/officecli.txt.
//! The word commands the package dispatcher runs.

use super::super::errors::Fail;
use super::super::node::Node;
use super::super::package::Pkg;
use super::doc::Word;

pub(in super::super) fn get(pkg: &Pkg<'_>, path: &str, depth: usize) -> Result<Node, Fail> {
    Word::new(pkg).get(path, depth)
}

pub(in super::super) fn query(pkg: &Pkg<'_>, selector: &str) -> Result<Vec<Node>, Fail> {
    Word::new(pkg).query(selector)
}
