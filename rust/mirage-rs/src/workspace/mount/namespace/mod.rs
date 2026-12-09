#[allow(clippy::module_inception)]
mod namespace;
mod overlay;

pub use namespace::{BIN_LINK, BIN_LINK_TARGET, Change, Moved, Namespace, Node, NodeMeta, Owner};
pub use overlay::{Patch, overlay};
