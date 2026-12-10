use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use mirage_rs::view::namespace_view::namespace_stat;
use mirage_rs::workspace::dispatcher::{
    self, Checked, Entry, Errno, Event, Held, Op, PathSpec, StatAnswer, Subject, VisibilityMatcher,
    Walk, Which,
};
use mirage_rs::workspace::executor::codec::{Args, Item, one};
use mirage_rs::workspace::mount::namespace::{Change, Namespace, Node, NodeMeta, Owner, Patch};

use crate::ARGS;

type Reply = Result<Item, String>;

/// The node tables the host holds, by handle, until it drops each.
#[derive(Default)]
struct Tables {
    held: HashMap<u32, Namespace>,
    next: u32,
}

thread_local! {
    static TABLES: RefCell<Tables> = RefCell::new(Tables::default());
}

/// Text as the host holds it: UTF-8, a lone surrogate written as its own
/// three bytes, so a string crosses whole. Valid UTF-8 goes as text, which
/// the host decodes natively; the rest as bytes it decodes itself.
fn text(bytes: &[u8]) -> Item {
    match std::str::from_utf8(bytes) {
        Ok(_) => Item::Text(bytes.to_vec()),
        Err(_) => Item::Raw(bytes.to_vec()),
    }
}

fn maybe_text(bytes: Option<&[u8]>) -> Item {
    bytes.map_or(Item::Nil, text)
}

fn float(value: Option<f64>) -> Item {
    value.map_or(Item::Nil, |value| Item::Raw(value.to_le_bytes().to_vec()))
}

fn texts(paths: &[impl AsRef<[u8]>]) -> Item {
    Item::list(paths.iter().map(|path| text(path.as_ref())))
}

fn read_text(args: &mut Args) -> Result<Vec<u8>, String> {
    args.bytes()
}

fn read_float(args: &mut Args) -> Result<Option<f64>, String> {
    args.maybe()?
        .map(|item| {
            let bytes = one(item, Args::bytes)?;
            let bytes: [u8; 8] = bytes.try_into().map_err(|_| "a float is not 8 bytes")?;
            Ok::<_, String>(f64::from_le_bytes(bytes))
        })
        .transpose()
}

fn read_maybe_text(args: &mut Args) -> Result<Option<Vec<u8>>, String> {
    args.maybe()?.map(|item| one(item, read_text)).transpose()
}

fn read_owner(args: &mut Args) -> Result<Option<Owner>, String> {
    Ok(match args.maybe()? {
        None => None,
        Some(Item::Int(id) | Item::Big(id)) => Some(Owner::Id(id)),
        Some(item) => Some(Owner::Name(one(item, read_text)?)),
    })
}

fn read_texts(args: &mut Args) -> Result<Vec<Vec<u8>>, String> {
    args.list()?
        .into_iter()
        .map(|item| one(item, read_text))
        .collect()
}

fn owner(value: &Option<Owner>) -> Item {
    match value {
        None => Item::Nil,
        Some(Owner::Id(id)) => Item::Int(*id),
        Some(Owner::Name(name)) => text(name),
    }
}

/// A node as its row: `(target, mtime, mode, uid, gid, atime,
/// observed_mtime, xattrs)`, the xattrs a list of `(name, value)`.
fn row(meta: &NodeMeta) -> Item {
    Item::tuple([
        maybe_text(meta.target.as_deref()),
        float(meta.mtime),
        meta.mode.map_or(Item::Nil, Item::Int),
        owner(&meta.uid),
        owner(&meta.gid),
        maybe_text(meta.atime.as_deref()),
        float(meta.observed_mtime),
        Item::list(
            meta.xattrs
                .iter()
                .map(|(name, value)| Item::tuple([text(name), Item::Raw(value.clone())])),
        ),
    ])
}

