use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use crate::StreamError;
use crate::policy::stream::visibility_matcher;
use crate::utils::path::{
    Cycle, Text, ends_at_dot, parent, points, posix_normpath, rstrip_slash, trace_symlinks,
};
use crate::utils::stat_view::ident;
use crate::view::namespace_view::{namespace_folders, namespace_stat};
use crate::workspace::mount::namespace::{Namespace, Patch, overlay};

pub use crate::commands::builtin::utils::paths::{
    DotRefusal, DotWalk, PathSpec, dot_refusal, hidden_walk, walk_spelling,
};
pub use crate::policy::VisibilityMatcher;

/// The host dispatcher's op sets an op's name belongs to, one bit each.
pub const NO_FOLLOW: u32 = 1;
pub const HIDDEN_CREATE: u32 = 2;
pub const DESTINATION: u32 = 4;
pub const COPY: u32 = 8;
pub const FILE_CREATE: u32 = 16;
pub const ENTRY_CREATE: u32 = 32;
pub const DIRECTORY_OPEN: u32 = 64;

/// The most compiled visibilities a thread keeps.
const MATCHERS: usize = 64;

thread_local! {
    static COMPILED: RefCell<HashMap<Vec<u8>, Rc<VisibilityMatcher>>> = RefCell::new(HashMap::new());
}

/// A visibility compiled from its config in the policy stream's shape,
/// kept for the next walk that brings the same bytes.
pub fn matcher(config: &[u8]) -> Result<Rc<VisibilityMatcher>, StreamError> {
    if let Some(held) = COMPILED.with_borrow(|held| held.get(config).cloned()) {
        return Ok(held);
    }
    let compiled = Rc::new(visibility_matcher(config)?);
    COMPILED.with_borrow_mut(|held| {
        if held.len() >= MATCHERS {
            held.clear();
        }
        held.insert(config.to_vec(), compiled.clone());
    });
    Ok(compiled)
}

/// Whether `vis` leaves `path` visible; every path is, without one.
pub fn path_visible(vis: Option<&VisibilityMatcher>, path: &[u8]) -> bool {
    vis.is_none_or(|vis| vis.path_visible(&points(path)))
}

/// An op's path argument: its own path, a rename's or copy's destination,
/// or another path argument by position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Which {
    Path,
    Dst,
    Operand(usize),
}

/// What a refusal or a gate names: an argument as typed, as walked (links
/// above its final name followed), as it stands once its final name is
/// followed, or a spelling of its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Subject {
    Typed(Which),
    Walked(Which),
    Followed(Which),
    Text(Text),
}

/// The host's error a refusal raises.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Errno {
    Enoent,
    Eacces,
    Eisdir,
    Enotdir,
    Einval,
    Eexist,
    Eloop,
    /// A walk through a dot met a missing name.
    DotEnoent,
    /// A walk through a dot met a plain file.
    DotEnotdir,
    /// The classifier's walk already refused the argument.
    Walk,
}

impl Errno {
    /// The error's number in each host's `WalkRefusal`.
    pub fn code(self) -> u8 {
        match self {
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
}

/// One thing the host does, in order, as the walk of an op found it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// Answer `(exists, is_dir)` for a dispatcher stat of this path, then
    /// walk again with the answers so far, keeping only the first `usize`
    /// of the earlier ones: a link changed under a probe moves the paths
    /// the walk asks, and the answers past those were asked of others.
    Probe(Text, usize),
    /// Ask the command's gate about each distinct path, in order.
    Judge(Vec<Subject>),
    /// Raise this error; nothing after it runs.
    Refuse(Errno, Subject),
    /// The argument's walked spelling, where the walk changed it.
    Walked(Which, Text),
    /// A trailing slash takes back the caller's `nofollow`.
    KeepFollowing,
    /// The op acts on the name itself.
    NoFollow,
    /// What follows is the follow of the final names and the walk of the
    /// other path arguments, which the host applies once the op gets there.
    Follow,
    /// That follow needs a probe: walk it with `follow` when the op gets
    /// there.
    FollowLater,
    /// The argument as it stands once its final name is followed, where
    /// following changed it.
    Followed(Which, Text),
    /// What follows walks and follows the other path arguments.
    Operands,
}

/// An op as the dispatcher hands it to the walk.
#[derive(Clone, Debug, Default)]
pub struct Op<'a> {
    /// The op's sets, as the bits above.
    pub classes: u32,
    pub path: PathSpec<'a>,
    pub dst: Option<PathSpec<'a>>,
    /// The other path arguments of a function.
    pub operands: Vec<PathSpec<'a>>,
    /// The caller's AT_SYMLINK_NOFOLLOW.
    pub nofollow: bool,
}

