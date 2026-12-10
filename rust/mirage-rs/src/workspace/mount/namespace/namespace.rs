use std::collections::{BTreeSet, HashSet};
use std::hash::BuildHasher;
use std::ops::Bound;

use foldhash::fast::RandomState;
use hashbrown::hash_table::{Entry, HashTable};

use crate::utils::path::{
    Cycle, Text, ancestors, glob_prefix_matcher, norm_dir, resolve_symlinks, rstrip_slash,
};

const SLASH: u8 = b'/';

/// Debian's `/bin` link, which a table seeds where the workspace owns
/// `/bin`.
pub const BIN_LINK: &str = "/bin";
/// Where Debian's `/bin` link leads.
pub const BIN_LINK_TARGET: &str = "usr/bin";

/// A node's owner or group: a number, or a name as `chown` was given it.
#[derive(Clone, Debug, PartialEq)]
pub enum Owner {
    Id(i64),
    Name(Text),
}

/// Per-path namespace metadata, as the hosts store and read it. A node
/// with a `target` is a symlink, which exists only here, its target kept
/// as typed; one without is an overlay of attributes for a backend file
/// whose backend has no slot for them. Attributes are stored, not
/// enforced: the mount mode does access control.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NodeMeta {
    pub target: Option<Text>,
    pub mtime: Option<f64>,
    pub mode: Option<i64>,
    pub uid: Option<Owner>,
    pub gid: Option<Owner>,
    pub atime: Option<Text>,
    /// The time of the last content write seen through mirage, which
    /// shows only where the backend reports no modified time.
    pub observed_mtime: Option<f64>,
    /// Extended attributes a caller set, in the order they were first set.
    pub xattrs: Vec<(Text, Vec<u8>)>,
}

impl NodeMeta {
    pub fn is_empty(&self) -> bool {
        self.target.is_none()
            && self.mtime.is_none()
            && self.mode.is_none()
            && self.uid.is_none()
            && self.gid.is_none()
            && self.atime.is_none()
            && self.observed_mtime.is_none()
            && self.xattrs.is_empty()
    }
}

/// What a change left of a node, for the host to write to its store.
#[derive(Clone, Debug, PartialEq)]
pub enum Change {
    Unchanged,
    Stored(NodeMeta),
    Deleted,
}

/// The subtree a rename moved: the paths it left, and each node where it
/// landed.
pub type Moved = (Vec<Text>, Vec<(Text, NodeMeta)>);

const MTIME: u8 = 1;
const OBSERVED_MTIME: u8 = 2;
const MODE: u8 = 4;
const TARGET: u8 = 8;
/// The `/bin` link this table seeded, until a change to it is stored.
const SEEDED: u8 = 16;

/// The fields few nodes set, kept out of line.
#[derive(Clone, Debug, Default, PartialEq)]
struct Rare {
    uid: Option<Owner>,
    gid: Option<Owner>,
    atime: Option<Text>,
    xattrs: Vec<(Text, Vec<u8>)>,
}

/// A node as the table holds it, in one block: its path and a link's
/// target share one allocation, a number field counts only where its bit
/// in `set` is, and the fields few nodes set sit behind one box.
#[derive(Clone, Debug)]
pub struct Node {
    /// The path, then the target where the node is a link.
    text: Box<[u8]>,
    rare: Option<Box<Rare>>,
    order: u64,
    mtime: f64,
    observed_mtime: f64,
    mode: i64,
    /// Where the path ends in `text`.
    path_len: u32,
    set: u8,
}

impl Node {
    fn new(path: &[u8], order: u64, meta: NodeMeta) -> Self {
        let mut node = Self {
            text: Box::from(path),
            rare: None,
            order,
            mtime: 0.0,
            observed_mtime: 0.0,
            mode: 0,
            path_len: text_len(path),
            set: 0,
        };
        node.hold(meta);
        node
    }

    /// Take `meta` as the node's fields, its path, place and seeding kept.
    fn hold(&mut self, meta: NodeMeta) {
        if meta.target.as_deref() != self.target() {
            let mut text = self.path().to_vec();
            text.extend_from_slice(meta.target.as_deref().unwrap_or_default());
            self.text = text.into_boxed_slice();
        }
        self.set &= SEEDED;
        if meta.target.is_some() {
            self.set |= TARGET;
        }
        if let Some(mtime) = meta.mtime {
            self.mtime = mtime;
            self.set |= MTIME;
        }
        if let Some(observed) = meta.observed_mtime {
            self.observed_mtime = observed;
            self.set |= OBSERVED_MTIME;
        }
        if let Some(mode) = meta.mode {
            self.mode = mode;
            self.set |= MODE;
        }
        let rare = Rare {
            uid: meta.uid,
            gid: meta.gid,
            atime: meta.atime,
            xattrs: meta.xattrs,
        };
        self.rare = (rare != Rare::default()).then(|| Box::new(rare));
    }

