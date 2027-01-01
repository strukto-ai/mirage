use std::task::Poll;

use crate::commands::builtin::utils::records;
use crate::constants::{KEPT, MAX_HELD, MAX_LINKS};
use crate::descriptor;
pub(super) use crate::request::Io;
use crate::request::{Opening, Reply, Request, Unread, bytes};

/// The failures of opening an input, which sed reports and reads on past,
/// as it does a store's own; any other is a read error that stops it.
const OPEN_FAILURES: [&str; 6] = ["ENOENT", "EACCES", "EPERM", "EROFS", "ENOTDIR", "ELOOP"];

/// A read the host could not serve, as its reply words it.
pub(super) struct Failure {
    pub(super) text: Vec<u8>,
    reply: Reply,
}

impl Failure {
    fn no_memory() -> Failure {
        Self::from(Reply {
            error: Some("Cannot allocate memory".into()),
            errno: Some("ENOMEM".into()),
            ..Reply::default()
        })
    }

    pub(super) fn from(reply: Reply) -> Failure {
        Failure {
            text: bytes(reply.error.as_deref().unwrap_or_default()),
            reply,
        }
    }

    /// Whether the input never opened, which sed reads past.
    pub(super) fn unopened(&self) -> bool {
        self.reply.store || self.reply.names(&OPEN_FAILURES)
    }

    pub(super) fn names(&self, conditions: &[&str]) -> bool {
        self.reply.names(conditions)
    }
}

pub(super) fn read_error(name: &[u8], failure: &Failure) -> Vec<u8> {
    [
        b"sed: read error on ".as_slice(),
        name,
        b": ",
        &failure.text,
        b"\n",
    ]
    .concat()
}

pub(super) fn cannot_read(name: &[u8], failure: &Failure) -> Vec<u8> {
    [
        b"sed: can't read ".as_slice(),
        name,
        b": ",
        &failure.text,
        b"\n",
    ]
    .concat()
}

/// A line and whether a newline ended it.
pub(super) type Line = (Vec<u8>, bool);

/// The next line and the input it came from, or the read error that ends
/// the run.
type Taken = Result<Option<(Line, usize)>, Vec<u8>>;

/// The lines of one input, read through one growing buffer and pulled
/// from the host only as far as the next line needs: a line's pieces are
/// searched once each, however many chunks it arrives in.
pub(super) struct LineReader {
    pub(super) fd: u32,
    open: Option<(Vec<u8>, Opening)>,
    /// The byte lines end at: -z's NUL, or the newline.
    delimiter: u8,
    buf: Vec<u8>,
    spare: Vec<u8>,
    start: usize,
    scanned: usize,
    ended: bool,
    /// Whether any chunk arrived.
    pub(super) started: bool,
    waiting: bool,
    failed: Option<Failure>,
}

impl LineReader {
    pub(super) fn new(io: &mut Io, name: Vec<u8>, opening: Opening, delimiter: u8) -> LineReader {
        LineReader {
            fd: io.fd(),
            open: Some((name, opening)),
            delimiter,
            buf: Vec::new(),
            spare: Vec::new(),
            start: 0,
            scanned: 0,
            ended: false,
            started: false,
            waiting: false,
            failed: None,
        }
    }

    fn pull(&mut self, io: &mut Io) {
        if !std::mem::replace(&mut self.waiting, true) {
            let open = self.open.take();
            io.push(Request::Read {
                fd: self.fd,
                open,
                least: 0,
            });
        }
    }

    /// Whether another byte follows, pulling no more than it takes to see
    /// one.
    pub(super) fn peek(&mut self, io: &mut Io) -> Poll<Result<bool, Failure>> {
        if self.start < self.buf.len() {
            return Poll::Ready(Ok(true));
        }
        if self.ended {
            return Poll::Ready(Ok(false));
        }
        if let Some(failure) = self.failed.take() {
            return Poll::Ready(Err(failure));
        }
        self.pull(io);
        Poll::Pending
    }