/// Where the walk of an op left its arguments, for the follow.
#[derive(Clone, Debug, Default)]
pub struct Walk {
    pub path: Text,
    pub dst: Option<Text>,
    pub nofollow: bool,
    pub no_follow: bool,
}

struct Walker<'t> {
    table: &'t Namespace,
    vis: Option<&'t VisibilityMatcher>,
    classes: u32,
    out: Vec<Event>,
    /// How many probes the host answered.
    answered: usize,
}

/// The walk stopped: a refusal or a probe ended the events.
struct Stop;

impl Walker<'_> {
    fn has(&self, class: u32) -> bool {
        self.classes & class != 0
    }

    fn follow(&self, path: &[u8]) -> Result<Text, Cycle> {
        self.table.follow(path)
    }

    fn visible(&self, path: &[u8]) -> bool {
        path_visible(self.vis, path)
    }

    fn leads_hidden(&self, path: &[u8]) -> bool {
        match self.vis {
            Some(vis) if self.table.holds_links() => {
                let trace = trace_symlinks(path, |held| {
                    self.table.node(held).and_then(|node| node.target())
                });
                vis.link_trace_hidden(&trace)
            }
            _ => false,
        }
    }

    fn refuse(&mut self, errno: Errno, subject: Subject) -> Stop {
        self.out.push(Event::Refuse(errno, subject));
        Stop
    }

    /// The error a hidden path answers: EACCES for a create whose directory
    /// the session sees, ENOENT otherwise.
    fn hidden(&mut self, path: &[u8], create: bool, links: bool) -> Stop {
        let trimmed = rstrip_slash(path);
        let above = parent(if trimmed.is_empty() { b"/" } else { trimmed });
        let errno = if create && self.visible(&above) && !(links && self.leads_hidden(&above)) {
            Errno::Eacces
        } else {
            Errno::Enoent
        };
        self.refuse(errno, Subject::Text(path.to_vec()))
    }

    fn judge(&mut self, subjects: Vec<Subject>) {
        if !subjects.is_empty() {
            self.out.push(Event::Judge(subjects));
        }
    }

    fn dot_walk(&mut self, refusal: DotRefusal) -> Stop {
        let (errno, name) = match refusal {
            DotRefusal::Missing(name) => (Errno::DotEnoent, name),
            DotRefusal::NotDir(name) => (Errno::DotEnotdir, name),
            DotRefusal::Loop(name) => (Errno::Eloop, name),
            DotRefusal::Exists(name) => (Errno::Eexist, name),
        };
        self.refuse(errno, Subject::Text(name))
    }

    /// The walk of one argument and, for the op's own path, its
    /// destination: hides, the classifier's refusal, a slashed create, the
    /// dots, then the links above each final name.
    fn walk(
        &mut self,
        which: Which,
        path: PathSpec<'_>,
        dst: Option<PathSpec<'_>>,
        nofollow: bool,
        answers: &mut &[(Text, bool, bool)],
    ) -> Result<Walk, Stop> {
        let hidden = !self.visible(path.path);
        if hidden || self.leads_hidden(path.path) {
            let follows = !self.has(NO_FOLLOW) && !nofollow;
            let create = self.has(HIDDEN_CREATE) && (hidden || !follows);
            return Err(self.hidden(path.path, create, true));
        }
        let dst = dst.filter(|_| self.has(DESTINATION));
        if let Some(dst) = dst {
            let dst_hidden = !self.visible(dst.path);
            if dst_hidden || self.leads_hidden(dst.path) {
                let create = dst_hidden || !self.has(COPY);
                return Err(self.hidden(dst.path, create, true));
            }
        }
        if path.walk_error {
            return Err(self.refuse(Errno::Walk, Subject::Typed(which)));
        }
        if dst.is_some_and(|dst| dst.walk_error) {
            return Err(self.refuse(Errno::Walk, Subject::Typed(Which::Dst)));
        }
        let slashed = self.has(FILE_CREATE)
            && (path.dotted.unwrap_or_default().ends_with(b"/") || path.raw.ends_with(b"/"));
        let spelling = if path.raw.is_empty() {
            path.dotted.unwrap_or_default()
        } else {
            path.raw
        };
        if slashed && !ends_at_dot(spelling) {
            return Err(self.refuse(Errno::Eisdir, Subject::Typed(which)));
        }
        let follow = |held: &[u8]| self.follow(held);
        let visible = |held: &[u8]| self.visible(held);
        let mut refusal = hidden_walk(path, follow, visible);
        if refusal.is_none() {
            if let Some(dst) = dst {
                refusal = hidden_walk(dst, follow, visible);
            }
        }
        if refusal.is_none() {
            let mut walked = dot_refusal(path, follow, self.has(ENTRY_CREATE), answers);
            if walked == DotWalk::Clear {
                if let Some(dst) = dst {
                    walked = dot_refusal(dst, follow, false, answers);
                }
            }
            match walked {
                DotWalk::Probe(probe) => {
                    let kept = self.answered - answers.len();
                    self.out.push(Event::Probe(probe, kept));
                    return Err(Stop);
                }
                DotWalk::Refused(found) => refusal = Some(found),
                DotWalk::Clear => {}
            }
        }
        if let Some(refusal) = refusal {
            return Err(self.dot_walk(refusal));
        }
        if slashed {
            return Err(self.refuse(Errno::Eisdir, Subject::Typed(which)));
        }
        let walked = self.walked(which, path, self.has(HIDDEN_CREATE))?;
        let walked_dst = match dst {
            Some(dst) => Some(self.walked(Which::Dst, dst, true)?),
            None => None,
        };
        let mut nofollow = nofollow;
        if path.path.ends_with(b"/") || path.raw.ends_with(b"/") {
            self.out.push(Event::KeepFollowing);
            nofollow = false;
        }
        let no_follow = self.has(NO_FOLLOW) || nofollow;
        if no_follow {
            self.out.push(Event::NoFollow);
        }
        let dst_subjects = dst.map(|_| [Subject::Typed(Which::Dst), Subject::Walked(Which::Dst)]);
        let mut judged = Vec::new();
        if no_follow {
            judged.extend([Subject::Typed(which), Subject::Walked(which)]);
        }
        judged.extend(dst_subjects.into_iter().flatten());
        self.judge(judged);
        Ok(Walk {
            path: walked,
            dst: walked_dst,
            nofollow,
            no_follow,
        })
    }

    /// `path` with the links above its final name followed, answering to
    /// the session's hides as the typed spelling did.
    fn walked(&mut self, which: Which, path: PathSpec<'_>, create: bool) -> Result<Text, Stop> {
        let spelled = walk_spelling(path, |held| self.follow(held));
        let Ok(mut walked) = self.table.follow_parent(&spelled) else {
            return Err(self.refuse(Errno::Eloop, Subject::Typed(which)));
        };
        if spelled != path.path {
            walked = posix_normpath(&walked);
        }
        if walked == path.path {
            return Ok(walked);
        }
        if !self.visible(&walked) {
            return Err(self.hidden(&walked, create, false));
        }
        self.out.push(Event::Walked(which, walked.clone()));
        Ok(walked)
    }

    /// The follow of the final name, unless the op acts on the name itself;
    /// a copy's destination is followed as a write's is.
    fn follow_final(&mut self, which: Which, walk: &Walk) -> Result<(), Stop> {
        let mut dst = walk.dst.clone();
        if self.has(COPY) && !walk.nofollow {
            if let Some(walked) = &walk.dst {
                let Ok(followed) = self.follow(walked) else {
                    return Err(self.refuse(Errno::Eloop, Subject::Walked(Which::Dst)));
                };
                if &followed != walked {
                    if !self.visible(&followed) {
                        return Err(self.hidden(&followed, true, false));
                    }
                    self.out.push(Event::Followed(Which::Dst, followed.clone()));
                    self.judge(vec![Subject::Followed(Which::Dst)]);
                    dst = Some(followed);
                }
            }
        }
        if walk.nofollow && self.has(DIRECTORY_OPEN) && self.table.is_link(&walk.path) {
            return Err(self.refuse(Errno::Enotdir, Subject::Text(walk.path.clone())));
        }
        let mut path = walk.path.clone();
        if !self.has(NO_FOLLOW) && !walk.nofollow {
            let Ok(followed) = self.follow(&walk.path) else {
                return Err(self.refuse(Errno::Eloop, Subject::Walked(which)));
            };
            if followed != walk.path {
                self.out.push(Event::Followed(which, followed.clone()));
                if !self.visible(&followed) {
                    return Err(self.hidden(&followed, self.has(HIDDEN_CREATE), false));
                }
                path = followed;
            }
        }
        if !walk.no_follow {
            self.judge(vec![
                Subject::Typed(which),
                Subject::Walked(which),
                Subject::Followed(which),
            ]);
        }
        if self.has(COPY) && dst.as_ref().is_some_and(|dst| *dst == path) {
            return Err(self.refuse(Errno::Einval, Subject::Followed(Which::Dst)));
        }
        Ok(())
    }

    /// The walk and follow of each other path argument, after the follow
    /// of the op's own path.
    fn operands(&mut self, op: &Op<'_>, answers: &mut &[(Text, bool, bool)]) -> Result<(), Stop> {
        self.out.push(Event::Operands);
        for (at, operand) in op.operands.iter().enumerate() {
            let which = Which::Operand(at);
            let walked = self.walk(which, *operand, None, false, answers)?;
            self.follow_final(which, &walked)?;
        }
        Ok(())
    }
}