/// A node from its row, the inverse of `row`.
fn meta(item: Item) -> Result<NodeMeta, String> {
    let mut fields = Args::new(one(item, Args::list)?);
    Ok(NodeMeta {
        target: read_maybe_text(&mut fields)?,
        mtime: read_float(&mut fields)?,
        mode: fields
            .maybe()?
            .map(|item| one(item, Args::int))
            .transpose()?,
        uid: read_owner(&mut fields)?,
        gid: read_owner(&mut fields)?,
        atime: read_maybe_text(&mut fields)?,
        observed_mtime: read_float(&mut fields)?,
        xattrs: fields
            .list()?
            .into_iter()
            .map(|pair| {
                let mut pair = Args::new(one(pair, Args::list)?);
                Ok((read_text(&mut pair)?, pair.bytes()?))
            })
            .collect::<Result<_, String>>()?,
    })
}

/// A change as `(changed, row)`: unchanged, deleted (no row), or stored.
fn change(change: Change) -> Item {
    match change {
        Change::Unchanged => Item::tuple([Item::Bool(false), Item::Nil]),
        Change::Deleted => Item::tuple([Item::Bool(true), Item::Nil]),
        Change::Stored(meta) => Item::tuple([Item::Bool(true), row(&meta)]),
    }
}

/// The places of the mounts a callback keeps from the caller's session.
fn read_hidden(args: &mut Args) -> Result<Vec<usize>, String> {
    args.list()?
        .into_iter()
        .map(|item| {
            let at = one(item, Args::int)?;
            usize::try_from(at).map_err(|_| format!("no mount at {at}"))
        })
        .collect()
}

/// A visibility compiled from its config in the policy stream's shape.
fn read_vis(args: &mut Args) -> Result<Option<std::rc::Rc<VisibilityMatcher>>, String> {
    read_maybe_text(args)?
        .map(|config| dispatcher::matcher(&config).map_err(|err| err.message))
        .transpose()
}

fn slices(paths: &[Vec<u8>]) -> Vec<&[u8]> {
    paths.iter().map(Vec::as_slice).collect()
}

/// One operation on a node table, the handle its first argument but for
/// `new`.
pub(crate) fn call(op: &str, args: &mut Args) -> Reply {
    TABLES.with_borrow_mut(|tables| {
        if op == "new" {
            tables.next = tables.next.wrapping_add(1).max(1);
            while tables.held.contains_key(&tables.next) {
                tables.next = tables.next.wrapping_add(1).max(1);
            }
            tables.held.insert(tables.next, Namespace::new());
            return Ok(Item::int(tables.next));
        }
        let handle = args.handle()?;
        if op == "drop" {
            tables.held.remove(&handle);
            return Ok(Item::Nil);
        }
        let table = tables
            .held
            .get_mut(&handle)
            .ok_or_else(|| format!("no namespace {handle}"))?;
        table_call(table, op, args)
    })
}