    /// The next line, None at the end.
    pub(super) fn line(&mut self, io: &mut Io) -> Poll<Result<Option<Line>, Failure>> {
        if self.start > self.buf.len() / 2 {
            self.buf.drain(..self.start);
            self.scanned = self.scanned.saturating_sub(self.start);
            self.start = 0;
            crate::release_capacity(&mut self.buf);
        }
        let from = self.scanned.max(self.start);
        let cut = memchr::memchr(self.delimiter, &self.buf[from..]).map(|at| from + at);
        // A line longer than sed holds is a read it cannot make.
        if cut.unwrap_or(self.buf.len()) - self.start > MAX_HELD {
            return Poll::Ready(Err(Failure::no_memory()));
        }
        if let Some(cut) = cut {
            let line = self.take(cut, cut + 1);
            return Poll::Ready(Ok(Some((line, true))));
        }
        self.scanned = self.buf.len();
        if self.ended {
            if self.start >= self.buf.len() {
                return Poll::Ready(Ok(None));
            }
            let end = self.buf.len();
            let line = self.take(end, end);
            return Poll::Ready(Ok(Some((line, false))));
        }
        if let Some(failure) = self.failed.take() {
            return Poll::Ready(Err(failure));
        }
        self.pull(io);
        Poll::Pending
    }

    /// The bytes from `start` to `cut` as a line, the reader going on at
    /// `next`. A long line that begins the buffer and leaves little after it
    /// takes the buffer itself, what follows moving to a fresh one, so the
    /// line is never held twice.
    fn take(&mut self, cut: usize, next: usize) -> Vec<u8> {
        const SHORT: usize = 64 * 1024;
        if self.start == 0 && cut > SHORT && self.buf.len() - next <= SHORT {
            let rest = self.buf[next..].to_vec();
            let mut line = std::mem::replace(&mut self.buf, rest);
            line.truncate(cut);
            self.scanned = 0;
            return line;
        }
        let mut line = std::mem::take(&mut self.spare);
        line.extend_from_slice(&self.buf[self.start..cut]);
        self.start = next;
        self.scanned = next;
        line
    }

    /// What arrived and no line has taken yet.
    pub(super) fn rest(&mut self) -> Vec<u8> {
        let rest = self.buf.split_off(self.start.min(self.buf.len()));
        self.start = self.buf.len();
        self.scanned = self.start;
        rest
    }

    pub(super) fn recycle(&mut self, mut bytes: Vec<u8>) {
        bytes.clear();
        if bytes.capacity() <= KEPT && bytes.capacity() > self.spare.capacity() {
            self.spare = bytes;
        }
    }

    /// Whether the host still holds the input open.
    pub(super) fn live(&self) -> bool {
        self.open.is_none() && !self.ended && self.failed.is_none()
    }

    pub(super) fn answer(&mut self, reply: Reply, data: &[u8]) {
        self.waiting = false;
        if reply.error.is_some() {
            self.failed = Some(Failure::from(reply));
        } else if reply.end {
            self.ended = true;
        } else {
            self.started = true;
            if self.start > self.buf.len() / 2 {
                self.buf.drain(..self.start);
                crate::release_capacity(&mut self.buf);
                self.scanned -= self.start;
                self.start = 0;
            }
            if records::append(&mut self.buf, data).is_err() {
                self.failed = Some(Failure::no_memory());
            }
        }
    }
}

/// One input as `F` names it, and the operand it is, from 1.
pub(super) struct Input {
    pub(super) name: Vec<u8>,
    pub(super) opening: Opening,
}

/// A name looked up link by link: under --follow-symlinks to what it
/// names, each link's target read against the link's own directory as
/// sed joins them, otherwise once, to tell a link -i replaces.
pub(super) struct Follow {
    operand: Vec<u8>,
    name: Vec<u8>,
    follow: bool,
    links: usize,
    waiting: bool,
    reply: Option<Reply>,
}

/// A followed name, and whether a link stood on the way.
pub(super) type Followed = Result<(Vec<u8>, bool), Vec<u8>>;

impl Follow {
    pub(super) fn new(name: Vec<u8>, follow: bool) -> Follow {
        Follow {
            operand: name.clone(),
            name,
            follow,
            links: 0,
            waiting: false,
            reply: None,
        }
    }

    pub(super) fn answer(&mut self, reply: Reply) {
        self.waiting = false;
        self.reply = Some(reply);
    }