/// The walk of an op, as the kernel walks a path before a call sees it,
/// then the follow of its final name, which the host applies once the op
/// gets there, then the walk and follow of the other path arguments, or
/// `FollowLater` where one needs a probe. `probed` holds the probes asked
/// so far, each with its answer.
pub fn walk(
    table: &Namespace,
    vis: Option<&VisibilityMatcher>,
    op: &Op<'_>,
    probed: &[(Text, bool, bool)],
) -> Vec<Event> {
    let mut walker = Walker {
        table,
        vis,
        classes: op.classes,
        out: Vec::new(),
        answered: probed.len(),
    };
    let mut answers = probed;
    let Ok(walk) = walker.walk(Which::Path, op.path, op.dst, op.nofollow, &mut answers) else {
        return walker.out;
    };
    walker.out.push(Event::Follow);
    if walker.follow_final(Which::Path, &walk).is_err() {
        return walker.out;
    }
    let mark = walker.out.len();
    if walker.operands(op, &mut &[][..]).is_err()
        && matches!(walker.out.last(), Some(Event::Probe(..)))
    {
        walker.out.truncate(mark);
        walker.out.extend([Event::Operands, Event::FollowLater]);
    }
    walker.out
}

/// The follow of an op's final name from where its walk left it, when
/// `walk` is given, then the walk and follow of the other path arguments.
/// `probed` holds the probes those walks asked so far, each with its
/// answer.
pub fn follow(
    table: &Namespace,
    vis: Option<&VisibilityMatcher>,
    op: &Op<'_>,
    walk: Option<&Walk>,
    probed: &[(Text, bool, bool)],
) -> Vec<Event> {
    let mut walker = Walker {
        table,
        vis,
        classes: op.classes,
        out: Vec::new(),
        answered: probed.len(),
    };
    if walk.is_none_or(|walk| walker.follow_final(Which::Path, walk).is_ok()) {
        let _ = walker.operands(op, &mut &probed[..]);
    }
    walker.out
}