fn table_call(table: &mut Namespace, op: &str, args: &mut Args) -> Reply {
    Ok(match op {
        "load" => {
            let entries = args
                .list()?
                .into_iter()
                .map(|pair| {
                    let mut pair = Args::new(one(pair, Args::list)?);
                    Ok((read_text(&mut pair)?, meta(pair.item()?)?))
                })
                .collect::<Result<Vec<_>, String>>()?;
            let bin_free = args.flag()?;
            let now = read_float(args)?.unwrap_or_default();
            table.load(entries, bin_free, now);
            Item::Nil
        }
        "mount_added" => {
            table.mount_added(&read_text(args)?);
            Item::Nil
        }
        "set_mounts" => {
            let prefixes = read_texts(args)?;
            table.set_mounts(&slices(&prefixes));
            Item::Nil
        }
        "device" => {
            let path = read_text(args)?;
            Item::int(dispatcher::device(table, &read_hidden(args)?, &path))
        }
        "namespace_stat" => {
            let path = read_text(args)?;
            let vis = read_vis(args)?;
            let hidden = read_hidden(args)?;
            let prefixes = table.mount_prefixes(&hidden);
            Item::opt(
                namespace_stat(vis.as_deref(), &prefixes, table, &path),
                |(name, nlink)| Item::tuple([text(&name), Item::int(nlink)]),
            )
        }
        "len" => Item::int(table.len()),
        "paths" => texts(&table.paths()),
        "stored_nodes" => Item::list(
            table
                .stored_nodes()
                .iter()
                .map(|(path, meta)| Item::tuple([text(path), row(meta)])),
        ),
        "symlink_targets" => Item::list(
            table
                .symlink_targets()
                .iter()
                .map(|(path, target)| Item::tuple([text(path), text(target)])),
        ),
        "symlink" => {
            let link = read_text(args)?;
            let target = read_text(args)?;
            let mtime = read_float(args)?.unwrap_or_default();
            row(&table.symlink(&link, &target, mtime))
        }
        "set_attrs" => {
            let path = read_text(args)?;
            let mode = args.maybe()?.map(|item| one(item, Args::int)).transpose()?;
            let uid = read_owner(args)?;
            let gid = read_owner(args)?;
            let atime = read_maybe_text(args)?;
            let mtime = read_float(args)?;
            row(&table.set_attrs(&path, mode, uid, gid, atime, mtime))
        }
        "xattrs" => Item::list(
            table
                .xattrs(&read_text(args)?)
                .iter()
                .map(|(name, value)| Item::tuple([text(name), Item::Raw(value.clone())])),
        ),
        "has_xattrs" => Item::Bool(table.has_xattrs(&read_text(args)?)),
        "set_xattr" => {
            let path = read_text(args)?;
            let name = read_text(args)?;
            row(&table.set_xattr(&path, &name, &args.bytes()?))
        }
        "remove_xattr" => {
            let path = read_text(args)?;
            change(table.remove_xattr(&path, &read_text(args)?))
        }
        "drop_attrs" => {
            let path = read_text(args)?;
            let fields: Vec<String> = args
                .list()?
                .into_iter()
                .map(|item| one(item, Args::string))
                .collect::<Result<_, String>>()?;
            let fields: Vec<&str> = fields.iter().map(String::as_str).collect();
            change(table.drop_attrs(&path, &fields))
        }
        "drop_overlay" => Item::Bool(table.drop_overlay(&read_text(args)?)),
        "drop_overlays_under" => {
            let roots = read_texts(args)?;
            let excluded = read_texts(args)?;
            texts(&table.drop_overlays_under(&slices(&roots), &slices(&excluded)))
        }
        "clear_times" => {
            let path = read_text(args)?;
            let observed = read_float(args)?;
            change(table.clear_times(&path, observed, args.flag()?))
        }
        "unlink" => Item::Bool(table.unlink(&read_text(args)?)),
        "unlink_glob" => {
            let pattern = read_text(args)?;
            let keep: HashSet<Vec<u8>> = read_texts(args)?.into_iter().collect();
            texts(&table.unlink_glob(&pattern, &keep))
        }
        "rename" => {
            let src = read_text(args)?;
            let dst = read_text(args)?;
            table
                .rename(&src, &dst)
                .map_or(Item::Nil, |meta| row(&meta))
        }
        "rename_under" => {
            let src = read_text(args)?;
            let dst = read_text(args)?;
            let roots = read_texts(args)?;
            let (moved, landed) = table.rename_under(&src, &dst, &slices(&roots));
            Item::tuple([
                texts(&moved),
                Item::list(
                    landed
                        .iter()
                        .map(|(path, meta)| Item::tuple([text(path), row(meta)])),
                ),
            ])
        }
        "purge_under" => {
            let directory = read_text(args)?;
            let keep: HashSet<Vec<u8>> = read_texts(args)?.into_iter().collect();
            let roots = read_texts(args)?;
            texts(&table.purge_under(&directory, &keep, &slices(&roots)))
        }
        other => return Err(format!("no namespace operation {other}")),
    })
}

const TARGET: u32 = 1;
const MTIME: u32 = 2;
const MODE: u32 = 4;
const OBSERVED_MTIME: u32 = 8;
const RARE: u32 = 16;
const NODE: u32 = 32;
/// The bytes one path's row takes in a reply of `mirage_rs_namespace_nodes`.
const ROW: usize = 32;

