use std::collections::{BTreeMap, VecDeque};
use std::hash::BuildHasher;
use std::ops::Bound;

use foldhash::fast::{FixedState, RandomState};
use hashbrown::{HashMap, HashSet, HashTable};

use crate::utils::path::{Text, rstrip_slash};

type Map<K, V> = HashMap<K, V, RandomState>;
type Set<K> = HashSet<K, RandomState>;
/// A key or a name as the tables hold it: UTF-8, a lone surrogate as its
/// own three bytes.
type Held = Box<[u8]>;

const SLASH: u8 = b'/';

/// The most observed paths a refill in flight is checked against, and the
/// most bytes their keys hold; past either the oldest is forgotten, and a
/// token taken before it is refused.
const OBSERVED_PATHS: usize = 4096;
const OBSERVED_BYTES: usize = 256 * 1024;
/// How many `outdate`s a refill in flight is checked against.
const DROPS_KEPT: usize = 1024;

/// How many folder uses past twice the listings held the index keeps
/// before it forgets those of folders holding no listing.
const USED_SLACK: usize = 1024;

/// The directory holding `key`; the root holds itself.
pub fn folder_of(key: &[u8]) -> &[u8] {
    match key.iter().rposition(|c| *c == SLASH) {
        Some(0) => b"/",
        Some(at) => &key[..at],
        None => key,
    }
}

/// Whether `candidate` is `root` itself or sits below it, both compared
/// without a trailing slash, so `/data/xy` is not under `/data/x`.
pub fn under_path(candidate: &[u8], root: &[u8]) -> bool {
    let base = rstrip_slash(root);
    if base.is_empty() {
        return true;
    }
    rstrip_slash(candidate) == base
        || (candidate.len() > base.len()
            && candidate.starts_with(base)
            && candidate[base.len()] == SLASH)
}

fn excluded_from(key: &[u8], excluded: &[&[u8]]) -> bool {
    excluded.iter().any(|prefix| under_path(key, prefix))
}

/// What a folder's children's keys start with: the folder and a slash, the
/// root a lone slash.
fn prefix_of(folder: &[u8]) -> Text {
    let mut prefix = if folder == b"/" {
        Vec::new()
    } else {
        folder.to_vec()
    };
    prefix.push(SLASH);
    prefix
}

/// `key`'s folder and its name there.
fn split(key: &[u8]) -> (&[u8], &[u8]) {
    let folder = folder_of(key);
    let start = if folder == b"/" { 1 } else { folder.len() + 1 };
    (folder, key.get(start..).unwrap_or_default())
}

fn hash(name: &[u8]) -> u64 {
    FixedState::default().hash_one(name)
}

fn end(len: usize) -> u32 {
    u32::try_from(len).unwrap_or(u32::MAX)
}

/// A row the host keeps under its key, and whether it is a directory: all
/// the store reads of it.
#[derive(Debug)]
pub struct Row<R> {
    key: Held,
    pub row: R,
    pub dir: bool,
}

/// Every row by its key, each in a block of its own behind an eight-byte
/// slot, so a grown table costs a word a row.
#[derive(Debug)]
struct Entries<R> {
    table: HashTable<Box<Row<R>>>,
    hasher: RandomState,
}

impl<R> Entries<R> {
    fn new() -> Self {
        Self {
            table: HashTable::new(),
            hasher: RandomState::default(),
        }
    }

    fn get(&self, key: &[u8]) -> Option<&Row<R>> {
        self.table
            .find(self.hasher.hash_one(key), |held| &*held.key == key)
            .map(Box::as_ref)
    }

    fn contains(&self, key: &[u8]) -> bool {
        self.get(key).is_some()
    }

    /// Hold `row` at `key`: the row it replaced.
    fn set(&mut self, key: &[u8], row: R, dir: bool) -> Option<R> {
        let hash = self.hasher.hash_one(key);
        if let Some(held) = self.table.find_mut(hash, |held| &*held.key == key) {
            held.dir = dir;
            return Some(std::mem::replace(&mut held.row, row));
        }
        let hasher = &self.hasher;
        self.table.insert_unique(
            hash,
            Box::new(Row {
                key: key.into(),
                row,
                dir,
            }),
            |held| hasher.hash_one(&held.key),
        );
        None
    }

    fn remove(&mut self, key: &[u8]) -> Option<Row<R>> {
        let hash = self.hasher.hash_one(key);
        let held = self.table.find_entry(hash, |held| &*held.key == key).ok()?;
        Some(*held.remove().0)
    }

    fn iter(&self) -> impl Iterator<Item = &Row<R>> {
        self.table.iter().map(Box::as_ref)
    }
}

/// A child a complete listing no longer names, and whether it was a
/// folder, its listings and rows gone with it.
#[derive(Debug, PartialEq)]
pub struct Evicted {
    pub path: Text,
    pub folder: bool,
}

/// A folder's listing as `list_dir` answers it.
#[derive(Debug, PartialEq)]
pub enum Listed {
    /// No listing is held.
    Missing,
    /// The listing is past its expiry.
    Expired,
    /// The listing's children's keys, with the version it was read at:
    /// `partial` names what it saw without proving anything absent,
    /// `window` is a capped view that proves nothing absent either.
    /// `stamp` changes whenever the listing does, so an answer about it
    /// holds only while it is the same listing.
    Held {
        children: Vec<Text>,
        version: Option<Text>,
        partial: bool,
        window: bool,
        stamp: u64,
    },
}

impl Listed {
    /// The children of a complete listing, None for any other answer.
    pub fn entries(&self) -> Option<&[Text]> {
        match self {
            Listed::Held {
                children,
                partial: false,
                ..
            } => Some(children),
            _ => None,
        }
    }

    /// The children of a partial listing, None for any other answer.
    pub fn partial_entries(&self) -> Option<&[Text]> {
        match self {
            Listed::Held {
                children,
                partial: true,
                ..
            } => Some(children),
            _ => None,
        }
    }

    pub fn window(&self) -> bool {
        matches!(self, Listed::Held { window: true, .. })
    }

    pub fn version(&self) -> Option<&[u8]> {
        match self {
            Listed::Held { version, .. } => version.as_deref(),
            _ => None,
        }
    }
}

/// Names in order, each with whether it is a folder, their bytes end to
/// end. Found by halving where they are in name order, else through an
/// index of their places, so a name costs its bytes and five more.
#[derive(Debug, Default)]
struct Names {
    bytes: Vec<u8>,
    ends: Vec<u32>,
    folders: Vec<bool>,
    index: Option<HashTable<u32>>,
}

impl Names {
    /// Names that keep an index whatever their order, as tombstones do.
    fn indexed() -> Self {
        Names {
            index: Some(HashTable::new()),
            ..Names::default()
        }
    }

    /// Indexed names with room for `count` of `len` bytes in all.
    fn with_room(count: usize, len: usize) -> Self {
        Names {
            bytes: Vec::with_capacity(len),
            ends: Vec::with_capacity(count),
            folders: Vec::with_capacity(count),
            index: Some(HashTable::with_capacity(count)),
        }
    }

    fn len(&self) -> usize {
        self.ends.len()
    }

    fn name(&self, at: usize) -> &[u8] {
        let start = at
            .checked_sub(1)
            .map_or(0, |before| self.ends[before] as usize);
        &self.bytes[start..self.ends[at] as usize]
    }

    fn names(&self) -> impl Iterator<Item = &[u8]> {
        (0..self.len()).map(|at| self.name(at))
    }

    fn ordered(&self) -> bool {
        (1..self.len()).all(|at| self.name(at - 1) <= self.name(at))
    }

    /// The first place whose name `above` says lies past the one sought,
    /// the names being in order.
    fn halve(&self, above: impl Fn(&[u8]) -> bool) -> usize {
        let (mut low, mut high) = (0, self.len());
        while low < high {
            let mid = low + (high - low) / 2;
            if above(self.name(mid)) {
                high = mid;
            } else {
                low = mid + 1;
            }
        }
        low
    }

    fn find(&self, name: &[u8]) -> Option<usize> {
        match &self.index {
            Some(index) => index
                .find(hash(name), |at| self.name(*at as usize) == name)
                .map(|at| *at as usize),
            None => {
                let at = self.halve(|held| held >= name);
                (at < self.len() && self.name(at) == name).then_some(at)
            }
        }
    }

    /// Where a new `name` goes: after every name not above it where the
    /// names are in order, else before the first above it.
    fn place(&self, name: &[u8]) -> usize {
        if self.index.is_some() {
            return (0..self.len())
                .find(|at| self.name(*at) > name)
                .unwrap_or(self.len());
        }
        self.halve(|held| held > name)
    }

    fn push(&mut self, name: &[u8], folder: bool) {
        let at = self.len();
        self.bytes.extend_from_slice(name);
        self.ends.push(end(self.bytes.len()));
        self.folders.push(folder);
        if let Some(mut index) = self.index.take() {
            index.insert_unique(hash(name), end(at), |held| hash(self.name(*held as usize)));
            self.index = Some(index);
        }
    }