/// A store's stat row, as far as the namespace's answer reads it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Held {
    pub directory: bool,
    /// Its name is `/`: a mount root answering as its backend's own root.
    pub root: bool,
    /// It carries a modified time.
    pub dated: bool,
    pub nlink: Option<u64>,
}

/// What a store holds at a folder the namespace adds to a directory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Checked {
    /// Nothing: the folder is the namespace's alone.
    Missing,
    Directory,
    /// Something that is not a directory.
    Other,
    /// The store could not be asked.
    Unchecked,
}

/// How the dispatcher answers a stat its store answered.
#[derive(Clone, Debug, PartialEq)]
pub enum StatAnswer {
    /// Nothing stands at the path: the store's miss stands.
    Missing,
    /// Stat each name below the path in its store, in order, and answer
    /// again with what each holds.
    Check(Vec<Text>),
    /// A directory the namespace makes where the store holds nothing: its
    /// name and link count, dated by the namespace, then the overlay and
    /// the device.
    Made(Patch),
    /// The store's row, with what the namespace sets on it.
    Row(Patch),
}

/// A row of a subtree read, as far as the namespace's answer reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Entry<'a> {
    /// Its path below the directory read.
    pub rel: &'a [u8],
    /// It carries a modified time.
    pub dated: bool,
    pub nlink: Option<u64>,
}