thread_local! {
    /// The rows `mirage_rs_namespace_nodes` last laid out.
    static REPLY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// The reply of the last node read.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_namespace_reply() -> *const u8 {
    REPLY.with_borrow(|reply| reply.as_ptr())
}

/// The node at each of `count` paths in the args buffer's first `len`
/// bytes, each a `u32` byte length and its UTF-8: one row of `ROW` bytes
/// per path at `mirage_rs_namespace_reply`, as `lay_out` writes it, then
/// each node's target and rare fields in path order. The reply's length, or -2 for no
/// table `handle`. A tree read asks it once for all its entries, so the
/// overlay costs one call for the tree, not one per entry.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_namespace_nodes(handle: u32, count: usize, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        TABLES.with_borrow(|tables| {
            let Some(table) = tables.held.get(&handle) else {
                return -2;
            };
            REPLY.with_borrow_mut(|reply| {
                reply.clear();
                reply.resize(count * ROW, 0);
                let mut paths = &args[..len.min(args.len())];
                for at in 0..count {
                    let Some((size, rest)) = paths.split_first_chunk::<4>() else {
                        break;
                    };
                    let (path, rest) =
                        rest.split_at((u32::from_le_bytes(*size) as usize).min(rest.len()));
                    paths = rest;
                    if let Some(node) = table.node(path) {
                        lay_out(reply, at, node);
                    }
                }
                i32::try_from(reply.len()).unwrap_or(i32::MAX)
            })
        })
    })
}

/// The row of the `at`th path, its node as fixed fields: a `u32` of flags
/// (`NODE`, then `TARGET`, `MTIME`, `MODE`, `OBSERVED_MTIME` for each field
/// set, and `RARE` where an owner, a group, an access time or an extended
/// attribute is), the target's length as a `u32`, then mtime, observed
/// mtime and mode as `f64`s. The target goes after the rows, then where
/// `RARE` the owner, the group and the access time, as `lay_owner` and
/// `lay_text` write them; extended attributes stay out, since a stat
/// never shows them.
fn lay_out(reply: &mut Vec<u8>, at: usize, node: &Node) {
    let target = node.target().unwrap_or_default();
    let flags = [
        (node.target().is_some(), TARGET),
        (node.mtime().is_some(), MTIME),
        (node.mode().is_some(), MODE),
        (node.observed_mtime().is_some(), OBSERVED_MTIME),
        (node.has_rare(), RARE),
    ]
    .into_iter()
    .filter(|(set, _)| *set)
    .fold(NODE, |flags, (_, bit)| flags | bit);
    #[allow(clippy::cast_precision_loss)]
    let mode = node.mode().unwrap_or_default() as f64;
    let row = &mut reply[at * ROW..(at + 1) * ROW];
    row[..4].copy_from_slice(&flags.to_le_bytes());
    row[4..8].copy_from_slice(
        &u32::try_from(target.len())
            .unwrap_or(u32::MAX)
            .to_le_bytes(),
    );
    row[8..16].copy_from_slice(&node.mtime().unwrap_or_default().to_le_bytes());
    row[16..24].copy_from_slice(&node.observed_mtime().unwrap_or_default().to_le_bytes());
    row[24..32].copy_from_slice(&mode.to_le_bytes());
    reply.extend_from_slice(target);
    if node.has_rare() {
        let stat = node.stat();
        lay_owner(reply, stat.uid.as_ref());
        lay_owner(reply, stat.gid.as_ref());
        lay_text(reply, stat.atime.as_deref());
    }
}

/// An owner or a group after a row's target: a tag, 0 for none, 1 for an
/// id, which an `i64` follows, or 2 for a name, as `lay_text` writes it.
fn lay_owner(reply: &mut Vec<u8>, owner: Option<&Owner>) {
    match owner {
        Some(Owner::Id(id)) => {
            reply.push(1);
            reply.extend_from_slice(&id.to_le_bytes());
        }
        Some(Owner::Name(name)) => lay_text(reply, Some(name)),
        None => reply.push(0),
    }
}