    pub(super) fn poll(&mut self, io: &mut Io) -> Poll<Followed> {
        loop {
            let Some(reply) = self.reply.take() else {
                if !std::mem::replace(&mut self.waiting, true) {
                    io.push(Request::Readlink {
                        path: self.name.clone(),
                    });
                }
                return Poll::Pending;
            };
            let target = match (reply.error, reply.target) {
                (Some(_), _) if !self.follow => return Poll::Ready(Ok((self.name.clone(), false))),
                (Some(text), _) => {
                    let message = [
                        b"sed: couldn't readlink ".as_slice(),
                        &self.name,
                        b": ",
                        &bytes(&text),
                        b"\n",
                    ];
                    return Poll::Ready(Err(message.concat()));
                }
                (None, None) => return Poll::Ready(Ok((self.name.clone(), self.links > 0))),
                (None, Some(target)) => bytes(&target),
            };
            self.links += 1;
            if !self.follow {
                return Poll::Ready(Ok((self.name.clone(), true)));
            }
            if self.links > MAX_LINKS {
                let message = [
                    b"sed: couldn't follow symlink ".as_slice(),
                    &self.operand,
                    b": Too many levels of symbolic links\n",
                ];
                return Poll::Ready(Err(message.concat()));
            }
            let dir = match self.name.iter().rposition(|&c| c == b'/') {
                Some(slash) if !target.starts_with(b"/") => &self.name[..=slash],
                _ => b"".as_slice(),
            };
            self.name = [dir, &target].concat();
        }
    }
}

/// What reading an input reported along the way: the inputs that never
/// opened, which sed names and reads past.
#[derive(Default)]
pub(super) struct Notes {
    pub(super) stderr: Vec<u8>,
    pub(super) bad: bool,
}

impl Notes {
    fn unopened(&mut self, name: &[u8], failure: &Failure) {
        self.bad = true;
        self.stderr.extend_from_slice(&cannot_read(name, failure));
    }
}

/// The input lines, one input after another, with the one-byte look-ahead
/// sed needs for `$`, `n` and `N`: an input that fails as it is looked
/// into ends there without a word, where reading on reports it.
pub(super) struct Feed {
    pub(super) inputs: Vec<Input>,
    /// The inputs it reads: all of them, or under -i one.
    pub(super) range: std::ops::Range<usize>,
    /// The input opened last.
    pub(super) index: Option<usize>,
    pub(super) reader: Option<LineReader>,
    /// The look-ahead's answer, until the next line is taken.
    more: Option<bool>,
    delimiter: u8,
    /// --follow-symlinks: each input is followed to what it names before
    /// it opens.
    follow: bool,
    pub(super) resolving: Option<Follow>,
    /// Whether the input `advance` moved to waits to open.
    opening: bool,
    /// What the host said at a stop of whether the run may leave the rest
    /// of an input, by its index, unread.
    pub(super) unread: Unread<usize>,
}

impl Feed {
    pub(super) fn new(inputs: Vec<Input>, delimiter: u8, follow: bool) -> Feed {
        Feed {
            range: 0..inputs.len(),
            inputs,
            index: None,
            reader: None,
            more: None,
            delimiter,
            follow,
            resolving: None,
            unread: Unread::default(),
            opening: false,
        }
    }

    /// Look input `index` up, followed to what it names under
    /// --follow-symlinks, which then names it: whether a link stood there.
    /// Standard input is no name to look up.
    pub(super) fn resolve(&mut self, index: usize, io: &mut Io) -> Poll<Result<bool, Vec<u8>>> {
        let input = &self.inputs[index];
        let follow = self.follow;
        let resolving = self
            .resolving
            .get_or_insert_with(|| Follow::new(input.name.clone(), follow));
        let followed = match resolving.poll(io) {
            Poll::Pending => return Poll::Pending,
            Poll::Ready(followed) => followed,
        };
        self.resolving = None;
        Poll::Ready(followed.map(|(name, linked)| {
            if follow {
                self.inputs[index].name = name;
            }
            linked
        }))
    }

