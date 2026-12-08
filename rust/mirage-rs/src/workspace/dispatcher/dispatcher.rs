use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use crate::StreamError;
use crate::policy::stream::visibility_matcher;
use crate::utils::path::{
    Cycle, Text, ends_at_dot, parent, points, posix_normpath, rstrip_slash, trace_symlinks,
};
use crate::workspace::mount::namespace::Namespace;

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
}