/// Text after a row's target: a tag, 0 for none or 2 for text, which its
/// length as a `u32` and its bytes follow.
fn lay_text(reply: &mut Vec<u8>, text: Option<&[u8]>) {
    let Some(text) = text else {
        reply.push(0);
        return;
    };
    reply.push(2);
    reply.extend_from_slice(&u32::try_from(text.len()).unwrap_or(u32::MAX).to_le_bytes());
    reply.extend_from_slice(text);
}

/// The walk's arguments in the args buffer, read in order: numbers little
/// endian, a text as its `u32` length then its bytes, a missing text as
/// the length `u32::MAX`.
struct Wire<'a> {
    bytes: &'a [u8],
}

impl<'a> Wire<'a> {
    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.bytes.split_at_checked(len)?;
        self.bytes = rest;
        Some(head)
    }

    fn byte(&mut self) -> Option<u8> {
        self.take(1).map(|byte| byte[0])
    }

    fn word(&mut self) -> Option<u32> {
        self.take(4)
            .map(|word| u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
    }

    fn float(&mut self) -> Option<f64> {
        self.take(8)
            .and_then(|bytes| bytes.try_into().ok())
            .map(f64::from_le_bytes)
    }

    /// The places of the mounts a callback keeps from the caller's
    /// session: a count, then each.
    fn hidden(&mut self) -> Option<Vec<usize>> {
        let count = self.word()?;
        (0..count)
            .map(|_| self.word().map(|at| at as usize))
            .collect()
    }

    fn text(&mut self) -> Option<&'a [u8]> {
        let len = self.word()?;
        self.take(len as usize)
    }

    fn maybe_text(&mut self) -> Option<Option<&'a [u8]>> {
        match self.word()? {
            u32::MAX => Some(None),
            len => self.take(len as usize).map(Some),
        }
    }

    /// A path operand: its path, as typed, its dotted spelling, and
    /// whether the classifier refused it.
    fn spec(&mut self) -> Option<PathSpec<'a>> {
        Some(PathSpec {
            path: self.text()?,
            raw: self.text()?,
            dotted: self.maybe_text()?,
            walk_error: self.byte()? != 0,
        })
    }
}

/// Where the follow a walk left for later starts: the op's walked path and
/// destination and how it follows, when the walk gives one.
fn read_walked(wire: &mut Wire<'_>) -> Option<Option<Walk>> {
    if wire.byte()? == 0 {
        return Some(None);
    }
    Some(Some(Walk {
        path: wire.text()?.to_vec(),
        dst: wire.maybe_text()?.map(<[u8]>::to_vec),
        nofollow: wire.byte()? != 0,
        no_follow: wire.byte()? != 0,
    }))
}

/// A path after its length, as a `u32`.
fn lay_path(reply: &mut Vec<u8>, text: &[u8]) {
    reply.extend_from_slice(&u32::try_from(text.len()).unwrap_or(u32::MAX).to_le_bytes());
    reply.extend_from_slice(text);
}

fn lay_which(reply: &mut Vec<u8>, which: Which) {
    let at: i32 = match which {
        Which::Path => -1,
        Which::Dst => -2,
        Which::Operand(at) => i32::try_from(at).unwrap_or(i32::MAX),
    };
    reply.extend_from_slice(&at.to_le_bytes());
}

fn lay_subject(reply: &mut Vec<u8>, subject: &Subject) {
    match subject {
        Subject::Typed(which) | Subject::Walked(which) | Subject::Followed(which) => {
            reply.push(match subject {
                Subject::Typed(_) => 0,
                Subject::Walked(_) => 1,
                _ => 2,
            });
            lay_which(reply, *which);
        }
        Subject::Text(path) => {
            reply.push(3);
            lay_path(reply, path);
        }
    }
}