    /// Change the node's fields through their full form.
    fn edit(&mut self, change: impl FnOnce(&mut NodeMeta)) {
        let mut meta = self.meta();
        change(&mut meta);
        self.hold(meta);
    }

    /// Stand the node at `path`, its fields kept.
    fn move_to(&mut self, path: &[u8]) {
        let mut text = path.to_vec();
        text.extend_from_slice(&self.text[self.path().len()..]);
        self.text = text.into_boxed_slice();
        self.path_len = text_len(path);
    }

    /// The node's fields in full.
    pub fn meta(&self) -> NodeMeta {
        NodeMeta {
            xattrs: self.xattrs().to_vec(),
            ..self.stat()
        }
    }

    /// The node's fields a stat reads: all but its extended attributes.
    pub fn stat(&self) -> NodeMeta {
        let rare = self.rare.as_deref();
        NodeMeta {
            target: self.target().map(<[u8]>::to_vec),
            mtime: self.mtime(),
            mode: self.mode(),
            uid: rare.and_then(|rare| rare.uid.clone()),
            gid: rare.and_then(|rare| rare.gid.clone()),
            atime: rare.and_then(|rare| rare.atime.clone()),
            observed_mtime: self.observed_mtime(),
            xattrs: Vec::new(),
        }
    }

    pub fn path(&self) -> &[u8] {
        &self.text[..self.path_len as usize]
    }

    pub fn target(&self) -> Option<&[u8]> {
        (self.set & TARGET != 0).then(|| &self.text[self.path_len as usize..])
    }

    pub fn mtime(&self) -> Option<f64> {
        (self.set & MTIME != 0).then_some(self.mtime)
    }

    pub fn observed_mtime(&self) -> Option<f64> {
        (self.set & OBSERVED_MTIME != 0).then_some(self.observed_mtime)
    }

    pub fn mode(&self) -> Option<i64> {
        (self.set & MODE != 0).then_some(self.mode)
    }

    pub fn uid(&self) -> Option<&Owner> {
        self.rare.as_deref().and_then(|rare| rare.uid.as_ref())
    }

    pub fn gid(&self) -> Option<&Owner> {
        self.rare.as_deref().and_then(|rare| rare.gid.as_ref())
    }

    pub fn atime(&self) -> Option<&[u8]> {
        self.rare.as_deref().and_then(|rare| rare.atime.as_deref())
    }

    /// Whether the node sets an owner, a group, an access time or an
    /// extended attribute.
    pub fn has_rare(&self) -> bool {
        self.rare.is_some()
    }

    fn is_link(&self) -> bool {
        self.set & TARGET != 0
    }

    fn xattrs(&self) -> &[(Text, Vec<u8>)] {
        self.rare.as_deref().map_or(&[], |rare| &rare.xattrs)
    }

    fn seeded(&self) -> bool {
        self.set & SEEDED != 0
    }

    fn is_empty(&self) -> bool {
        self.rare.is_none() && self.set & !SEEDED == 0
    }
}

/// The node table: every symlink and attribute overlay by virtual path,
/// in the order each path was first set, and every question asked of
/// it, beside the mount prefixes the host's registry holds. The host
/// keeps the store each change is written to and the mounts themselves;
/// nothing here does I/O.
#[derive(Debug, Default)]
pub struct Namespace {
    nodes: HashTable<Box<Node>>,
    hasher: RandomState,
    next: u64,
    /// Every link's path, in path order, so the links below a directory
    /// are found without walking every node.
    links: BTreeSet<Text>,
    /// Each mount's prefix in its directory form, in the registry's order.
    mounts: Vec<Text>,
}

impl Namespace {
    pub fn new() -> Self {
        Self::default()
    }

    /// Take `entries` as the table, in their order, `/bin` seeded where
    /// `bin_free` says the workspace owns it and no entry holds it.
    pub fn load(&mut self, entries: Vec<(Text, NodeMeta)>, bin_free: bool, now: f64) {
        self.nodes.clear();
        self.next = 0;
        self.links.clear();
        for (path, meta) in entries {
            self.insert(&path, meta);
        }
        self.seed_bin(bin_free, now);
    }

