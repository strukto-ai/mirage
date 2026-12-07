#[allow(clippy::module_inception)]
mod namespace;

pub use crate::utils::path::glob_prefix_match;
pub use namespace::{BIN_LINK, BIN_LINK_TARGET, Change, Moved, Namespace, Node, NodeMeta, Owner};