fn errno_code(errno: Errno) -> u8 {
    match errno {
        Errno::Enoent => 0,
        Errno::Eacces => 1,
        Errno::Eisdir => 2,
        Errno::Enotdir => 3,
        Errno::Einval => 4,
        Errno::Eexist => 5,
        Errno::Eloop => 6,
        Errno::DotEnoent => 7,
        Errno::DotEnotdir => 8,
        Errno::Walk => 9,
    }
}

/// The walk's events, each a tag byte and what it names.
fn lay_events(reply: &mut Vec<u8>, events: &[Event]) {
    for event in events {
        match event {
            Event::Probe(path, kept) => {
                reply.push(0);
                lay_path(reply, path);
                reply.extend_from_slice(&u32::try_from(*kept).unwrap_or(u32::MAX).to_le_bytes());
            }
            Event::Judge(subjects) => {
                reply.push(1);
                reply.push(u8::try_from(subjects.len()).unwrap_or(u8::MAX));
                for subject in subjects {
                    lay_subject(reply, subject);
                }
            }
            Event::Refuse(errno, subject) => {
                reply.push(2);
                reply.push(errno_code(*errno));
                lay_subject(reply, subject);
            }
            Event::Walked(which, path) | Event::Followed(which, path) => {
                reply.push(if matches!(event, Event::Walked(..)) {
                    3
                } else {
                    9
                });
                lay_which(reply, *which);
                lay_path(reply, path);
            }
            Event::KeepFollowing => reply.push(4),
            Event::NoFollow => reply.push(5),
            Event::Follow => reply.push(7),
            Event::FollowLater => reply.push(8),
            Event::Operands => reply.push(10),
        }
    }
}

/// The walk of an op, or with `later` set the follow its walk left for
/// later, from the args buffer's first `len` bytes: the op's sets as a
/// `u32`, its `nofollow` byte, the visibility config, the probes asked so
/// far (a count, then each path and a byte: 1 exists, 2 a directory), the path,
/// a destination byte and the destination, the other path arguments (a
/// count, then each), and for the follow the walked state. The events go
/// to `mirage_rs_namespace_reply` as `lay_events` writes them. The reply's
/// length; -1 for arguments that do not parse, -2 for no table `handle`,
/// -3 for a visibility that does not compile.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_namespace_walk(handle: u32, later: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let Some(classes) = wire.word() else {
            return -1;
        };
        let Some(nofollow) = wire.byte() else {
            return -1;
        };
        let Some(vis) = wire.maybe_text() else {
            return -1;
        };
        let Some(count) = wire.word() else { return -1 };
        let mut probed = Vec::new();
        for _ in 0..count {
            let (Some(path), Some(probe)) = (wire.text(), wire.byte()) else {
                return -1;
            };
            probed.push((path.to_vec(), probe & 1 != 0, probe & 2 != 0));
        }
        let Some(path) = wire.spec() else { return -1 };
        let dst = match wire.byte() {
            Some(0) => None,
            Some(_) => match wire.spec() {
                Some(dst) => Some(dst),
                None => return -1,
            },
            None => return -1,
        };
        let Some(count) = wire.word() else { return -1 };
        let mut operands = Vec::new();
        for _ in 0..count {
            let Some(operand) = wire.spec() else {
                return -1;
            };
            operands.push(operand);
        }
        let walked = if later == 0 {
            None
        } else {
            match read_walked(&mut wire) {
                Some(walked) => walked,
                None => return -1,
            }
        };
        let Ok(vis) = vis.map(dispatcher::matcher).transpose() else {
            return -3;
        };
        let op = Op {
            classes,
            path,
            dst,
            operands,
            nofollow: nofollow != 0,
        };
        TABLES.with_borrow(|tables| {
            let Some(table) = tables.held.get(&handle) else {
                return -2;
            };
            let events = if later == 0 {
                dispatcher::walk(table, vis.as_deref(), &op, &probed)
            } else {
                dispatcher::follow(table, vis.as_deref(), &op, walked.as_ref(), &probed)
            };
            REPLY.with_borrow_mut(|reply| {
                reply.clear();
                lay_events(reply, &events);
                i32::try_from(reply.len()).unwrap_or(i32::MAX)
            })
        })
    })
}