    /// Drop the seeded `/bin` link once a mount lands at or under `/bin`,
    /// so the link never hides that mount; a link the user made or changed
    /// there stays.
    pub fn mount_added(&mut self, prefix: &[u8]) {
        if !at_or_under_bin(prefix) {
            return;
        }
        if self
            .node(BIN_LINK.as_bytes())
            .is_some_and(|node| node.seeded())
        {
            self.remove(BIN_LINK.as_bytes());
        }
    }

    /// Take `prefixes` as the mount table, in the registry's order.
    pub fn set_mounts(&mut self, prefixes: &[&[u8]]) {
        self.mounts = prefixes.iter().map(|prefix| norm_dir(prefix)).collect();
    }

    /// The prefixes of the mounts a call is told of, in directory form:
    /// every mount but those `hidden` names by place, the views a callback
    /// keeps from the caller's session.
    pub fn mount_prefixes(&self, hidden: &[usize]) -> Vec<&[u8]> {
        self.mounts
            .iter()
            .enumerate()
            .filter(|(at, _)| !hidden.contains(at))
            .map(|(_, prefix)| prefix.as_slice())
            .collect()
    }

    /// The prefix of the mount serving `path` among those a call is told
    /// of: the longest prefix the path lies under, the first of equals.
    pub fn mount_of(&self, path: &[u8], hidden: &[usize]) -> Option<&[u8]> {
        let target = norm_dir(path);
        let mut found: Option<&[u8]> = None;
        for (at, prefix) in self.mounts.iter().enumerate() {
            if target.starts_with(prefix)
                && found.is_none_or(|held| prefix.len() > held.len())
                && !hidden.contains(&at)
            {
                found = Some(prefix);
            }
        }
        found
    }

    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    /// Every path, in table order.
    pub fn paths(&self) -> Vec<Text> {
        self.ordered(|_| true)
            .into_iter()
            .map(|node| node.path().to_vec())
            .collect()
    }

    /// The table as the store holds it: every node but the seeded `/bin`
    /// link nobody has changed.
    pub fn stored_nodes(&self) -> Vec<(Text, NodeMeta)> {
        self.ordered(|node| !node.seeded())
            .into_iter()
            .map(|node| (node.path().to_vec(), node.meta()))
            .collect()
    }

    /// Every link and its target, in table order.
    pub fn symlink_targets(&self) -> Vec<(&[u8], &[u8])> {
        self.ordered(Node::is_link)
            .into_iter()
            .filter_map(|node| Some((node.path(), node.target()?)))
            .collect()
    }

    /// The path of every link under `base`, a directory form, in path
    /// order.
    pub fn link_paths<'a>(&'a self, base: &'a [u8]) -> impl Iterator<Item = &'a [u8]> {
        self.links
            .range::<[u8], _>((Bound::Included(base), Bound::Unbounded))
            .map(Vec::as_slice)
            .take_while(move |path| path.starts_with(base))
    }

    /// Whether the node at `path` is a link.
    pub fn is_link(&self, path: &[u8]) -> bool {
        self.node(path).is_some_and(Node::is_link)
    }

    /// Whether any node is a link.
    pub fn holds_links(&self) -> bool {
        !self.links.is_empty()
    }

    /// `path` with every link prefix resolved; the path as given, dots
    /// and all, while the table holds no link.
    pub fn follow(&self, path: &[u8]) -> Result<Text, Cycle> {
        if self.links.is_empty() {
            return Ok(path.to_vec());
        }
        resolve_symlinks(path, |held| self.node(held).and_then(Node::target))
    }

    /// `path` with every link above its final name resolved, as the
    /// kernel walks a path before the call sees it; the final name is the
    /// call's own to follow.
    pub fn follow_parent(&self, path: &[u8]) -> Result<Text, Cycle> {
        let trimmed = rstrip_slash(path);
        let (parent, name) = match trimmed.iter().rposition(|c| *c == SLASH) {
            Some(at) => (&trimmed[..at], &trimmed[at + 1..]),
            None => (&b""[..], trimmed),
        };
        if name.is_empty() {
            return Ok(path.to_vec());
        }
        let above: &[u8] = if parent.is_empty() { b"/" } else { parent };
        let resolved = self.follow(above)?;
        if resolved == above {
            return Ok(path.to_vec());
        }
        let mut out = rstrip_slash(&resolved).to_vec();
        out.extend_from_slice(&path[parent.len()..]);
        Ok(out)
    }

    /// The node at `path`.
    pub fn node(&self, path: &[u8]) -> Option<&Node> {
        let hash = self.hasher.hash_one(path);
        self.nodes
            .find(hash, |node| node.path() == path)
            .map(Box::as_ref)
    }