    /// Open the input `advance` moved to, followed first under
    /// --follow-symlinks, standard input as it is; a name that cannot be
    /// followed ends the run. Only an input waiting to open comes here, so
    /// a line read costs no call.
    #[cold]
    fn open(&mut self, io: &mut Io) -> Poll<Result<(), Vec<u8>>> {
        let Some(index) = self.index else {
            self.opening = false;
            return Poll::Ready(Ok(()));
        };
        if self.follow && self.inputs[index].name != b"-" {
            match self.resolve(index, io) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(message)) => {
                    self.opening = false;
                    return Poll::Ready(Err(message));
                }
                Poll::Ready(Ok(_)) => {}
            }
        }
        self.opening = false;
        let input = &self.inputs[index];
        self.reader = Some(LineReader::new(
            io,
            input.name.clone(),
            input.opening,
            self.delimiter,
        ));
        Poll::Ready(Ok(()))
    }

    /// Read input `index` alone, from `reader`, which opened it.
    pub(super) fn only(&mut self, index: usize, reader: LineReader) {
        self.range = index..index + 1;
        self.index = Some(index);
        self.reader = Some(reader);
        self.opening = false;
        self.more = None;
    }

    pub(super) fn name(&self) -> &[u8] {
        self.index
            .map_or(b"-".as_slice(), |index| &self.inputs[index].name)
    }

    /// Whether the input read now is standard input.
    pub(super) fn on_stdin(&self) -> bool {
        self.index
            .is_some_and(|index| self.inputs[index].name == b"-")
    }

    /// Whether the input read now is a descriptor.
    pub(super) fn on_descriptor(&self) -> bool {
        self.index
            .is_some_and(|index| descriptor(&self.inputs[index].name))
    }

    /// Whether the input read now is the last one and a file, not
    /// standard input or a descriptor: what it holds past here no
    /// reader after sed shares, no writer waits to hand on, and no input
    /// after it waits to open.
    pub(super) fn on_last_file(&self) -> bool {
        self.index.is_some_and(|index| {
            index + 1 == self.range.end && !descriptor(&self.inputs[index].name)
        })
    }

    /// Whether the rest of the input read now may go unread, the last file
    /// (`on_last_file`) the host finds a file and not a named pipe, whose
    /// writer would meet a closed reader (`request::leaves_unread`); None
    /// while the host's answer is out. The host is asked once an input.
    pub(super) fn leaves_unread(&mut self, io: &mut Io) -> Option<bool> {
        let index = self.index?;
        if self.unread.asks(&index) {
            io.push(Request::StatUnread {
                path: self.inputs[index].name.clone(),
            });
        }
        self.unread.answer()
    }

    /// Move to the next input, which `open` opens.
    fn advance(&mut self) -> bool {
        let next = self.index.map_or(self.range.start, |index| index + 1);
        if next >= self.range.end {
            return false;
        }
        self.index = Some(next);
        self.reader = None;
        self.opening = true;
        true
    }

    /// The next line and the input it came from, None once every input
    /// has ended; a read error ends the run with its message.
    pub(super) fn read(&mut self, io: &mut Io, notes: &mut Notes) -> Poll<Taken> {
        self.more = None;
        loop {
            if self.opening {
                match self.open(io) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(message)) => return Poll::Ready(Err(message)),
                    Poll::Ready(Ok(())) => {}
                }
            }
            if let Some(reader) = &mut self.reader {
                let index = self.index.unwrap_or_default();
                match reader.line(io) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Ok(Some(line))) => return Poll::Ready(Ok(Some((line, index)))),
                    Poll::Ready(Ok(None)) => self.reader = None,
                    Poll::Ready(Err(failure)) => {
                        let started = reader.started;
                        self.reader = None;
                        let name = &self.inputs[index].name;
                        if failure.unopened() && !started {
                            notes.unopened(name, &failure);
                        } else {
                            let shown = if name == b"-" {
                                b"stdin".as_slice()
                            } else {
                                name
                            };
                            return Poll::Ready(Err(read_error(shown, &failure)));
                        }
                    }
                }
            }
            if !self.advance() {
                return Poll::Ready(Ok(None));
            }
        }
    }

    /// Whether another line follows, in the current input only when
    /// `within`; a name the look-ahead cannot follow ends the run.
    pub(super) fn more(
        &mut self,
        within: bool,
        io: &mut Io,
        notes: &mut Notes,
    ) -> Poll<Result<bool, Vec<u8>>> {
        if let Some(more) = self.more {
            return Poll::Ready(Ok(more));
        }
        loop {
            if self.opening {
                match self.open(io) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(message)) => return Poll::Ready(Err(message)),
                    Poll::Ready(Ok(())) => {}
                }
            }
            if let Some(reader) = &mut self.reader {
                match reader.peek(io) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Ok(true)) => {
                        self.more = Some(true);
                        return Poll::Ready(Ok(true));
                    }
                    Poll::Ready(Ok(false)) => {}
                    Poll::Ready(Err(failure)) => {
                        if failure.unopened() && !reader.started {
                            let name = &self.inputs[self.index.unwrap_or_default()].name;
                            notes.unopened(name, &failure);
                        }
                    }
                }
                self.reader = None;
            }
            if within || !self.advance() {
                self.more = Some(false);
                return Poll::Ready(Ok(false));
            }
        }
    }
}