/// Which fields a patch row sets.
const NAME: u32 = 1;
const PATCH_MODE: u32 = 2;
const MODIFIED: u32 = 4;
const NLINK: u32 = 8;
const UID: u32 = 16;
const GID: u32 = 32;
const ATIME: u32 = 64;
/// The bytes one patch takes in a reply of `mirage_rs_namespace_stat` or
/// `mirage_rs_namespace_tree`: its flags as a `u32`, four bytes unused,
/// then mode, modified time and link count as `f64`s.
const PATCH_ROW: usize = 32;

/// A patch's fixed row at `at`, its name and rare fields after the rows,
/// as `lay_patch_tail` writes them.
fn lay_patch(reply: &mut [u8], at: usize, patch: &Patch) {
    let flags = [
        (patch.name.is_some(), NAME),
        (patch.mode.is_some(), PATCH_MODE),
        (patch.modified.is_some(), MODIFIED),
        (patch.nlink.is_some(), NLINK),
        (patch.uid.is_some(), UID),
        (patch.gid.is_some(), GID),
        (patch.atime.is_some(), ATIME),
    ]
    .into_iter()
    .filter(|(set, _)| *set)
    .fold(0, |flags, (_, bit)| flags | bit);
    #[allow(clippy::cast_precision_loss)]
    let numbers = [
        patch.mode.unwrap_or_default() as f64,
        patch.modified.unwrap_or_default(),
        patch.nlink.unwrap_or_default() as f64,
    ];
    let row = &mut reply[at..at + PATCH_ROW];
    row[..4].copy_from_slice(&flags.to_le_bytes());
    for (slot, number) in numbers.iter().enumerate() {
        row[8 + slot * 8..16 + slot * 8].copy_from_slice(&number.to_le_bytes());
    }
}

/// A patch's name, owner, group and access time where set, in that order,
/// the name and time as a `u32` length and bytes, each owner as
/// `lay_owner` writes it.
fn lay_patch_tail(reply: &mut Vec<u8>, patch: &Patch) {
    if let Some(name) = &patch.name {
        lay_path(reply, name);
    }
    if let Some(uid) = &patch.uid {
        lay_owner(reply, Some(uid));
    }
    if let Some(gid) = &patch.gid {
        lay_owner(reply, Some(gid));
    }
    if let Some(atime) = &patch.atime {
        lay_path(reply, atime);
    }
}

/// The device as an `f64`, which holds its 48 bits exactly.
fn lay_device(reply: &mut Vec<u8>, dev: u64) {
    #[allow(clippy::cast_precision_loss)]
    reply.extend_from_slice(&(dev as f64).to_le_bytes());
}

/// A stat's answer after its tag: the device, the patch row, its tail.
fn lay_answer(reply: &mut Vec<u8>, tag: u8, patch: &Patch) {
    reply.push(tag);
    lay_device(reply, patch.dev);
    let at = reply.len();
    reply.resize(at + PATCH_ROW, 0);
    lay_patch(reply, at, patch);
    lay_patch_tail(reply, patch);
}