    pub fn symlink(&mut self, link: &[u8], target: &[u8], mtime: f64) -> NodeMeta {
        self.store(link, |meta| {
            meta.target = Some(target.to_vec());
            meta.mtime = Some(mtime);
        })
    }

    /// Write overlay attributes for a path, each one given.
    pub fn set_attrs(
        &mut self,
        path: &[u8],
        mode: Option<i64>,
        uid: Option<Owner>,
        gid: Option<Owner>,
        atime: Option<Text>,
        mtime: Option<f64>,
    ) -> NodeMeta {
        self.store(path, |meta| {
            if mode.is_some() {
                meta.mode = mode;
            }
            if uid.is_some() {
                meta.uid = uid;
            }
            if gid.is_some() {
                meta.gid = gid;
            }
            if atime.is_some() {
                meta.atime = atime;
            }
            if mtime.is_some() {
                meta.mtime = mtime;
            }
        })
    }

    pub fn xattrs(&self, path: &[u8]) -> &[(Text, Vec<u8>)] {
        self.node(path).map_or(&[], Node::xattrs)
    }

    pub fn has_xattrs(&self, path: &[u8]) -> bool {
        !self.xattrs(path).is_empty()
    }

    pub fn set_xattr(&mut self, path: &[u8], name: &[u8], value: &[u8]) -> NodeMeta {
        self.store(path, |meta| {
            match meta.xattrs.iter_mut().find(|(held, _)| held == name) {
                Some((_, held)) => *held = value.to_vec(),
                None => meta.xattrs.push((name.to_vec(), value.to_vec())),
            }
        })
    }

    /// Drop one extended attribute, and the node once it holds nothing.
    pub fn remove_xattr(&mut self, path: &[u8], name: &[u8]) -> Change {
        let Some(node) = self.node_mut(path) else {
            return Change::Unchanged;
        };
        let Some(at) = node.xattrs().iter().position(|(held, _)| held == name) else {
            return Change::Unchanged;
        };
        node.edit(|meta| {
            meta.xattrs.remove(at);
        });
        self.settle(path)
    }

    /// Drop overlay fields a backend has applied natively, a link keeping
    /// its target.
    pub fn drop_attrs(&mut self, path: &[u8], fields: &[&str]) -> Change {
        let Some(node) = self.node_mut(path) else {
            return Change::Unchanged;
        };
        node.edit(|meta| {
            for field in fields {
                match *field {
                    "mtime" => meta.mtime = None,
                    "mode" => meta.mode = None,
                    "uid" => meta.uid = None,
                    "gid" => meta.gid = None,
                    "atime" => meta.atime = None,
                    "observed_mtime" => meta.observed_mtime = None,
                    "xattrs" => meta.xattrs.clear(),
                    _ => {}
                }
            }
        });
        self.settle(path)
    }

    /// Drop the overlay of a path its backend reports gone; a link stays.
    pub fn drop_overlay(&mut self, path: &[u8]) -> bool {
        if !self.node(path).is_some_and(|node| !node.is_link()) {
            return false;
        }
        self.remove(path);
        true
    }

    /// Drop every overlay at or under one of `roots` and under none of
    /// `excluded`, links kept: the paths dropped.
    pub fn drop_overlays_under(&mut self, roots: &[&[u8]], excluded: &[&[u8]]) -> Vec<Text> {
        let normal = |path: &[u8]| -> Text {
            let stripped = rstrip_slash(path);
            if stripped.is_empty() {
                vec![SLASH]
            } else {
                stripped.to_vec()
            }
        };
        let roots: HashSet<Text> = roots.iter().map(|path| normal(path)).collect();
        let excluded: HashSet<Text> = excluded.iter().map(|path| normal(path)).collect();
        let doomed: Vec<Text> = self
            .ordered(|node| {
                if node.is_link() {
                    return false;
                }
                let mut lineage = vec![vec![SLASH]];
                lineage.extend(ancestors(node.path()));
                lineage.push(normal(node.path()));
                lineage.iter().any(|path| roots.contains(path))
                    && !lineage.iter().any(|path| excluded.contains(path))
            })
            .into_iter()
            .map(|node| node.path().to_vec())
            .collect();
        for key in &doomed {
            self.remove(key);
        }
        doomed
    }