/// The device `path` is on: its serving mount's, or where none serves it
/// the namespace's own, the one a root mount would have. A runtime reports
/// it as a guest's st_dev, so `stat %d` and `os.stat` name one device, and
/// a walk tells a mount boundary by it.
pub fn device(table: &Namespace, hidden: &[usize], path: &[u8]) -> u64 {
    ident(table.mount_of(path, hidden).unwrap_or(b"/"))
}

/// The stat of `path` as the dispatcher answers it, from the row its store
/// answered (`held`, None for a miss) and what the store holds at each
/// folder asked of it so far (`checked`). A miss stands unless a mount or
/// a link below makes the path a directory. A mount's root answers in its
/// store as the store's own root, and is named here as it is mounted. A
/// directory gains a link for each folder the namespace adds to it that
/// its store holds no directory at, as a mount point is a folder of the
/// directory it sits in on Linux; a store that counts no links keeps its
/// count unknown, and a folder its store could not be asked about is left
/// to the store's count. Then the overlay, and the device.
pub fn stat_answer(
    table: &Namespace,
    vis: Option<&VisibilityMatcher>,
    hidden: &[usize],
    path: &[u8],
    held: Option<Held>,
    checked: &[Checked],
) -> StatAnswer {
    let mut patch = Patch {
        dev: device(table, hidden, path),
        ..Patch::default()
    };
    let Some(held) = held else {
        let prefixes = table.mount_prefixes(hidden);
        let Some((name, nlink)) = namespace_stat(vis, &prefixes, table, path) else {
            return StatAnswer::Missing;
        };
        patch.name = Some(name);
        patch.nlink = Some(nlink);
        overlay(table.node(path), true, &mut patch);
        return StatAnswer::Made(patch);
    };
    if let (true, Some(nlink)) = (held.directory, held.nlink) {
        let prefixes = table.mount_prefixes(hidden);
        let folders = namespace_folders(vis, &prefixes, table, path);
        if checked.len() < folders.len() {
            return StatAnswer::Check(folders.into_iter().collect());
        }
        let added = checked
            .iter()
            .filter(|held| matches!(held, Checked::Missing | Checked::Other))
            .count() as u64;
        if added > 0 {
            patch.nlink = Some(nlink + added);
        }
    }
    if held.root {
        let name = rstrip_slash(path).rsplit(|c| *c == b'/').next();
        if let Some(name) = name.filter(|name| !name.is_empty()) {
            patch.name = Some(name.to_vec());
        }
    }
    overlay(table.node(path), held.dated, &mut patch);
    StatAnswer::Row(patch)
}