    /// Put `name` at `at`, the names after it moving up one.
    fn insert(&mut self, at: usize, name: &[u8], folder: bool) {
        let start = at
            .checked_sub(1)
            .map_or(0, |before| self.ends[before] as usize);
        self.bytes.splice(start..start, name.iter().copied());
        let len = end(name.len());
        for held in &mut self.ends[at..] {
            *held += len;
        }
        self.ends.insert(at, end(start + name.len()));
        self.folders.insert(at, folder);
        self.reindex();
    }

    /// Keep the names `keep` admits, in order.
    fn retain(&mut self, keep: impl Fn(&[u8]) -> bool) {
        let mut kept = Names::default();
        for at in 0..self.len() {
            let name = self.name(at);
            if keep(name) {
                kept.bytes.extend_from_slice(name);
                kept.ends.push(end(kept.bytes.len()));
                kept.folders.push(self.folders[at]);
            }
        }
        kept.index = self.index.take();
        *self = kept;
        self.reindex();
    }

    /// Build the index afresh, where one is kept.
    fn reindex(&mut self) {
        if self.index.is_none() {
            return;
        }
        let mut index = HashTable::with_capacity(self.len());
        for at in 0..self.len() {
            index.insert_unique(hash(self.name(at)), end(at), |held| {
                hash(self.name(*held as usize))
            });
        }
        self.index = Some(index);
    }

    /// Keep an index only where the names are out of name order, the
    /// order halving finds them by.
    fn settle_order(&mut self) {
        if self.ordered() {
            self.index = None;
        } else if self.index.is_none() {
            self.index = Some(HashTable::new());
            self.reindex();
        }
    }
}

/// One folder's listing: its children's names in order, whether each is a
/// folder, when it expires, what kind it is, and what invalidations left
/// to apply.
#[derive(Debug, Default)]
struct Listing {
    children: Names,
    expiry: f64,
    partial: bool,
    window: bool,
    version: Option<Held>,
    /// After an invalidation buried every child: the names added or turned
    /// folder since, the next one to bury.
    fresh: Option<Set<Held>>,
    /// Names an invalidation removed, dropped from `children` when the
    /// list is next read.
    dropped: Set<Held>,
    /// Moved by every change to the listing.
    stamp: u64,
    /// `RAMIndex::observation` when the fetch that listed it began.
    began: u64,
}

impl Listing {
    /// Whether the listing may answer at `now` a reader served no fetch
    /// that began before `since` (`RAMIndex::outdate`).
    fn serves(&self, now: f64, since: u64) -> bool {
        now < self.expiry && self.began >= since
    }

    /// Where the listing names `name`, None where it does not or an
    /// invalidation removed it.
    fn named(&self, name: &[u8]) -> Option<usize> {
        self.children
            .find(name)
            .filter(|_| !self.dropped.contains(name))
    }

    fn flag(&self, name: &[u8]) -> Option<bool> {
        self.named(name).map(|at| self.children.folders[at])
    }
}

/// Bury `names` in `folder`'s tombstones, each marked a folder where its
/// listing, a listing of its own, a shed that dropped one or its row says
/// so.
fn bury<'n, R>(
    listings: &Map<Held, Listing>,
    entries: &Entries<R>,
    shed: &Set<Held>,
    tombstones: &mut Map<Held, Names>,
    folder: &[u8],
    names: impl IntoIterator<Item = &'n [u8]>,
) {
    let mut names = names.into_iter().peekable();
    if names.peek().is_none() {
        return;
    }
    let prefix = prefix_of(folder);
    let mut key = prefix.clone();
    let listing = listings.get(folder);
    let buried = tombstones.entry_ref(folder).or_insert_with(Names::indexed);
    for name in names {
        let at = buried.find(name);
        if at.is_some_and(|at| buried.folders[at]) {
            continue;
        }
        key.truncate(prefix.len());
        key.extend_from_slice(name);
        let folder_child = listing
            .and_then(|listing| listing.flag(name))
            .unwrap_or(false)
            || listings.contains_key(&key[..])
            || shed.contains(&key[..])
            || entries.get(&key).is_some_and(|row| row.dir);
        match at {
            Some(at) => buried.folders[at] = folder_child,
            None => buried.push(name, folder_child),
        }
    }
}

/// The paths observed to exist, each under the number
/// `RAMIndex::observation` gave its latest observation, so a listing
/// fetched after a token was taken is refused only when an observation
/// since then names a child it leaves out. A store-wide change refuses
/// every earlier token.
#[derive(Debug, Default)]
struct Observed {
    /// Each path's latest number.
    newest: Map<Held, u64>,
    /// Each path under its latest number, so a path observed again moves
    /// rather than counting twice against the bounds.
    order: BTreeMap<u64, Held>,
    /// The bytes the paths in `order` hold.
    bytes: usize,
    /// No token below this is checked: a store-wide change or a forgotten
    /// observation came after it.
    refused_below: u64,
}

impl Observed {
    fn note(&mut self, path: &[u8], number: u64) {
        match self.newest.insert(path.into(), number) {
            Some(older) => {
                self.order.remove(&older);
            }
            None => self.bytes += path.len(),
        }
        self.order.insert(number, path.into());
        while self.order.len() > OBSERVED_PATHS || self.bytes > OBSERVED_BYTES {
            let Some((oldest, path)) = self.order.pop_first() else {
                break;
            };
            self.newest.remove(&path);
            self.bytes -= path.len();
            self.refused_below = self.refused_below.max(oldest);
        }
    }

    fn refuse_below(&mut self, number: u64) {
        self.newest.clear();
        self.order.clear();
        self.bytes = 0;
        self.refused_below = number;
    }

    /// Whether a listing of `folder` fetched after `token` was taken holds
    /// every child a path observed below the folder since then sits at or
    /// under, each as a directory where the path lies deeper; `named` gives
    /// each child the listing holds and whether it is a directory.
    fn admits<'a>(
        &self,
        token: u64,
        folder: &[u8],
        named: impl Iterator<Item = (&'a [u8], bool)>,
    ) -> bool {
        if token < self.refused_below {
            return false;
        }
        let mut wanted: Map<&[u8], bool> = Map::default();
        for path in self
            .order
            .range((Bound::Excluded(token), Bound::Unbounded))
            .map(|(_, path)| path)
        {
            if let Some((child, deeper)) = child_below(folder, path) {
                *wanted.entry(child).or_default() |= deeper;
            }
        }
        for (name, dir) in named {
            if wanted.is_empty() {
                break;
            }
            if wanted.remove(name).is_some_and(|deeper| deeper && !dir) {
                return false;
            }
        }
        wanted.is_empty()
    }
}

/// The child of `folder` that `path` sits at or under, and whether `path`
/// lies deeper than it; None when `path` is not below `folder`.
fn child_below<'p>(folder: &[u8], path: &'p [u8]) -> Option<(&'p [u8], bool)> {
    let rest = match folder {
        b"/" => path.strip_prefix(b"/")?,
        _ => path.strip_prefix(folder)?.strip_prefix(b"/")?,
    };
    if rest.is_empty() {
        return None;
    }
    Some(match rest.iter().position(|c| *c == SLASH) {
        Some(at) => (&rest[..at], true),
        None => (rest, false),
    })
}

/// The in-memory index: each path's row, each folder's listing and the
/// tombstones a complete re-list diffs against. An invalidation in a large
/// folder buries what changed since the last one. The host keeps the rows
/// and takes back individual replacements and removals in `released`.
/// Clearing the entire store drops all rows together on both sides.
/// A folder holds its children by name, so a key's bytes are held once.
/// Past its row limit the index sheds the folders used longest ago
/// (`shed`).
#[derive(Debug)]
pub struct RAMIndex<R> {
    ttl: f64,
    observation: u64,
    observed: Observed,
    /// The observations the latest `DROPS_KEPT` `outdate`s gave, oldest first.
    outdated: VecDeque<u64>,
    /// The latest `outdate` no longer among them. What came before it is in
    /// no known order.
    forgotten: u64,
    /// The last stamp a listing was given.
    stamps: u64,
    entries: Entries<R>,
    listings: Map<Held, Listing>,
    /// Each folder's tombstones: each child its last full knowledge named,
    /// and whether it was a folder, in the order they were buried.
    tombstones: Map<Held, Names>,
    /// Rows replaced or dropped since the host last took them.
    pub released: Vec<R>,
    /// The most rows held before a write sheds folders, None for no bound.
    limit: Option<usize>,
    /// The row count past which a write sheds: the limit, or more after a
    /// shed that had to keep a folder holding more than it freed.
    shed_past: usize,
    /// When each folder holding rows or a listing was last listed or
    /// written, as a count of uses; kept only under a limit.
    used: Map<Held, u64>,
    /// The last use counted.
    uses: u64,
    /// The folders a shed dropped and nothing has listed since, which
    /// `holds_subtree` still counts.
    shed: Set<Held>,
}