/// The stat of a path as the dispatcher answers it, from the args buffer's
/// first `len` bytes: the visibility config, the hidden mounts, the path,
/// a byte for the store's row (0 for a miss; else 1, then 2 for a
/// directory, 4 for a mount root's own name, 8 for a modified time, 16
/// for a link count) and its link count as an `f64`, then what the store
/// holds at each folder asked so far (a count, then a byte each: 0
/// nothing, 1 a directory, 2 something else, 3 not asked). The reply at
/// `mirage_rs_namespace_reply`: a tag byte, 0 for a miss that stands, 1
/// for names to ask the store about (a count, then each as a `u32` length
/// and bytes), 2 for a made directory and 3 for the row, each followed by
/// the device as an `f64`, one patch row and its tail. The reply's length;
/// -1 for arguments that do not parse, -2 for no table `handle`, -3 for a
/// visibility that does not compile.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_namespace_stat(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(vis), Some(hidden), Some(path), Some(held), Some(nlink), Some(count)) = (
            wire.maybe_text(),
            wire.hidden(),
            wire.text(),
            wire.byte(),
            wire.float(),
            wire.word(),
        ) else {
            return -1;
        };
        let Some(checked) = wire.take(count as usize) else {
            return -1;
        };
        let checked: Vec<Checked> = checked
            .iter()
            .map(|code| match code {
                0 => Checked::Missing,
                1 => Checked::Directory,
                2 => Checked::Other,
                _ => Checked::Unchecked,
            })
            .collect();
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let held = (held & 1 != 0).then_some(Held {
            directory: held & 2 != 0,
            root: held & 4 != 0,
            dated: held & 8 != 0,
            nlink: (held & 16 != 0).then_some(nlink as u64),
        });
        let Ok(vis) = vis.map(dispatcher::matcher).transpose() else {
            return -3;
        };
        TABLES.with_borrow(|tables| {
            let Some(table) = tables.held.get(&handle) else {
                return -2;
            };
            let answer =
                dispatcher::stat_answer(table, vis.as_deref(), &hidden, path, held, &checked);
            REPLY.with_borrow_mut(|reply| {
                reply.clear();
                match answer {
                    StatAnswer::Missing => reply.push(0),
                    StatAnswer::Check(names) => {
                        reply.push(1);
                        reply.extend_from_slice(
                            &u32::try_from(names.len()).unwrap_or(u32::MAX).to_le_bytes(),
                        );
                        for name in &names {
                            lay_path(reply, name);
                        }
                    }
                    StatAnswer::Made(patch) => lay_answer(reply, 2, &patch),
                    StatAnswer::Row(patch) => lay_answer(reply, 3, &patch),
                }
                i32::try_from(reply.len()).unwrap_or(i32::MAX)
            })
        })
    })
}

/// What the dispatcher sets on each of `count` rows of a subtree read,
/// from the args buffer's first `len` bytes: the visibility config, the
/// hidden mounts, the directory read, then each row's path below it, a
/// byte (1 for a modified time, 2 for a link count) and its link count as
/// an `f64`. The reply at `mirage_rs_namespace_reply`: the device as an
/// `f64`, one patch row per entry, then each patch's tail in order. The
/// reply's length; -1, -2 and -3 as for `mirage_rs_namespace_stat`.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_namespace_tree(handle: u32, count: usize, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(vis), Some(hidden), Some(path)) = (wire.maybe_text(), wire.hidden(), wire.text())
        else {
            return -1;
        };
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let (Some(rel), Some(flags), Some(nlink)) = (wire.text(), wire.byte(), wire.float())
            else {
                return -1;
            };
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            entries.push(Entry {
                rel,
                dated: flags & 1 != 0,
                nlink: (flags & 2 != 0).then_some(nlink as u64),
            });
        }
        let Ok(vis) = vis.map(dispatcher::matcher).transpose() else {
            return -3;
        };
        TABLES.with_borrow(|tables| {
            let Some(table) = tables.held.get(&handle) else {
                return -2;
            };
            let patches = dispatcher::tree_answer(table, vis.as_deref(), &hidden, path, &entries);
            REPLY.with_borrow_mut(|reply| {
                reply.clear();
                lay_device(reply, dispatcher::device(table, &hidden, path));
                let start = reply.len();
                reply.resize(start + patches.len() * PATCH_ROW, 0);
                for (at, patch) in patches.iter().enumerate() {
                    lay_patch(reply, start + at * PATCH_ROW, patch);
                }
                for patch in &patches {
                    lay_patch_tail(reply, patch);
                }
                i32::try_from(reply.len()).unwrap_or(i32::MAX)
            })
        })
    })
}