/// What the dispatcher sets on each row of a subtree read of `path`, in
/// order: a link for each mount point a directory in it holds that the
/// read holds nothing at, as `stat_answer` counts one for a stat, then the
/// overlay of the entry's path, and the device.
pub fn tree_answer(
    table: &Namespace,
    vis: Option<&VisibilityMatcher>,
    hidden: &[usize],
    path: &[u8],
    entries: &[Entry<'_>],
) -> Vec<Patch> {
    let dev = device(table, hidden, path);
    let base = rstrip_slash(path);
    let mut under = base.to_vec();
    under.push(b'/');
    let mut folders: Vec<&[u8]> = Vec::new();
    for prefix in table.mount_prefixes(hidden) {
        let point = rstrip_slash(prefix);
        let Some(rel) = point.strip_prefix(under.as_slice()) else {
            continue;
        };
        if !path_visible(vis, prefix) {
            continue;
        }
        let ends = rel.iter().enumerate().filter(|(_, c)| **c == b'/');
        for (end, _) in ends.skip(1) {
            folders.push(&rel[..end]);
        }
        if rel.contains(&b'/') {
            folders.push(rel);
        }
    }
    folders.sort_unstable();
    folders.dedup();
    let mut added: HashMap<&[u8], u64> = HashMap::new();
    if !folders.is_empty() {
        let held: HashSet<&[u8]> = entries.iter().map(|entry| entry.rel).collect();
        for folder in folders {
            if held.contains(folder) {
                continue;
            }
            let parent = &folder[..folder.iter().rposition(|c| *c == b'/').unwrap_or(0)];
            *added.entry(parent).or_default() += 1;
        }
    }
    let mut key = under;
    let stem = key.len();
    entries
        .iter()
        .map(|entry| {
            let mut patch = Patch {
                dev,
                ..Patch::default()
            };
            if let Some(nlink) = entry.nlink
                && let Some(count) = added.get(entry.rel)
            {
                patch.nlink = Some(nlink + count);
            }
            key.truncate(stem);
            key.extend_from_slice(entry.rel);
            overlay(table.node(&key), entry.dated, &mut patch);
            patch
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::mount::namespace::NodeMeta;

    fn text(value: &str) -> Text {
        value.as_bytes().to_vec()
    }

    fn table(links: &[(&str, &str)]) -> Namespace {
        let mut table = Namespace::new();
        let entries = links
            .iter()
            .map(|(link, target)| {
                let meta = NodeMeta {
                    target: Some(text(target)),
                    ..NodeMeta::default()
                };
                (text(link), meta)
            })
            .collect();
        table.load(entries, false, 0.0);
        table
    }

    fn spec(path: &str) -> PathSpec<'_> {
        PathSpec {
            path: path.as_bytes(),
            raw: path.as_bytes(),
            ..PathSpec::default()
        }
    }

    fn op<'a>(classes: u32, path: PathSpec<'a>) -> Op<'a> {
        Op {
            classes,
            path,
            ..Op::default()
        }
    }

    fn followed_judge(which: Which) -> Event {
        Event::Judge(vec![
            Subject::Typed(which),
            Subject::Walked(which),
            Subject::Followed(which),
        ])
    }

    #[test]
    fn a_plain_path_walks_to_itself_and_is_judged_once_followed() {
        let events = walk(&table(&[]), None, &op(0, spec("/d/f")), &[]);
        assert_eq!(
            events,
            [Event::Follow, followed_judge(Which::Path), Event::Operands]
        );
    }

    #[test]
    fn links_above_the_name_walk_and_a_link_at_it_follows() {
        let links = table(&[("/l", "/real"), ("/real/x", "y")]);
        let events = walk(&links, None, &op(0, spec("/l/f")), &[]);
        assert_eq!(
            events,
            [
                Event::Walked(Which::Path, text("/real/f")),
                Event::Follow,
                followed_judge(Which::Path),
                Event::Operands
            ]
        );
        let events = walk(&links, None, &op(0, spec("/l/x")), &[]);
        assert_eq!(events[0], Event::Walked(Which::Path, text("/real/x")));
        assert_eq!(events[2], Event::Followed(Which::Path, text("/real/y")));
        let lstat = Op {
            nofollow: true,
            ..op(0, spec("/l"))
        };
        assert_eq!(
            walk(&links, None, &lstat, &[]),
            [
                Event::NoFollow,
                Event::Judge(vec![
                    Subject::Typed(Which::Path),
                    Subject::Walked(Which::Path)
                ]),
                Event::Follow,
                Event::Operands
            ]
        );
    }

    #[test]
    fn a_hidden_path_is_missing_and_a_create_beside_it_denied() {
        let vis = matcher(br#"{"visibility": {"hidden": {"paths": [[47,115]]}}}"#).unwrap();
        let events = walk(&table(&[]), Some(&vis), &op(0, spec("/s/x")), &[]);
        assert_eq!(
            events,
            [Event::Refuse(Errno::Enoent, Subject::Text(text("/s/x")))]
        );
        let create = op(HIDDEN_CREATE | FILE_CREATE, spec("/s"));
        let events = walk(&table(&[]), Some(&vis), &create, &[]);
        assert_eq!(
            events,
            [Event::Refuse(Errno::Eacces, Subject::Text(text("/s")))]
        );
    }

    #[test]
    fn a_dot_walk_asks_its_probes_one_round_at_a_time() {
        let dotted = PathSpec {
            path: b"/f",
            raw: b"d/../f",
            dotted: Some(b"/d/../f"),
            walk_error: false,
        };
        let empty = table(&[]);
        assert_eq!(
            walk(&empty, None, &op(0, dotted), &[]),
            [Event::Probe(text("/d"), 0)]
        );
        let events = walk(&empty, None, &op(0, dotted), &[(text("/d"), true, true)]);
        assert_eq!(
            events,
            [Event::Follow, followed_judge(Which::Path), Event::Operands]
        );
        let events = walk(&empty, None, &op(0, dotted), &[(text("/d"), false, false)]);
        assert_eq!(
            events,
            [Event::Refuse(
                Errno::DotEnoent,
                Subject::Text(text("d/../f"))
            )]
        );
        let mut late = op(0, spec("/f"));
        late.operands.push(dotted);
        let events = walk(&empty, None, &late, &[]);
        assert_eq!(events.last(), Some(&Event::FollowLater));
        let walked = Walk {
            path: text("/f"),
            ..Walk::default()
        };
        assert_eq!(
            follow(&empty, None, &late, Some(&walked), &[]).last(),
            Some(&Event::Probe(text("/d"), 0))
        );
        let events = follow(&empty, None, &late, None, &[(text("/d"), true, true)]);
        assert_eq!(events.last(), Some(&followed_judge(Which::Operand(0))));
        let moved = [(text("/gone"), true, true), (text("/d"), true, true)];
        assert_eq!(
            follow(&empty, None, &late, None, &moved).last(),
            Some(&Event::Probe(text("/d"), 0))
        );
    }

    #[test]
    fn a_copy_destination_is_judged_where_its_link_leads() {
        let links = table(&[("/l", "/real")]);
        let copy = Op {
            dst: Some(spec("/l")),
            ..op(COPY | DESTINATION, spec("/f"))
        };
        let events = walk(&links, None, &copy, &[]);
        let followed = events
            .iter()
            .position(|event| *event == Event::Followed(Which::Dst, text("/real")));
        let judged = events
            .iter()
            .position(|event| *event == Event::Judge(vec![Subject::Followed(Which::Dst)]));
        assert!(followed.is_some() && followed < judged, "{events:?}");
    }

    #[test]
    fn a_copy_onto_itself_is_invalid_and_a_loop_refused() {
        let links = table(&[("/l", "/f"), ("/a", "/b"), ("/b", "/a")]);
        let copy = Op {
            dst: Some(spec("/l")),
            ..op(COPY | DESTINATION, spec("/f"))
        };
        let events = walk(&links, None, &copy, &[]);
        assert_eq!(
            events.last(),
            Some(&Event::Refuse(Errno::Einval, Subject::Followed(Which::Dst)))
        );
        let events = walk(&links, None, &op(0, spec("/a/f")), &[]);
        assert_eq!(
            events,
            [Event::Refuse(Errno::Eloop, Subject::Typed(Which::Path))]
        );
        let events = walk(&links, None, &op(0, spec("/a")), &[]);
        assert_eq!(
            events.last(),
            Some(&Event::Refuse(Errno::Eloop, Subject::Walked(Which::Path)))
        );
    }

    fn mounted(links: &[(&str, &str)], prefixes: &[&str]) -> Namespace {
        let mut table = table(links);
        let prefixes: Vec<&[u8]> = prefixes.iter().map(|prefix| prefix.as_bytes()).collect();
        table.set_mounts(&prefixes);
        table
    }

    fn directory(nlink: u64) -> Held {
        Held {
            directory: true,
            dated: true,
            nlink: Some(nlink),
            ..Held::default()
        }
    }

    #[test]
    fn a_path_is_on_its_longest_mount_and_the_first_of_equals() {
        let table = mounted(&[], &["/", "/data", "/data/s/", "/data/"]);
        assert_eq!(device(&table, &[], b"/data/s/f"), ident(b"/data/s/"));
        assert_eq!(device(&table, &[], b"/data/f"), ident(b"/data/"));
        assert_eq!(device(&table, &[2], b"/data/s/f"), ident(b"/data/"));
        assert_eq!(device(&table, &[], b"/etc"), ident(b"/"));
        assert_eq!(device(&mounted(&[], &[]), &[], b"/etc"), ident(b"/"));
    }

    #[test]
    fn a_mount_root_is_named_as_mounted_and_a_file_gains_no_link() {
        let table = mounted(&[], &["/data/"]);
        let root = Held {
            root: true,
            nlink: Some(1),
            ..Held::default()
        };
        let StatAnswer::Row(patch) = stat_answer(&table, None, &[], b"/data/", Some(root), &[])
        else {
            panic!("a row")
        };
        assert_eq!(patch.name, Some(text("data")));
        assert_eq!(patch.nlink, None);
        assert_eq!(patch.dev, ident(b"/data/"));
        let StatAnswer::Row(patch) = stat_answer(&table, None, &[], b"/", Some(root), &[]) else {
            panic!("a row")
        };
        assert_eq!(patch.name, None);
    }

    #[test]
    fn a_directory_counts_each_folder_its_store_holds_no_directory_at() {
        let table = mounted(&[("/data/x/l", "/f")], &["/data/", "/data/a/", "/data/b/"]);
        let asked = stat_answer(&table, None, &[], b"/data", Some(directory(2)), &[]);
        assert_eq!(
            asked,
            StatAnswer::Check(vec![text("a"), text("b"), text("x")])
        );
        let checked = [Checked::Missing, Checked::Directory, Checked::Unchecked];
        let StatAnswer::Row(patch) =
            stat_answer(&table, None, &[], b"/data", Some(directory(2)), &checked)
        else {
            panic!("a row")
        };
        assert_eq!(patch.nlink, Some(3));
        let unknown = Held {
            nlink: None,
            ..directory(2)
        };
        assert!(matches!(
            stat_answer(&table, None, &[], b"/data", Some(unknown), &[]),
            StatAnswer::Row(Patch { nlink: None, .. })
        ));
    }

    #[test]
    fn a_miss_stands_unless_the_namespace_makes_a_directory_there() {
        let table = mounted(&[], &["/data/", "/data/x/y/"]);
        assert_eq!(
            stat_answer(&table, None, &[], b"/data/z", None, &[]),
            StatAnswer::Missing
        );
        let StatAnswer::Made(patch) = stat_answer(&table, None, &[], b"/data/x", None, &[]) else {
            panic!("a made directory")
        };
        assert_eq!(patch.name, Some(text("x")));
        assert_eq!(patch.nlink, Some(3));
        assert_eq!(patch.dev, ident(b"/data/"));
        assert_eq!(
            stat_answer(&table, None, &[1], b"/data/x", None, &[]),
            StatAnswer::Missing
        );
    }

    #[test]
    fn the_overlay_lays_over_a_row_and_fills_a_missing_time() {
        let mut table = mounted(&[], &["/data/"]);
        table.load(
            vec![(
                text("/data/f"),
                NodeMeta {
                    mode: Some(0o600),
                    observed_mtime: Some(7.0),
                    ..NodeMeta::default()
                },
            )],
            false,
            0.0,
        );
        let file = Held::default();
        let StatAnswer::Row(patch) = stat_answer(&table, None, &[], b"/data/f", Some(file), &[])
        else {
            panic!("a row")
        };
        assert_eq!((patch.mode, patch.modified), (Some(0o600), Some(7.0)));
    }

    #[test]
    fn a_tree_counts_deeper_mount_points_and_lays_each_overlay() {
        let mut table = mounted(&[], &["/data/", "/data/a/m/", "/data/a/b/n/"]);
        table.load(
            vec![(
                text("/data/a/f"),
                NodeMeta {
                    mtime: Some(3.0),
                    ..NodeMeta::default()
                },
            )],
            false,
            0.0,
        );
        let entries = [
            Entry {
                rel: b"a",
                dated: true,
                nlink: Some(2),
            },
            Entry {
                rel: b"a/b",
                dated: true,
                nlink: Some(2),
            },
            Entry {
                rel: b"a/f",
                dated: true,
                nlink: Some(1),
            },
        ];
        let patches = tree_answer(&table, None, &[], b"/data", &entries);
        assert_eq!(patches[0].nlink, Some(3));
        assert_eq!(patches[1].nlink, Some(3));
        assert_eq!(patches[2].nlink, None);
        assert_eq!(patches[2].modified, Some(3.0));
        assert!(patches.iter().all(|patch| patch.dev == ident(b"/data/")));
    }
}