    /// Drop a path's overlay times after a content write, recording the
    /// write's time when `observed` (a removal has none); under a system
    /// time (`system_time`) that time is the file's own mtime. A link
    /// keeps its own times.
    pub fn clear_times(&mut self, path: &[u8], observed: Option<f64>, system_time: bool) -> Change {
        if self.node(path).is_none() {
            if observed.is_none() {
                return Change::Unchanged;
            }
            self.insert(path, NodeMeta::default());
        }
        let Some(node) = self.node_mut(path) else {
            return Change::Unchanged;
        };
        if node.is_link() {
            return Change::Unchanged;
        }
        node.edit(|meta| {
            meta.mtime = observed.filter(|_| system_time);
            meta.atime = None;
            meta.observed_mtime = observed;
        });
        self.settle(path)
    }

    pub fn unlink(&mut self, path: &[u8]) -> bool {
        self.remove(path).is_some()
    }

    /// Drop the nodes an unexpanded glob operand matches, and every node
    /// under a matched directory, save those in `keep`: the paths dropped.
    pub fn unlink_glob(&mut self, pattern: &[u8], keep: &HashSet<Text>) -> Vec<Text> {
        let matches = glob_prefix_matcher(pattern);
        let doomed: Vec<Text> = self
            .ordered(|node| matches(node.path()) && !keep.contains(node.path()))
            .into_iter()
            .map(|node| node.path().to_vec())
            .collect();
        for path in &doomed {
            self.remove(path);
        }
        doomed
    }

    /// Move the node at `src` to `dst`: the node, for the host to store.
    pub fn rename(&mut self, src: &[u8], dst: &[u8]) -> Option<NodeMeta> {
        let mut node = self.remove(src)?;
        node.set &= !SEEDED;
        node.move_to(dst);
        let meta = node.meta();
        self.put(node);
        Some(meta)
    }

    /// Re-anchor every node below `src` onto `dst`, those in a mount
    /// below (`roots`, each without its trailing slash) kept where they
    /// are, since that mount stays.
    pub fn rename_under(&mut self, src: &[u8], dst: &[u8], roots: &[&[u8]]) -> Moved {
        let base = with_slash(src);
        let moved: Vec<Text> = self
            .ordered(|node| node.path().starts_with(&base) && !in_any(node.path(), roots))
            .into_iter()
            .map(|node| node.path().to_vec())
            .collect();
        let landing = rstrip_slash(dst);
        let mut landed = Vec::with_capacity(moved.len());
        let mut held = Vec::with_capacity(moved.len());
        for path in &moved {
            if let Some(mut node) = self.remove(path) {
                node.set &= !SEEDED;
                let mut to = landing.to_vec();
                to.push(SLASH);
                to.extend_from_slice(&path[base.len()..]);
                node.move_to(&to);
                held.push(node);
            }
        }
        for node in held {
            landed.push((node.path().to_vec(), node.meta()));
            self.put(node);
        }
        (moved, landed)
    }

    /// Drop every node under `directory` save those in `keep` and those
    /// in a mount below (`roots`): the paths dropped.
    pub fn purge_under(
        &mut self,
        directory: &[u8],
        keep: &HashSet<Text>,
        roots: &[&[u8]],
    ) -> Vec<Text> {
        let base = with_slash(directory);
        let doomed: Vec<Text> = self
            .ordered(|node| {
                let path = node.path();
                path.starts_with(&base) && !keep.contains(path) && !in_any(path, roots)
            })
            .into_iter()
            .map(|node| node.path().to_vec())
            .collect();
        for path in &doomed {
            self.remove(path);
        }
        doomed
    }

    fn seed_bin(&mut self, bin_free: bool, now: f64) {
        if self.node(BIN_LINK.as_bytes()).is_none() && bin_free {
            self.insert(
                BIN_LINK.as_bytes(),
                NodeMeta {
                    target: Some(BIN_LINK_TARGET.as_bytes().to_vec()),
                    mtime: Some(now),
                    ..NodeMeta::default()
                },
            );
            if let Some(node) = self.node_mut(BIN_LINK.as_bytes()) {
                node.set |= SEEDED;
            }
        }
    }

    /// The nodes `keep` admits, in table order.
    fn ordered(&self, keep: impl Fn(&Node) -> bool) -> Vec<&Node> {
        let mut out: Vec<&Node> = self
            .nodes
            .iter()
            .map(Box::as_ref)
            .filter(|node| keep(node))
            .collect();
        out.sort_unstable_by_key(|node| node.order);
        out
    }

    fn node_mut(&mut self, path: &[u8]) -> Option<&mut Node> {
        let hash = self.hasher.hash_one(path);
        self.nodes
            .find_mut(hash, |node| node.path() == path)
            .map(Box::as_mut)
    }