impl<R> RAMIndex<R> {
    /// Args: `ttl`, the seconds a listing lives when its writer names no
    /// expiry.
    pub fn new(ttl: f64) -> Self {
        Self {
            ttl,
            observation: 0,
            observed: Observed::default(),
            outdated: VecDeque::new(),
            forgotten: 0,
            stamps: 0,
            entries: Entries::new(),
            listings: Map::default(),
            tombstones: Map::default(),
            released: Vec::new(),
            limit: None,
            shed_past: usize::MAX,
            used: Map::default(),
            uses: 0,
            shed: Set::default(),
        }
    }

    pub fn ttl(&self) -> f64 {
        self.ttl
    }

    /// Bound the rows held at `rows`, None for no bound.
    pub fn set_limit(&mut self, rows: Option<usize>) {
        self.limit = rows;
        self.shed_past = rows.unwrap_or(usize::MAX);
    }

    /// Count a use of `folder`, listed or written, under a limit. Past
    /// twice the folders listed, the uses of folders holding no listing
    /// are forgotten, which a shed reads as used longest ago, so a
    /// folder's record never outlives the index's own size.
    fn use_folder(&mut self, folder: &[u8]) {
        if self.limit.is_none() {
            return;
        }
        self.uses += 1;
        let at = self.uses;
        match self.used.get_mut(folder) {
            Some(last) => *last = at,
            None => {
                self.used.insert(folder.into(), at);
                self.bound_used();
            }
        }
    }

    /// Past twice the listings held (and `USED_SLACK`), forget the uses of
    /// folders holding no listing; asked whenever a use is added or a
    /// listing goes.
    fn bound_used(&mut self) {
        if self.used.len() > 2 * self.listings.len() + USED_SLACK {
            let listings = &self.listings;
            self.used.retain(|key, _| listings.contains_key(key));
        }
    }

    /// A folder listed again is no longer one a shed dropped.
    fn listed(&mut self, folder: &[u8]) {
        if !self.shed.is_empty() {
            self.shed.remove(folder);
        }
    }

    /// Past the row limit, drop the folders used longest ago until a
    /// quarter of the limit is free, each as `invalidate_dir` drops one:
    /// its listing and every row it holds go, and the names it listed stay
    /// as tombstones, so its next complete listing still reports what
    /// left. `keep`, the folder the write was in, stays with every folder
    /// above it, so a listing and the seeds below it one fetch writes keep
    /// each other; when they alone hold more than a shed can free, the
    /// next shed waits for a quarter of the limit more rows. A shed that
    /// drops a listing refuses every refill taken before it, as a newer
    /// listing it dropped no longer stands in an older fetch's way.
    fn shed(&mut self, keep: &[u8]) {
        let rows = self.entries.table.len();
        let Some(limit) = self.limit.filter(|_| rows > self.shed_past) else {
            return;
        };
        let target = limit - limit / 4;
        let mut held: Map<&[u8], usize> = Map::default();
        for row in self.entries.iter() {
            *held.entry(folder_of(&row.key)).or_default() += 1;
        }
        let listings = &self.listings;
        self.used
            .retain(|folder, _| held.contains_key(&folder[..]) || listings.contains_key(folder));
        let mut order: Vec<(u64, &[u8], usize)> = held
            .iter()
            .filter(|(folder, _)| !under_path(keep, folder))
            .map(|(folder, count)| {
                let last = self.used.get(*folder).copied().unwrap_or(0);
                (last, *folder, *count)
            })
            .collect();
        order.sort_unstable();
        let mut left = rows;
        let mut doomed: Set<Held> = Set::default();
        for (_, folder, count) in order {
            if left <= target {
                break;
            }
            left -= count;
            doomed.insert(folder.into());
        }
        drop(held);
        let mut listed = false;
        for folder in &doomed {
            self.bury_listed(folder);
            if self.listings.remove(folder).is_some() {
                self.shed.insert(folder.clone());
                listed = true;
            }
            self.used.remove(folder);
        }
        if listed {
            self.refuse_refills();
        }
        for row in self
            .entries
            .table
            .extract_if(|row| doomed.contains(folder_of(&row.key)))
        {
            self.released.push(row.row);
        }
        self.shed_past = limit.max(self.entries.table.len() + limit / 4);
        self.bound_used();
    }

    /// A stamp no listing has held.
    fn stamp(&mut self) -> u64 {
        self.stamps += 1;
        self.stamps
    }

    fn set_row(&mut self, key: &[u8], row: R, dir: bool) {
        if let Some(old) = self.entries.set(key, row, dir) {
            self.released.push(old);
        }
        self.use_folder(folder_of(key));
    }

    fn drop_row(&mut self, key: &[u8]) {
        if let Some(old) = self.entries.remove(key) {
            self.released.push(old.row);
            self.lower_shed_past();
        }
    }

    /// After rows go, bring the shed threshold back toward the limit: the
    /// allowance a shed gave an oversized folder lasts only while the rows
    /// that needed it remain.
    fn lower_shed_past(&mut self) {
        if let Some(limit) = self.limit {
            let room = limit.max(self.entries.table.len() + limit / 4);
            self.shed_past = self.shed_past.min(room);
        }
    }

    /// Whether `key` is known as a folder: its row says so, or a shed
    /// dropped its listing.
    fn is_folder(&self, key: &[u8]) -> bool {
        self.entries.get(key).is_some_and(|row| row.dir) || self.shed.contains(key)
    }