    fn remove(&mut self, path: &[u8]) -> Option<Box<Node>> {
        let hash = self.hasher.hash_one(path);
        let held = self.nodes.find_entry(hash, |node| node.path() == path);
        let node = held.ok().map(|entry| entry.remove().0)?;
        if node.is_link() {
            self.links.remove(node.path());
        }
        Some(node)
    }

    fn take_order(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    /// Set `node` at its path, keeping the place of a path already set.
    fn put(&mut self, mut node: Box<Node>) {
        let order = match self.node(node.path()) {
            Some(held) => held.order,
            None => self.take_order(),
        };
        node.order = order;
        self.place(node);
    }

    fn insert(&mut self, path: &[u8], meta: NodeMeta) {
        self.put(Box::new(Node::new(path, 0, meta)));
    }

    /// Hold `node` at its path, over any node standing there.
    fn place(&mut self, node: Box<Node>) {
        let hasher = &self.hasher;
        let hash = hasher.hash_one(node.path());
        let link = node.is_link().then(|| node.path().to_vec());
        match self.nodes.entry(
            hash,
            |held| held.path() == node.path(),
            |held| hasher.hash_one(held.path()),
        ) {
            Entry::Occupied(mut held) => {
                if held.get().is_link() {
                    self.links.remove(held.get().path());
                }
                *held.get_mut() = node;
            }
            Entry::Vacant(free) => {
                free.insert(node);
            }
        }
        if let Some(path) = link {
            self.links.insert(path);
        }
    }

    /// Change the node at `path`, made where none stands, and hand back
    /// what the host stores.
    fn store(&mut self, path: &[u8], change: impl FnOnce(&mut NodeMeta)) -> NodeMeta {
        if self.node(path).is_none() {
            self.insert(path, NodeMeta::default());
        }
        let node = self.node_mut(path).expect("the node was just made");
        let was = node.is_link();
        node.edit(change);
        node.set &= !SEEDED;
        let now = node.is_link();
        let meta = node.meta();
        if now && !was {
            self.links.insert(path.to_vec());
        } else if was && !now {
            self.links.remove(path);
        }
        meta
    }

    /// What a change left at `path`: the node dropped once it holds
    /// nothing, else the node to store.
    fn settle(&mut self, path: &[u8]) -> Change {
        let Some(node) = self.node_mut(path) else {
            return Change::Unchanged;
        };
        if node.is_empty() {
            self.remove(path);
            return Change::Deleted;
        }
        node.set &= !SEEDED;
        Change::Stored(node.meta())
    }
}

/// A path's length, which no host's string reaches 4 GiB of.
fn text_len(path: &[u8]) -> u32 {
    u32::try_from(path.len()).expect("a path under 4 GiB")
}

fn at_or_under_bin(prefix: &[u8]) -> bool {
    with_slash(prefix).starts_with(b"/bin/")
}

fn with_slash(path: &[u8]) -> Text {
    let mut out = rstrip_slash(path).to_vec();
    out.push(SLASH);
    out
}

fn in_any(path: &[u8], roots: &[&[u8]]) -> bool {
    roots.iter().any(|root| {
        path == *root
            || path
                .strip_prefix(*root)
                .is_some_and(|rest| rest.starts_with(&[SLASH]))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(target: &str) -> NodeMeta {
        NodeMeta {
            target: Some(text(target)),
            ..NodeMeta::default()
        }
    }

    fn overlay(mode: i64) -> NodeMeta {
        NodeMeta {
            mode: Some(mode),
            ..NodeMeta::default()
        }
    }

    fn loaded(entries: &[(&str, NodeMeta)], bin_free: bool) -> Namespace {
        let mut table = Namespace::new();
        let entries = entries
            .iter()
            .map(|(path, meta)| (text(path), meta.clone()))
            .collect();
        table.load(entries, bin_free, 7.0);
        table
    }

    fn text(value: &str) -> Text {
        value.as_bytes().to_vec()
    }

    fn string(value: &[u8]) -> String {
        String::from_utf8(value.to_vec()).unwrap()
    }

    fn texts<T: AsRef<[u8]>>(paths: Vec<T>) -> Vec<String> {
        paths.iter().map(|path| string(path.as_ref())).collect()
    }

    fn links(table: &Namespace) -> Vec<String> {
        table
            .symlink_targets()
            .iter()
            .map(|(path, target)| format!("{}:{}", string(path), string(target)))
            .collect()
    }

    #[test]
    fn a_node_fits_one_small_block_and_its_rare_fields_leave_with_it() {
        // Every file written through mirage holds a node, so the table
        // must take no more bytes per node than the hosts' own maps did.
        assert!(size_of::<Node>() <= 64);
        let mut table = loaded(&[], false);
        let owner = Some(Owner::Name(text("root")));
        table.set_attrs(&text("/f"), None, owner, None, None, None);
        assert!(table.node(&text("/f")).unwrap().has_rare());
        assert_eq!(table.drop_attrs(&text("/f"), &["uid"]), Change::Deleted);
        table.clear_times(&text("/g"), Some(2.0), false);
        let node = table.node(&text("/g")).unwrap();
        assert_eq!((node.mtime(), node.observed_mtime()), (None, Some(2.0)));
        assert!(!node.has_rare());
    }

    #[test]
    fn a_free_bin_is_seeded_and_left_out_of_the_store() {
        let mut table = loaded(&[("/data/l", link("/data/r"))], true);
        assert_eq!(links(&table), ["/data/l:/data/r", "/bin:usr/bin"]);
        assert_eq!(table.stored_nodes().len(), 1);
        let bin = table.node(&text("/bin")).unwrap();
        assert_eq!(
            (bin.target(), bin.mtime()),
            (Some(&b"usr/bin"[..]), Some(7.0))
        );
        table.mount_added(&text("/bin/"));
        assert_eq!(links(&table), ["/data/l:/data/r"]);
    }

    #[test]
    fn a_stored_change_adopts_the_seeded_link() {
        let mut table = loaded(&[], true);
        table.set_attrs(&text("/bin"), Some(0o755), None, None, None, None);
        assert_eq!(table.stored_nodes().len(), 1);
        table.mount_added(&text("/bin"));
        assert_eq!(links(&table), ["/bin:usr/bin"]);
    }

    #[test]
    fn the_links_under_a_directory_follow_every_change() {
        let under = |table: &Namespace, base: &str| -> Vec<String> {
            texts(table.link_paths(base.as_bytes()).collect())
        };
        let mut table = loaded(&[("/data/a/l", link("/x")), ("/datum", link("/y"))], true);
        table.clear_times(&text("/data/f"), Some(1.0), false);
        assert_eq!(under(&table, "/data/"), ["/data/a/l"]);
        assert_eq!(under(&table, "/"), ["/bin", "/data/a/l", "/datum"]);
        table.symlink(&text("/data/m"), &text("/z"), 2.0);
        table.rename(&text("/data/a/l"), &text("/elsewhere"));
        assert_eq!(under(&table, "/data/"), ["/data/m"]);
        table.unlink(&text("/data/m"));
        table.mount_added(&text("/bin"));
        assert_eq!(under(&table, "/"), ["/datum", "/elsewhere"]);
        table.load(Vec::new(), false, 0.0);
        assert!(!table.holds_links());
    }

    #[test]
    fn a_seeded_link_a_subtree_rename_moves_is_the_users() {
        let mut table = loaded(&[], true);
        table.rename_under(&text("/"), &text("/copy"), &[]);
        assert_eq!(texts(table.paths()), ["/copy/bin"]);
        assert_eq!(table.stored_nodes().len(), 1);
    }

    #[test]
    fn follow_resolves_links_above_and_at_the_name() {
        let mut table = loaded(&[("/a", overlay(1))], false);
        assert_eq!(table.follow(b"/x/../a"), Ok(text("/x/../a")));
        table.symlink(&text("/d/l"), &text("/real"), 1.0);
        table.symlink(&text("/d/up"), &text("../up"), 1.0);
        assert_eq!(table.follow(b"/d/l/f"), Ok(text("/real/f")));
        assert_eq!(table.follow(b"/d/up"), Ok(text("/up")));
        assert_eq!(table.follow_parent(b"/d/l"), Ok(text("/d/l")));
        assert_eq!(table.follow_parent(b"/d/l/f/"), Ok(text("/real/f/")));
        assert_eq!(table.follow_parent(b"/"), Ok(text("/")));
        table.symlink(&text("/p"), &text("/q"), 1.0);
        table.symlink(&text("/q"), &text("/p"), 1.0);
        assert_eq!(table.follow(b"/p"), Err(Cycle));
        table.unlink(b"/p");
        table.unlink(b"/q");
        table.rename(b"/d/l", b"/d/m");
        table.purge_under(b"/d", &HashSet::new(), &[]);
        assert_eq!(table.follow(b"/x/../a"), Ok(text("/x/../a")));
        table.set_attrs(&text("/o"), Some(1), None, None, None, None);
        table.symlink(&text("/o"), &text("/a"), 1.0);
        assert_eq!(table.follow(b"/o"), Ok(text("/a")));
    }

    #[test]
    fn the_table_keeps_the_order_paths_were_first_set() {
        let table = loaded(
            &[("/a", link("x")), ("/b", link("y")), ("/a", link("z"))],
            false,
        );
        assert_eq!(texts(table.paths()), ["/a", "/b"]);
        assert_eq!(table.node(&text("/a")).unwrap().target(), Some(&b"z"[..]));
        let mut table = loaded(&[("/b", link("x")), ("/a", link("y"))], false);
        table.symlink(&text("/b"), &text("z"), 1.0);
        table.symlink(&text("/c"), &text("w"), 1.0);
        assert_eq!(texts(table.paths()), ["/b", "/a", "/c"]);
        table.rename(&text("/b"), &text("/d"));
        assert_eq!(texts(table.paths()), ["/a", "/c", "/d"]);
        table.rename(&text("/d"), &text("/a"));
        assert_eq!(texts(table.paths()), ["/a", "/c"]);
    }

    #[test]
    fn an_overlay_emptied_of_every_field_is_dropped() {
        let mut table = loaded(&[], false);
        table.set_xattr(&text("/f"), &text("user.a"), b"1");
        assert!(table.has_xattrs(&text("/f")));
        let node = table.node(&text("/f")).unwrap();
        assert_eq!(node.meta().xattrs.len(), 1);
        assert!(node.stat().is_empty());
        assert_eq!(
            table.remove_xattr(&text("/f"), &text("user.b")),
            Change::Unchanged
        );
        assert_eq!(
            table.remove_xattr(&text("/f"), &text("user.a")),
            Change::Deleted
        );
        table.set_attrs(&text("/g"), Some(0o600), None, None, None, None);
        assert_eq!(table.drop_attrs(&text("/g"), &["mode"]), Change::Deleted);
        table.set_xattr(&text("/h"), &text("user.a"), b"1");
        assert_eq!(table.drop_attrs(&text("/h"), &["xattrs"]), Change::Deleted);
        table.symlink(&text("/l"), &text("t"), 3.0);
        let Change::Stored(meta) = table.drop_attrs(&text("/l"), &["target", "mtime"]) else {
            panic!("a link keeps its target");
        };
        assert_eq!((meta.target, meta.mtime), (Some(text("t")), None));
    }

    #[test]
    fn a_content_write_clears_times_and_records_when_it_was_seen() {
        let mut table = loaded(&[("/l", link("t"))], false);
        assert_eq!(
            table.clear_times(&text("/f"), None, false),
            Change::Unchanged
        );
        let Change::Stored(meta) = table.clear_times(&text("/f"), Some(5.0), false) else {
            panic!("the write is recorded");
        };
        assert_eq!((meta.mtime, meta.observed_mtime), (None, Some(5.0)));
        let Change::Stored(meta) = table.clear_times(&text("/f"), Some(6.0), true) else {
            panic!("the write is recorded");
        };
        assert_eq!(meta.mtime, Some(6.0));
        assert_eq!(table.clear_times(&text("/f"), None, false), Change::Deleted);
        assert_eq!(
            table.clear_times(&text("/l"), Some(1.0), false),
            Change::Unchanged
        );
    }

    #[test]
    fn subtree_changes_keep_a_mount_below() {
        let mut table = loaded(
            &[
                ("/a/x", link("1")),
                ("/a/m/y", link("2")),
                ("/a/z", overlay(1)),
                ("/b", link("3")),
            ],
            false,
        );
        let mount = text("/a/m");
        let (moved, landed) = table.rename_under(&text("/a"), &text("/c/"), &[&mount]);
        assert_eq!(texts(moved), ["/a/x", "/a/z"]);
        assert_eq!(
            texts(landed.into_iter().map(|(path, _)| path).collect()),
            ["/c/x", "/c/z"]
        );
        assert_eq!(table.node(&text("/c/x")).unwrap().target(), Some(&b"1"[..]));
        let keep: HashSet<Text> = [text("/c/z")].into();
        assert_eq!(texts(table.purge_under(&text("/c"), &keep, &[])), ["/c/x"]);
        assert_eq!(
            texts(table.unlink_glob(&text("/a/*"), &HashSet::new())),
            ["/a/m/y"]
        );
        let (root, kept) = (text("/"), text("/b"));
        assert_eq!(
            texts(table.drop_overlays_under(&[&root], &[&kept])),
            ["/c/z"]
        );
        assert_eq!(texts(table.paths()), ["/b"]);
    }
}