    /// Bury `names` in `folder`'s tombstones.
    fn bury<'n>(&mut self, folder: &[u8], names: impl IntoIterator<Item = &'n [u8]>) {
        bury(
            &self.listings,
            &self.entries,
            &self.shed,
            &mut self.tombstones,
            folder,
            names,
        );
    }

    /// Bury every child `folder`'s listing names.
    fn bury_listed(&mut self, folder: &[u8]) {
        if !self.compact(folder) {
            return;
        }
        let listing = &self.listings[folder];
        bury(
            &self.listings,
            &self.entries,
            &self.shed,
            &mut self.tombstones,
            folder,
            listing.children.names(),
        );
    }

    /// Drop from `folder`'s listing the names invalidations removed since
    /// it was last read: whether the folder holds a listing.
    fn compact(&mut self, folder: &[u8]) -> bool {
        let Some(listing) = self.listings.get_mut(folder) else {
            return false;
        };
        if !listing.dropped.is_empty() {
            let dropped = std::mem::take(&mut listing.dropped);
            listing.children.retain(|name| !dropped.contains(name));
        }
        true
    }

    /// Merge a snapshot: rows by path, each listed folder's children's
    /// keys, the time the listings expire and the version they were read
    /// at. A child is kept by its name in its folder.
    pub fn seed(
        &mut self,
        entries: Vec<(&[u8], R, bool)>,
        children: Vec<(&[u8], Vec<&[u8]>)>,
        expires_at: f64,
        version: Option<&[u8]>,
    ) {
        let mut dirs = Vec::new();
        for (path, row, dir) in entries {
            if dir {
                dirs.push(path);
            }
            self.set_row(path, row, dir);
        }
        for key in dirs {
            self.touch(key);
        }
        for (folder, keys) in &children {
            let prefix = prefix_of(folder);
            let mut names = Names::indexed();
            for key in keys {
                if let Some(name) = key.strip_prefix(prefix.as_slice()) {
                    names.push(name, false);
                }
            }
            names.settle_order();
            let stamp = self.stamp();
            self.listings.insert(
                (*folder).into(),
                Listing {
                    children: names,
                    expiry: expires_at,
                    version: version.map(Into::into),
                    stamp,
                    began: self.observation,
                    ..Listing::default()
                },
            );
        }
        for (folder, _) in &children {
            let prefix = prefix_of(folder);
            let mut key = prefix.clone();
            let flags: Vec<bool> = self.listings[*folder]
                .children
                .names()
                .map(|name| {
                    key.truncate(prefix.len());
                    key.extend_from_slice(name);
                    self.listings.contains_key(&key[..]) || self.is_folder(&key)
                })
                .collect();
            if let Some(listing) = self.listings.get_mut(*folder) {
                listing.children.folders = flags;
            }
        }
        for (folder, _) in &children {
            self.remember_directory(folder);
            self.listed(folder);
            self.use_folder(folder);
        }
        self.shed(b"");
    }

    pub fn get(&self, key: &[u8]) -> Option<&Row<R>> {
        self.entries.get(key)
    }

    /// Every row, in no order.
    pub fn entries(&self) -> impl Iterator<Item = (&[u8], &Row<R>)> {
        self.entries.iter().map(|row| (&row.key[..], row))
    }

    /// Keep a row no listing named; a folder turned file is buried in its
    /// parent first.
    pub fn put(&mut self, key: &[u8], row: R, dir: bool) {
        if self.is_folder(key) && !dir {
            let (folder, name) = split(key);
            self.bury(folder, [name]);
        }
        self.set_row(key, row, dir);
        if dir {
            self.touch(key);
        }
        self.shed(folder_of(key));
    }

    /// Keep a row a create just made, named in its parent's listing: a
    /// live listing gains the name in order and stays what it was; with
    /// none a reader `since` may be served, the parent gets a partial
    /// listing naming the one entry.
    pub fn add_entry(
        &mut self,
        key: &[u8],
        row: R,
        dir: bool,
        expired_at: Option<f64>,
        now: f64,
        since: u64,
    ) {
        let (folder, name) = split(key);
        let held = self.compact(folder);
        let listing = self.listings.get(folder);
        let was_folder = self.is_folder(key)
            || listing
                .and_then(|listing| listing.flag(name))
                .unwrap_or(false);
        let stale = !held || listing.is_none_or(|listing| !listing.serves(now, since));
        if stale {
            self.bury_listed(folder);
        }
        let stamp = self.stamp();
        if was_folder && !dir {
            self.bury(folder, [name]);
            if let Some(listing) = self.listings.get_mut(folder) {
                listing.partial = true;
                listing.window = false;
                listing.version = None;
            }
        }
        self.set_row(key, row, dir);
        if stale {
            let lifetime = now + self.ttl;
            let mut children = Names::default();
            children.push(name, dir);
            self.listings.insert(
                folder.into(),
                Listing {
                    children,
                    expiry: expired_at.map_or(lifetime, |at| lifetime.min(at)),
                    partial: true,
                    stamp,
                    began: self.observation,
                    ..Listing::default()
                },
            );
            self.listed(folder);
            self.touch(folder);
        } else if let Some(listing) = self.listings.get_mut(folder) {
            listing.stamp = stamp;
            match listing.named(name) {
                Some(at) => listing.children.folders[at] = dir,
                None => {
                    let at = listing.children.place(name);
                    listing.children.insert(at, name, dir);
                    if let Some(fresh) = listing.fresh.as_mut() {
                        fresh.insert(name.into());
                    }
                }
            }
        }
        if dir {
            self.touch(key);
        }
        self.shed(folder);
    }

    /// Replace a row that is there, without renewing its listing: false
    /// when none is.
    pub fn replace(&mut self, key: &[u8], row: R, dir: bool) -> bool {
        if !self.entries.contains(key) {
            return false;
        }
        self.set_row(key, row, dir);
        if dir {
            self.touch(key);
        }
        true
    }

    /// Check the walk budget before copying a wide directory's child paths.
    pub(super) fn listing_over(&self, path: &[u8], now: f64, since: u64, room: usize) -> bool {
        self.listings.get(path).is_some_and(|listing| {
            listing.serves(now, since)
                && !listing.partial
                && !listing.window
                && listing.children.len().saturating_sub(listing.dropped.len()) > room
        })
    }

    /// A live name-ordered level can be sliced before constructing host
    /// paths. Leave windows and backends with a different order to readdir.
    pub(super) fn ordered_level(
        &mut self,
        path: &[u8],
        now: f64,
        since: u64,
        cap: usize,
    ) -> Option<Vec<Text>> {
        let listing = self.listings.get(path)?;
        if !listing.serves(now, since)
            || listing.partial
            || listing.window
            || listing.children.index.is_some()
        {
            return None;
        }
        self.use_folder(path);
        let prefix = prefix_of(path);
        let listing = &self.listings[path];
        Some(
            listing
                .children
                .names()
                .filter(|name| !listing.dropped.contains(*name))
                .take(cap)
                .map(|name| [prefix.as_slice(), name].concat())
                .collect(),
        )
    }

    /// A folder's listing; given `child`, narrowed to that one key where
    /// the listing names it. One whose fetch began before `since` is as
    /// expired as one past its expiry.
    pub fn list_dir(&mut self, path: &[u8], child: Option<&[u8]>, now: f64, since: u64) -> Listed {
        match self.listings.get(path) {
            None => return Listed::Missing,
            Some(listing) if !listing.serves(now, since) => return Listed::Expired,
            Some(_) => {}
        }
        self.use_folder(path);
        let prefix = prefix_of(path);
        let children = match child {
            None => {
                self.compact(path);
                self.listings[path]
                    .children
                    .names()
                    .map(|name| [prefix.as_slice(), name].concat())
                    .collect()
            }
            Some(child) => child
                .strip_prefix(prefix.as_slice())
                .filter(|name| self.listings[path].named(name).is_some())
                .map(|_| vec![child.to_vec()])
                .unwrap_or_default(),
        };
        let listing = &self.listings[path];
        Listed::Held {
            children,
            version: listing.version.as_deref().map(<[u8]>::to_vec),
            partial: listing.partial,
            window: listing.window,
            stamp: listing.stamp,
        }
    }

    /// The one listing write a complete, partial or refilled listing goes
    /// through: the children a complete listing no longer names, None for
    /// a `refill` token an observation has retired.
    #[allow(clippy::too_many_arguments)]
    pub fn set_dir(
        &mut self,
        path: &[u8],
        entries: Vec<(&[u8], R, bool)>,
        expired_at: Option<f64>,
        partial: bool,
        evict: bool,
        excluded: &[&[u8]],
        version: Option<&[u8]>,
        refill: Option<&[u8]>,
        now: f64,
    ) -> Option<Vec<Evicted>> {
        let began = match refill {
            None => Some(self.observation),
            Some(token) => self.refill_began(token, path, &entries),
        };
        let Some(began) = began else {
            for (_, row, _) in entries {
                self.released.push(row);
            }
            return None;
        };
        let exp = expired_at.unwrap_or(now + self.ttl);
        let prefix = prefix_of(path);
        let mut key = prefix.clone();
        let len = entries.iter().map(|(name, _, _)| name.len()).sum();
        let mut kids = Names::with_room(entries.len(), len);
        let mut rows: Vec<R> = Vec::with_capacity(entries.len());
        for (name, row, dir) in entries {
            match kids.find(name) {
                Some(at) => {
                    self.released.push(std::mem::replace(&mut rows[at], row));
                    kids.folders[at] = dir;
                }
                None => {
                    kids.push(name, dir);
                    rows.push(row);
                }
            }
        }
        let mut gone = Vec::new();
        if partial {
            self.bury_listed(path);
            let (listings, entries, shed) = (&self.listings, &self.entries, &self.shed);
            let folders = kids.names().filter(|name| {
                key.truncate(prefix.len());
                key.extend_from_slice(name);
                listings.contains_key(&key[..])
                    || shed.contains(&key[..])
                    || entries.get(&key).is_some_and(|row| row.dir)
            });
            bury(
                &self.listings,
                &self.entries,
                &self.shed,
                &mut self.tombstones,
                path,
                folders,
            );
        } else {
            let buried = self.tombstones.remove(path).unwrap_or_default();
            if evict {
                self.compact(path);
                gone = self.evict(path, &prefix, &kids, &buried, excluded);
            }
        }
        for (at, row) in rows.into_iter().enumerate() {
            key.truncate(prefix.len());
            key.extend_from_slice(kids.name(at));
            let dir = kids.folders[at];
            self.set_row(&key, row, dir);
        }
        kids.settle_order();
        let stamp = self.stamp();
        self.listings.insert(
            path.into(),
            Listing {
                children: kids,
                stamp,
                began,
                expiry: exp,
                partial,
                window: !(partial || evict),
                version: if partial {
                    None
                } else {
                    version.map(Into::into)
                },
                ..Listing::default()
            },
        );
        self.remember_directory(path);
        self.listed(path);
        self.use_folder(path);
        self.shed(path);
        Some(gone)
    }

    /// Report lost children in listing order and prune their subtrees in
    /// a single pass over the store, regardless of how many siblings left.
    fn evict(
        &mut self,
        path: &[u8],
        prefix: &[u8],
        kids: &Names,
        buried: &Names,
        excluded: &[&[u8]],
    ) -> Vec<Evicted> {
        let listing = self.listings.get(path);
        let overlap = listing.is_some() || buried.len() != 0;
        let listed = listing.into_iter().flat_map(|listing| {
            listing
                .children
                .names()
                .zip(listing.children.folders.iter().copied())
        });
        let other = buried.names().chain(kids.names()).map(|name| (name, false));
        let mut seen = Set::default();
        let mut key = prefix.to_vec();
        let mut gone = Vec::new();
        for (name, listed_folder) in listed.chain(other) {
            if overlap && !seen.insert(name) {
                continue;
            }
            let row = kids.find(name);
            if row.is_some_and(|at| kids.folders[at]) {
                continue;
            }
            key.truncate(prefix.len());
            key.extend_from_slice(name);
            let folder = listed_folder
                || buried.find(name).is_some_and(|at| buried.folders[at])
                || self.listings.contains_key(&key[..])
                || self.is_folder(&key);
            if (row.is_none() || folder) && !excluded_from(&key, excluded) {
                gone.push(Evicted {
                    path: key.clone(),
                    folder,
                });
            }
        }
        drop(seen);
        let mut roots = Set::default();
        for child in &gone {
            if child.folder {
                roots.insert(rstrip_slash(&child.path));
            } else {
                self.drop_row(&child.path);
            }
        }
        if !roots.is_empty() {
            // Look at most one byte past the longest root, so a sibling
            // such as /d10 cannot be truncated to /d1.
            let limit = roots.iter().map(|root| root.len() + 1).max().unwrap_or(0);
            self.prune(false, |key| {
                if !key.starts_with(prefix) {
                    return false;
                }
                let mut path = &key[..key.len().min(limit)];
                while !roots.contains(path) {
                    let Some(at) = path.iter().rposition(|c| *c == SLASH) else {
                        return false;
                    };
                    path = &path[..at];
                }
                !excluded_from(key, excluded)
            });
        }
        drop(roots);
        gone
    }

    /// Queue a child that may have turned folder for the next invalidation
    /// of its parent to bury, as burying every child would.
    fn touch(&mut self, key: &[u8]) {
        let (parent, name) = split(key);
        if let Some(listing) = self.listings.get_mut(parent)
            && listing.named(name).is_some()
            && let Some(fresh) = listing.fresh.as_mut()
        {
            fresh.insert(name.into());
        }
    }

    /// The names `fresh` holds, in the folder's order, the order burying
    /// every child would bury them in.
    fn since(&mut self, folder: &[u8], fresh: &Set<Held>) -> Vec<Held> {
        if fresh.len() < 2 {
            return fresh.iter().cloned().collect();
        }
        if !self.compact(folder) {
            return Vec::new();
        }
        self.listings[folder]
            .children
            .names()
            .filter(|name| fresh.contains(*name))
            .map(Into::into)
            .collect()
    }

    fn remember_directory(&mut self, path: &[u8]) {
        let path = rstrip_slash(path);
        if path.is_empty() {
            return;
        }
        let (parent, name) = split(path);
        if let Some(listing) = self.listings.get_mut(parent)
            && let Some(at) = listing.named(name)
        {
            listing.children.folders[at] = true;
        }
        if let Some(buried) = self.tombstones.get_mut(parent)
            && let Some(at) = buried.find(name)
        {
            buried.folders[at] = true;
        }
    }

    /// The token a fetch captures before it lists, which a later
    /// observation of a child its listing leaves out retires.
    pub fn refill_token(&self) -> u64 {
        self.observation
    }

    /// When the fetch that took `token` began, None where the listing of
    /// `folder` it brought may not be kept: a store-wide change since, a
    /// child observed in the folder since that `entries` leave out, or a
    /// listing held that was fetched after an `outdate` it began before,
    /// however many came since; past `DROPS_KEPT`, any fetched later.
    fn refill_began(
        &self,
        token: &[u8],
        folder: &[u8],
        entries: &[(&[u8], R, bool)],
    ) -> Option<u64> {
        let token = std::str::from_utf8(token).ok()?.parse::<u64>().ok()?;
        let newer = self.listings.get(folder).is_some_and(|held| {
            token < held.began
                && (token < self.forgotten
                    || self
                        .outdated
                        .iter()
                        .rev()
                        .take_while(|at| token < **at)
                        .any(|at| *at <= held.began))
        });
        (token <= self.observation
            && !newer
            && self.observed.admits(
                token,
                folder,
                entries.iter().map(|(name, _, dir)| (*name, *dir)),
            ))
        .then_some(token)
    }

    /// Outdate every listing whose fetch began before now, one still in
    /// flight included: the `since` a later reader asks with. A reader that
    /// was there before asks with the one it had, and is served them on.
    pub fn outdate(&mut self) -> u64 {
        self.observation += 1;
        self.outdated.push_back(self.observation);
        if self.outdated.len() > DROPS_KEPT
            && let Some(oldest) = self.outdated.pop_front()
        {
            self.forgotten = oldest;
        }
        self.observation
    }

    /// Note each path seen to exist, for the refills in flight, and expire
    /// the complete listings it contradicts: a live listing of its folder
    /// that leaves it out.
    pub fn invalidate_missing(&mut self, paths: &[&[u8]], now: f64) -> bool {
        let mut changed = false;
        for path in paths {
            self.observation += 1;
            self.observed.note(path, self.observation);
            let (folder, name) = split(path);
            let Some(listing) = self.listings.get_mut(folder) else {
                continue;
            };
            if now >= listing.expiry
                || listing.partial
                || listing.window
                || listing.named(name).is_some()
            {
                continue;
            }
            listing.expiry = 0.0;
            listing.version = None;
            self.stamps += 1;
            listing.stamp = self.stamps;
            changed = true;
        }
        changed
    }

    /// Refuse every refill token taken before now.
    fn refuse_refills(&mut self) {
        self.observation += 1;
        self.observed.refuse_below(self.observation);
    }

    /// Drop a changed row and demote its parent's listing to partial,
    /// keeping its siblings, its expiry and its deletion history.
    pub fn invalidate_entry(&mut self, key: &[u8]) {
        let (folder, name) = split(key);
        let fresh = self
            .listings
            .get_mut(folder)
            .and_then(|listing| listing.fresh.take());
        match fresh {
            None => self.bury_listed(folder),
            Some(fresh) => {
                let since = self.since(folder, &fresh);
                if let Some(listing) = self.listings.get_mut(folder) {
                    listing.fresh = Some(fresh);
                }
                self.bury(folder, since.iter().map(|name| &name[..]));
            }
        }
        if self.listings.contains_key(key) || self.is_folder(key) {
            self.bury(folder, [name]);
        }
        self.drop_row(key);
        let stamp = self.stamp();
        if let Some(listing) = self.listings.get_mut(folder) {
            listing.stamp = stamp;
            listing.fresh = Some(Set::default());
            if listing.named(name).is_some() {
                listing.dropped.insert(name.into());
            }
            listing.partial = true;
            listing.window = false;
            listing.version = None;
        }
    }

    /// Drop the rows of the children `folder`'s tombstones name, the
    /// rows a listing a shed dropped named.
    fn drop_buried_rows(&mut self, folder: &[u8]) {
        let Some(buried) = self.tombstones.get(folder) else {
            return;
        };
        let prefix = prefix_of(folder);
        let keys: Vec<Text> = buried
            .names()
            .map(|name| [prefix.as_slice(), name].concat())
            .collect();
        for key in keys {
            self.drop_row(&key);
        }
    }

    /// Drop one folder's listing and its children's rows, burying them. A
    /// folder a shed dropped loses the rows of the names it had listed,
    /// and no longer counts as held.
    pub fn invalidate_dir(&mut self, path: &[u8]) {
        self.bury_listed(path);
        self.used.remove(path);
        if self.shed.remove(path) {
            self.drop_buried_rows(path);
        }
        let Some(listing) = self.listings.remove(path) else {
            return;
        };
        self.bound_used();
        let prefix = prefix_of(path);
        let mut key = prefix.clone();
        for name in listing.children.names() {
            key.truncate(prefix.len());
            key.extend_from_slice(name);
            self.drop_row(&key);
        }
    }

    /// Drop `path` and everything below it, save the nested mounts
    /// `excluded`; `remember` buries what each listing held first.
    pub fn invalidate_prefix(&mut self, path: &[u8], excluded: &[&[u8]], remember: bool) {
        self.refuse_refills();
        if remember {
            let folders: Vec<Held> = self
                .listings
                .keys()
                .filter(|folder| under_path(folder, path) && !excluded_from(folder, excluded))
                .cloned()
                .collect();
            for folder in folders {
                self.bury_listed(&folder);
            }
        }
        self.prune(true, |key| {
            under_path(key, path) && !excluded_from(key, excluded)
        });
    }

    /// Whether a listing is held at `path` or anywhere below it, live or
    /// not, or was until a shed dropped it: the cleanup of a removed
    /// folder asks this, and a shed changes no answer.
    pub fn holds_subtree(&self, path: &[u8]) -> bool {
        self.listings.keys().any(|key| under_path(key, path))
            || self.shed.iter().any(|key| under_path(key, path))
    }

    fn prune(&mut self, keep_tombstones: bool, doomed: impl Fn(&[u8]) -> bool) {
        if !keep_tombstones {
            self.tombstones.retain(|key, _| !doomed(key));
        }
        for row in self.entries.table.extract_if(|row| doomed(&row.key)) {
            self.released.push(row.row);
        }
        self.listings.retain(|key, _| !doomed(key));
        self.used.retain(|key, _| !doomed(key));
        self.shed.retain(|key| !doomed(key));
        self.lower_shed_past();
        self.bound_used();
    }

    /// Expire every listing without dropping it, so a lookup tells an
    /// invalidated store from an empty one.
    pub fn invalidate(&mut self, now: f64) {
        self.refuse_refills();
        for listing in self.listings.values_mut() {
            listing.expiry = now - 1.0;
        }
    }

    /// Drop the tables without collecting every slot for the host. Retire
    /// refills in flight and never reuse a stamp a gate has already seen.
    pub fn clear(&mut self) {
        let limit = self.limit;
        *self = Self {
            observation: self.observation,
            outdated: std::mem::take(&mut self.outdated),
            forgotten: self.forgotten,
            stamps: self.stamps,
            ..Self::new(self.ttl)
        };
        self.set_limit(limit);
        self.refuse_refills();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(keys: &[Text]) -> Vec<String> {
        keys.iter()
            .map(|key| String::from_utf8(key.clone()).unwrap())
            .collect()
    }

    fn entries(listed: &Listed) -> Vec<String> {
        names(listed.entries().expect("a complete listing"))
    }

    fn set(store: &mut RAMIndex<u32>, path: &str, rows: &[(&str, bool)], now: f64) -> Vec<Evicted> {
        let rows = rows
            .iter()
            .enumerate()
            .map(|(at, (name, dir))| (name.as_bytes(), at as u32, *dir))
            .collect();
        store
            .set_dir(
                path.as_bytes(),
                rows,
                None,
                false,
                true,
                &[],
                None,
                None,
                now,
            )
            .unwrap()
    }

    #[test]
    fn clear_drops_slot_storage_and_keeps_stamps_distinct() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("f", false)], 0.0);
        set(&mut store, "/d", &[("f", false)], 1.0);
        let token = store.refill_token();
        let stamp = store.stamps;
        assert!(!store.released.is_empty());
        store.clear();
        assert_eq!(store.released.capacity(), 0);
        assert!(store.get(b"/d/f").is_none());
        assert!(!store.holds_subtree(b"/d"));
        assert_ne!(store.refill_token(), token);
        set(&mut store, "/d", &[("g", false)], 2.0);
        assert!(store.stamps > stamp);
    }

    fn four(store: &mut RAMIndex<u32>, path: &str, now: f64) -> Vec<Evicted> {
        set(
            store,
            path,
            &[("a", false), ("b", false), ("c", false), ("d", false)],
            now,
        )
    }

    #[test]
    fn past_its_limit_the_index_sheds_the_folders_used_longest_ago() {
        let mut store = RAMIndex::new(10.0);
        store.set_limit(Some(12));
        four(&mut store, "/a", 0.0);
        four(&mut store, "/b", 0.0);
        four(&mut store, "/c", 0.0);
        assert!(store.released.is_empty());
        assert!(store.list_dir(b"/a", None, 1.0, 0).entries().is_some());
        four(&mut store, "/d", 1.0);
        assert_eq!(store.entries().count(), 8);
        assert_eq!(store.released.len(), 8);
        for folder in [&b"/b"[..], b"/c"] {
            assert_eq!(store.list_dir(folder, None, 1.0, 0), Listed::Missing);
            assert!(store.get(&[folder, b"/a"].concat()).is_none());
        }
        for folder in [&b"/a"[..], b"/d"] {
            assert_eq!(
                store
                    .list_dir(folder, None, 1.0, 0)
                    .entries()
                    .unwrap()
                    .len(),
                4
            );
        }
        assert!(store.holds_subtree(b"/b"));
        assert!(store.holds_subtree(b"/"));
        let gone = set(&mut store, "/b", &[("a", false)], 2.0);
        let paths: Vec<_> = gone.iter().map(|child| child.path.clone()).collect();
        assert_eq!(
            paths,
            [b"/b/b".to_vec(), b"/b/c".to_vec(), b"/b/d".to_vec()]
        );
        assert!(!store.shed.contains(&b"/b"[..]));
        assert!(store.shed.contains(&b"/c"[..]));
        store.invalidate_prefix(b"/c", &[], false);
        assert!(!store.holds_subtree(b"/c"));
    }

    #[test]
    fn a_shed_keeps_the_folders_above_the_one_written() {
        let mut store = RAMIndex::new(10.0);
        store.set_limit(Some(4));
        set(
            &mut store,
            "/base",
            &[("base.json", false), ("table", true)],
            0.0,
        );
        set(
            &mut store,
            "/base/table",
            &[("a", false), ("b", false), ("c", false)],
            0.0,
        );
        assert!(store.get(b"/base/base.json").is_some());
        assert!(store.list_dir(b"/base", None, 1.0, 0).entries().is_some());
    }

    #[test]
    fn a_shed_that_drops_a_listing_refuses_older_refills() {
        let mut store = RAMIndex::new(10.0);
        store.set_limit(Some(4));
        let token = store.refill_token().to_string();
        set(&mut store, "/a", &[("x", false), ("y", false)], 0.0);
        set(
            &mut store,
            "/b",
            &[("1", false), ("2", false), ("3", false), ("4", false)],
            0.0,
        );
        assert_eq!(store.list_dir(b"/a", None, 1.0, 0), Listed::Missing);
        let refilled = store.set_dir(
            b"/a",
            vec![(&b"x"[..], 7, false)],
            None,
            false,
            true,
            &[],
            None,
            Some(token.as_bytes()),
            1.0,
        );
        assert!(refilled.is_none());
        assert_eq!(store.list_dir(b"/a", None, 1.0, 0), Listed::Missing);
    }

    #[test]
    fn a_shed_folder_still_reads_as_a_folder() {
        let mut store = RAMIndex::new(10.0);
        store.set_limit(Some(4));
        set(
            &mut store,
            "/d/a",
            &[("1", false), ("2", false), ("3", false), ("4", false)],
            0.0,
        );
        store.put(b"/z/1", 0, false);
        assert!(store.shed.contains(&b"/d/a"[..]));
        let gone = set(&mut store, "/d", &[("a", false)], 1.0);
        assert_eq!(
            gone,
            [Evicted {
                path: b"/d/a".to_vec(),
                folder: true
            }]
        );
    }

    #[test]
    fn invalidating_a_shed_folder_drops_what_came_back_and_its_marker() {
        let mut store = RAMIndex::new(10.0);
        store.set_limit(Some(4));
        set(&mut store, "/a", &[("x", false), ("y", false)], 0.0);
        let four: Vec<String> = (0..4).map(|at| format!("f{at}")).collect();
        let rows: Vec<(&str, bool)> = four.iter().map(|name| (name.as_str(), false)).collect();
        set(&mut store, "/b", &rows, 0.0);
        assert!(store.shed.contains(&b"/a"[..]));
        store.put(b"/a/x", 9, false);
        store.invalidate_dir(b"/a");
        assert!(store.get(b"/a/x").is_none());
        assert!(!store.holds_subtree(b"/a"));
    }

    #[test]
    fn the_shed_threshold_comes_back_once_an_oversized_folder_goes() {
        let mut store = RAMIndex::new(10.0);
        store.set_limit(Some(4));
        let eight: Vec<String> = (0..8).map(|at| format!("f{at}")).collect();
        let rows: Vec<(&str, bool)> = eight.iter().map(|name| (name.as_str(), false)).collect();
        set(&mut store, "/big", &rows, 0.0);
        store.put(b"/x/1", 0, false);
        assert!(store.shed_past > 4);
        store.invalidate_prefix(b"/big", &[], false);
        assert_eq!(store.shed_past, 4);
        let four: Vec<String> = (0..4).map(|at| format!("f{at}")).collect();
        let rows: Vec<(&str, bool)> = four.iter().map(|name| (name.as_str(), false)).collect();
        set(&mut store, "/a", &rows, 1.0);
        set(&mut store, "/b", &rows, 1.0);
        assert_eq!(store.list_dir(b"/a", None, 2.0, 0), Listed::Missing);
    }

    #[test]
    fn a_folder_s_use_is_forgotten_with_it_and_never_kept_unbounded() {
        let row = |store: &mut RAMIndex<u32>, folder: &str| {
            store.put(format!("{folder}/f").as_bytes(), 0, false);
        };
        let mut store = RAMIndex::new(10.0);
        for at in 0..3000 {
            row(&mut store, &format!("/n{at}"));
        }
        assert!(store.used.is_empty());
        store.set_limit(Some(12));
        for at in 0..3000 {
            let folder = format!("/f{at}");
            row(&mut store, &folder);
            store.invalidate_prefix(folder.as_bytes(), &[], false);
        }
        assert!(store.used.len() <= 2 * store.listings.len() + USED_SLACK);
        set(&mut store, "/kept", &[("a", false)], 0.0);
        for at in 0..3000 {
            row(&mut store, &format!("/g{at}"));
        }
        assert!(store.used.len() <= 2 * store.listings.len() + USED_SLACK);
        store.clear();
        let folders: Vec<String> = (0..2000).map(|at| format!("/e{at}")).collect();
        for folder in &folders {
            set(&mut store, folder, &[], 0.0);
        }
        assert_eq!(store.used.len(), 2000);
        for folder in &folders {
            store.invalidate_dir(folder.as_bytes());
        }
        assert!(store.used.is_empty());
        for folder in &folders {
            set(&mut store, folder, &[], 0.0);
        }
        for at in 0..2000 {
            let key = format!("/r{at}/f");
            store.put(key.as_bytes(), 0, false);
            store.invalidate_entry(key.as_bytes());
        }
        for folder in &folders {
            store.invalidate_dir(folder.as_bytes());
        }
        assert!(store.used.len() <= 2 * store.listings.len() + USED_SLACK);
    }

    #[test]
    fn a_shed_keeps_the_folder_written_however_many_rows_it_holds() {
        let mut store = RAMIndex::new(10.0);
        store.set_limit(Some(4));
        set(&mut store, "/a", &[("x", false)], 0.0);
        let names: Vec<String> = (0..8).map(|at| format!("f{at}")).collect();
        let rows: Vec<(&str, bool)> = names.iter().map(|name| (name.as_str(), false)).collect();
        set(&mut store, "/big", &rows, 0.0);
        assert_eq!(store.list_dir(b"/a", None, 1.0, 0), Listed::Missing);
        assert_eq!(store.entries().count(), 8);
        set(&mut store, "/c", &[("y", false)], 1.0);
        assert_eq!(store.entries().count(), 9);
        assert!(store.list_dir(b"/big", None, 1.0, 0).entries().is_some());
        store.clear();
        set(
            &mut store,
            "/e",
            &[("a", false), ("b", false), ("c", false)],
            2.0,
        );
        set(&mut store, "/f", &[("a", false), ("b", false)], 2.0);
        assert_eq!(store.list_dir(b"/e", None, 3.0, 0), Listed::Missing);
    }

    #[test]
    fn keys_split_and_nest_as_both_hosts_split_them() {
        assert_eq!(folder_of(b"/a/b"), b"/a");
        assert_eq!(folder_of(b"/a"), b"/");
        assert_eq!(folder_of(b"/"), b"/");
        assert_eq!(split(b"/a/b"), (&b"/a"[..], &b"b"[..]));
        assert_eq!(split(b"/a"), (&b"/"[..], &b"a"[..]));
        assert!(under_path(b"/data/x/y", b"/data/x"));
        assert!(under_path(b"/data/x", b"/data/x/"));
        assert!(!under_path(b"/data/xy", b"/data/x"));
        assert!(under_path(b"/anything", b"/"));
    }

    #[test]
    fn names_are_found_by_halving_in_order_and_by_index_out_of_it() {
        let mut ordered = Names::indexed();
        for name in ["a", "b", "c"] {
            ordered.push(name.as_bytes(), false);
        }
        ordered.settle_order();
        assert!(ordered.index.is_none());
        assert_eq!(ordered.find(b"b"), Some(1));
        assert_eq!(ordered.find(b"bb"), None);
        assert_eq!(ordered.place(b"ab"), 1);
        ordered.insert(1, b"ab", true);
        assert_eq!(
            ordered.names().collect::<Vec<_>>(),
            [&b"a"[..], b"ab", b"b", b"c"]
        );
        assert!(ordered.folders[1]);
        let mut loose = Names::indexed();
        for name in ["z", "a", "m"] {
            loose.push(name.as_bytes(), false);
        }
        loose.settle_order();
        assert_eq!(loose.find(b"m"), Some(2));
        assert_eq!(loose.place(b"b"), 0);
        loose.retain(|name| name != b"a");
        assert_eq!(loose.find(b"m"), Some(1));
    }

    #[test]
    fn a_complete_listing_names_its_children_until_it_expires() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("b", false), ("a", true)], 0.0);
        assert_eq!(
            entries(&store.list_dir(b"/d", None, 1.0, 0)),
            ["/d/b", "/d/a"]
        );
        assert_eq!(
            entries(&store.list_dir(b"/d", Some(b"/d/a"), 1.0, 0)),
            ["/d/a"]
        );
        assert!(
            store
                .list_dir(b"/d", Some(b"/d/z"), 1.0, 0)
                .entries()
                .unwrap()
                .is_empty()
        );
        assert_eq!(store.list_dir(b"/d", None, 10.0, 0), Listed::Expired);
        assert_eq!(store.list_dir(b"/e", None, 1.0, 0), Listed::Missing);
        assert!(store.get(b"/d/a").unwrap().dir);
    }

    #[test]
    fn a_relist_reports_the_children_gone_and_a_folder_takes_its_subtree() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", true), ("f", false)], 0.0);
        set(&mut store, "/d/a", &[("x", false)], 0.0);
        let gone = set(&mut store, "/d", &[("f", false)], 1.0);
        assert_eq!(
            gone,
            [Evicted {
                path: b"/d/a".to_vec(),
                folder: true
            }]
        );
        assert_eq!(store.list_dir(b"/d/a", None, 1.0, 0), Listed::Missing);
        assert!(store.get(b"/d/a/x").is_none());
        assert_eq!(store.released.len(), 3);
    }

    #[test]
    fn lost_siblings_are_pruned_together_in_order_except_nested_mounts() {
        let mut store = RAMIndex::new(10.0);
        set(
            &mut store,
            "/d",
            &[("d2", true), ("f", false), ("d1", true)],
            0.0,
        );
        set(&mut store, "/d/d1", &[("x", false)], 0.0);
        set(&mut store, "/d/d2", &[("y", false)], 0.0);
        set(&mut store, "/d/d2/pin", &[("z", false)], 0.0);
        set(&mut store, "/d/d10", &[("other", false)], 0.0);
        store.put(b"/d/d1/deep/drop", 9, false);
        let gone = store
            .set_dir(
                b"/d",
                vec![(b"d2", 42, false)],
                None,
                false,
                true,
                &[b"/d/d2/pin"],
                None,
                None,
                1.0,
            )
            .unwrap();
        assert_eq!(
            gone.iter()
                .map(|child| (&child.path[..], child.folder))
                .collect::<Vec<_>>(),
            [(&b"/d/d2"[..], true), (b"/d/f", false), (b"/d/d1", true)]
        );
        assert_eq!(store.released.len(), 6);
        assert_eq!(store.get(b"/d/d2").unwrap().row, 42);
        assert_eq!(store.list_dir(b"/d/d2", None, 1.0, 0), Listed::Missing);
        assert!(!store.holds_subtree(b"/d/d1"));
        assert!(store.get(b"/d/d1/deep/drop").is_none());
        assert_eq!(
            entries(&store.list_dir(b"/d/d2/pin", None, 1.0, 0)),
            ["/d/d2/pin/z"]
        );
        assert!(store.get(b"/d/d2/pin/z").is_some());
        assert!(store.get(b"/d/d10/other").is_some());
    }

    #[test]
    fn partial_results_never_evict_missing_siblings() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", true), ("f", false)], 0.0);
        set(&mut store, "/d/a", &[("x", false)], 0.0);
        let gone = store
            .set_dir(
                b"/d",
                vec![(b"f", 2, false)],
                None,
                true,
                true,
                &[],
                None,
                None,
                1.0,
            )
            .unwrap();
        assert!(gone.is_empty());
        assert!(store.get(b"/d/a/x").is_some());
        assert_eq!(entries(&store.list_dir(b"/d/a", None, 1.0, 0)), ["/d/a/x"]);
        assert_eq!(
            set(&mut store, "/d", &[("f", false)], 2.0),
            [Evicted {
                path: b"/d/a".to_vec(),
                folder: true
            }]
        );
        assert!(store.get(b"/d/a/x").is_none());
    }

    #[test]
    fn a_create_lands_in_order_and_keeps_a_complete_listing_complete() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", false), ("c", false)], 0.0);
        store.add_entry(b"/d/b", 9, false, None, 1.0, 0);
        assert_eq!(
            entries(&store.list_dir(b"/d", None, 1.0, 0)),
            ["/d/a", "/d/b", "/d/c"]
        );
        store.add_entry(b"/e/x", 9, false, None, 1.0, 0);
        let listed = store.list_dir(b"/e", None, 1.0, 0);
        assert_eq!(names(listed.partial_entries().unwrap()), ["/e/x"]);
    }

    #[test]
    fn a_create_in_a_folder_out_of_name_order_lands_before_the_first_name_after_it() {
        let mut store = RAMIndex::new(10.0);
        set(
            &mut store,
            "/d",
            &[("z", false), ("a", false), ("m", false)],
            0.0,
        );
        store.add_entry(b"/d/b", 9, false, None, 1.0, 0);
        assert_eq!(
            entries(&store.list_dir(b"/d", None, 1.0, 0)),
            ["/d/b", "/d/z", "/d/a", "/d/m"]
        );
        assert_eq!(
            entries(&store.list_dir(b"/d", Some(b"/d/m"), 1.0, 0)),
            ["/d/m"]
        );
    }

    #[test]
    fn an_invalidated_entry_demotes_its_folder_and_a_relist_buries_it() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", false), ("b", false)], 0.0);
        store.invalidate_entry(b"/d/a");
        let listed = store.list_dir(b"/d", None, 1.0, 0);
        assert_eq!(names(listed.partial_entries().unwrap()), ["/d/b"]);
        let gone = set(&mut store, "/d", &[("b", false)], 1.0);
        let paths: Vec<Text> = gone.into_iter().map(|evicted| evicted.path).collect();
        assert_eq!(names(&paths), ["/d/a"]);
    }

    fn refill(
        store: &mut RAMIndex<u32>,
        path: &str,
        names: &[&str],
        token: u64,
        now: f64,
    ) -> Option<Vec<Evicted>> {
        let rows = names
            .iter()
            .enumerate()
            .map(|(at, name)| match name.strip_suffix('/') {
                Some(dir) => (dir.as_bytes(), at as u32, true),
                None => (name.as_bytes(), at as u32, false),
            })
            .collect();
        store.set_dir(
            path.as_bytes(),
            rows,
            None,
            false,
            true,
            &[],
            None,
            Some(token.to_string().as_bytes()),
            now,
        )
    }

    #[test]
    fn a_refill_keeps_through_observations_its_listing_holds() {
        let mut store = RAMIndex::new(10.0);
        let token = store.refill_token();
        store.invalidate_missing(&[b"/", b"/d", b"/d/a", b"/e", b"/e/x"], 1.0);
        assert!(refill(&mut store, "/d", &["a", "b"], token, 1.0).is_some());
        assert_eq!(
            entries(&store.list_dir(b"/d", None, 1.0, 0)),
            ["/d/a", "/d/b"]
        );
        assert!(refill(&mut store, "/", &["e/"], token, 1.0).is_none());
        assert!(refill(&mut store, "/", &["d/", "e/"], token, 1.0).is_some());
    }

    #[test]
    fn a_path_observed_below_a_child_needs_it_listed_as_a_folder() {
        let mut store = RAMIndex::new(10.0);
        let token = store.refill_token();
        store.invalidate_missing(&[b"/d", b"/d/new"], 1.0);
        assert!(refill(&mut store, "/", &["d"], token, 1.0).is_none());
        assert!(refill(&mut store, "/", &["d/"], token, 1.0).is_some());
        let later = store.refill_token();
        store.invalidate_missing(&[b"/e/f/deep"], 1.0);
        assert!(refill(&mut store, "/", &["d/", "e"], later, 1.0).is_none());
        assert!(refill(&mut store, "/", &["d/", "e/"], later, 1.0).is_some());
    }

    #[test]
    fn a_refill_that_leaves_out_a_child_observed_since_is_refused() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", false)], 0.0);
        let token = store.refill_token();
        store.invalidate_missing(&[b"/d/a"], 1.0);
        assert!(refill(&mut store, "/d", &["b"], token, 1.0).is_none());
        let later = store.refill_token();
        assert!(refill(&mut store, "/d", &["b"], later, 1.0).is_some());
    }

    #[test]
    fn a_store_wide_change_refuses_every_refill_in_flight() {
        let mut store = RAMIndex::new(10.0);
        let token = store.refill_token();
        store.invalidate_prefix(b"/x", &[], false);
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_none());
        let token = store.refill_token();
        store.invalidate(1.0);
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_none());
        let token = store.refill_token();
        store.clear();
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_none());
        let now = store.refill_token();
        assert!(refill(&mut store, "/d", &["a"], now, 1.0).is_some());
        assert!(refill(&mut store, "/d", &["a"], now + 1, 1.0).is_none());
    }

    #[test]
    fn a_path_observed_again_counts_once_against_the_bound() {
        let mut store = RAMIndex::new(10.0);
        let token = store.refill_token();
        store.invalidate_missing(&[b"/else/once"], 1.0);
        for _ in 0..=OBSERVED_PATHS {
            store.invalidate_missing(&[b"/hot/a"], 1.0);
        }
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_some());
        assert!(refill(&mut store, "/else", &["other"], token, 1.0).is_none());
    }

    #[test]
    fn observations_past_the_bound_refuse_older_tokens() {
        let mut store = RAMIndex::new(10.0);
        let token = store.refill_token();
        for _ in 0..OBSERVED_PATHS {
            store.invalidate_missing(&[b"/d/a"], 1.0);
        }
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_some());
        let paths: Vec<Text> = (0..=OBSERVED_PATHS)
            .map(|at| format!("/e/f{at}").into_bytes())
            .collect();
        let middle = store.refill_token();
        for path in &paths {
            store.invalidate_missing(&[path], 1.0);
        }
        assert!(refill(&mut store, "/d", &["a"], middle, 1.0).is_none());
        let after = store.refill_token();
        store.invalidate_missing(&[b"/e/late"], 1.0);
        assert!(refill(&mut store, "/d", &["a"], after, 1.0).is_some());
    }

    #[test]
    fn an_observed_path_a_live_listing_leaves_out_expires_it_and_moves_the_token() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", false)], 0.0);
        let token = store.refill_token();
        assert!(!store.invalidate_missing(&[b"/d/a"], 1.0));
        assert!(store.invalidate_missing(&[b"/d/new"], 1.0));
        assert_eq!(store.list_dir(b"/d", None, 1.0, 0), Listed::Expired);
        let stale = store.set_dir(
            b"/d",
            vec![],
            None,
            false,
            true,
            &[],
            None,
            Some(token.to_string().as_bytes()),
            1.0,
        );
        assert!(stale.is_none());
    }

    #[test]
    fn a_window_proves_nothing_absent() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", false), ("b", false)], 0.0);
        let gone = store
            .set_dir(
                b"/d",
                vec![(&b"a"[..], 1, false)],
                None,
                false,
                false,
                &[],
                None,
                None,
                1.0,
            )
            .unwrap();
        assert!(gone.is_empty());
        assert!(store.list_dir(b"/d", None, 1.0, 0).window());
    }

    #[test]
    fn a_prefix_drop_keeps_a_nested_mount() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("m", true), ("x", false)], 0.0);
        set(&mut store, "/d/m", &[("y", false)], 0.0);
        store.invalidate_prefix(b"/d", &[b"/d/m"], false);
        assert_eq!(store.list_dir(b"/d", None, 1.0, 0), Listed::Missing);
        assert!(matches!(
            store.list_dir(b"/d/m", None, 1.0, 0),
            Listed::Held { .. }
        ));
        assert!(store.holds_subtree(b"/d"));
    }

    /// What a reader `since` is told of `/d` at time 1.
    fn seen(store: &mut RAMIndex<u32>, since: u64) -> Option<Vec<String>> {
        match store.list_dir(b"/d", None, 1.0, since) {
            Listed::Held { children, .. } => Some(names(&children)),
            _ => None,
        }
    }

    #[test]
    fn an_outdated_listing_serves_the_reader_that_was_there_before() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", false)], 0.0);
        let since = store.outdate();
        assert_eq!(seen(&mut store, 0).unwrap(), ["/d/a"]);
        assert_eq!(seen(&mut store, since), None);
        assert_eq!(store.list_dir(b"/d", None, 1.0, since), Listed::Expired);
        // Its own time still ends it, and so does a change.
        assert_eq!(store.list_dir(b"/d", None, 10.0, 0), Listed::Expired);
        store.invalidate(1.0);
        assert_eq!(seen(&mut store, 0), None);
    }

    #[test]
    fn a_fetch_in_flight_when_its_listing_is_outdated_is_kept_as_an_old_one() {
        let mut store = RAMIndex::new(10.0);
        let token = store.refill_token();
        let since = store.outdate();
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_some());
        assert_eq!(seen(&mut store, 0).unwrap(), ["/d/a"]);
        assert_eq!(seen(&mut store, since), None);
        // One that began after it serves both, and no older one replaces it.
        let later = store.refill_token();
        assert!(refill(&mut store, "/d", &["b"], later, 1.0).is_some());
        assert_eq!(seen(&mut store, 0).unwrap(), ["/d/b"]);
        assert_eq!(seen(&mut store, since).unwrap(), ["/d/b"]);
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_none());
        // Nor once another drop came after both.
        store.outdate();
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_none());
        assert_eq!(seen(&mut store, since).unwrap(), ["/d/b"]);
        // Nor once the index has forgotten the drop that came between.
        for _ in 0..=DROPS_KEPT {
            store.outdate();
        }
        assert!(refill(&mut store, "/d", &["a"], token, 1.0).is_none());
        // Fetches no drop came between replace each other as they land.
        let (first, second) = (store.refill_token(), {
            store.invalidate_missing(&[b"/other/x"], 1.0);
            store.refill_token()
        });
        assert!(refill(&mut store, "/d", &["c"], second, 1.0).is_some());
        assert!(refill(&mut store, "/d", &["d"], first, 1.0).is_some());
        store.clear();
        assert!(refill(&mut store, "/d", &["a"], later, 1.0).is_none());
    }

    #[test]
    fn a_create_adds_to_an_outdated_listing_only_for_the_reader_it_serves() {
        let mut store = RAMIndex::new(10.0);
        set(&mut store, "/d", &[("a", false)], 0.0);
        let since = store.outdate();
        store.add_entry(b"/d/b", 9, false, None, 1.0, 0);
        assert_eq!(seen(&mut store, 0).unwrap(), ["/d/a", "/d/b"]);
        assert_eq!(seen(&mut store, since), None);
        store.add_entry(b"/d/c", 9, false, None, 1.0, since);
        let listed = store.list_dir(b"/d", None, 1.0, since);
        assert_eq!(names(listed.partial_entries().unwrap()), ["/d/c"]);
    }
}
