//! The operations a stream that reaches files and commands asks its host
//! for, and the host's answers, which awk, sed, split, csplit and od
//! share.

use std::borrow::Cow;
#[cfg(feature = "gh")]
use std::collections::BTreeMap;
use std::collections::VecDeque;

use serde::ser::SerializeMap;
use serde::{Deserialize, Serializer};
use serde_json::{Map, Value as Json};

use crate::{Stream, StreamError};

/// How a write lands in its file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WriteMode {
    /// Empty the file first.
    Truncate,
    Append,
    /// Write the file whole as one streamed write, its bytes landing as
    /// this write and the appends after it carry them.
    Create,
    /// Write the file whole from this write's bytes alone, now.
    Whole,
    /// Replace the file whole, once flushed, with what this write and the
    /// appends after it carry; never flushed, it changes nothing.
    Replace,
    /// Append what a spool holds past its first `skip` bytes, and drop
    /// the spool.
    Spool {
        fd: u32,
        skip: u64,
    },
    /// Write the file whole from `size` bytes of a spool past its first
    /// `skip`, keeping the spool.
    Window {
        fd: u32,
        skip: u64,
        size: u64,
    },
    /// Append `size` bytes of a spool past its first `skip`, keeping the
    /// spool.
    Slice {
        fd: u32,
        skip: u64,
        size: u64,
    },
}

/// What a read opens: an operand still as typed, a name standing in for
/// one (unzip's `X.zip` for `X`), read as that operand is, a name a
/// program reads (where `-` and `/dev/stdin` are standard input), a file
/// a script names, which no spelling of standard input stands for, or a
/// spool the run filled, past its first `skip` bytes; a window, `size`
/// bytes of a spool, comes whole in one reply and leaves nothing open. A
/// range, `Range(operand, skip, size)`, opens an operand past its first
/// `skip` bytes, at most `size` of them, where the host knows the file's
/// length, which its first reply says (`skipped`, `size`); otherwise the
/// host reads the operand from its start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Opening {
    Operand(usize),
    AsOperand,
    Name,
    File,
    Spool { fd: u32, skip: u64 },
    Window { fd: u32, skip: u64, size: u64 },
    Range(usize, u64, Option<u64>),
}

/// What the host is asked to do, in the order the run asks.
#[derive(Debug)]
pub(crate) enum Request {
    /// Time-zone facts.
    Date {
        zone: Option<String>,
        instant: Option<i64>,
        year: Option<i64>,
    },
    /// The time now, as whole seconds and nanoseconds.
    Clock,
    /// The next chunk of input `fd`; the first read of a named input says
    /// which file, and which operand when it is one still as typed. A file
    /// read whole asks for `least` bytes a reply, the host gathering chunks
    /// until it has them or the input ends, when the last of them come with
    /// `end`.
    Read {
        fd: u32,
        open: Option<(Vec<u8>, Opening)>,
        least: u64,
    },
    /// Let go of input `fd`, or of spool `fd` unsent.
    Close {
        fd: u32,
    },
    /// Read an input whole into spool `spool`, the host's own, and answer
    /// its length.
    Fill {
        spool: u32,
        open: (Vec<u8>, Opening),
    },
    Unlink {
        path: Vec<u8>,
    },
    /// A file the run writes and moves or removes before it ends, which
    /// the host removes when the run ends first, cancelled or failed.
    Scratch {
        path: Vec<u8>,
    },
    /// What stands at a path: a directory, a file, a link that leads to
    /// nothing found, or nothing.
    Stat {
        path: Vec<u8>,
    },
    /// What stands at the path of a file the run would leave unread past
    /// here (`leaves_unread`), as `Stat` asks it: a host that serves no
    /// named pipe there answers a file without looking.
    StatUnread {
        path: Vec<u8>,
    },
    /// Make one directory, its parent standing.
    Mkdir {
        path: Vec<u8>,
    },
    /// What a link holds, or that the name is no link; the name itself is
    /// never followed.
    Readlink {
        path: Vec<u8>,
    },
    /// Make a link at `path` that holds `target`, nothing standing there.
    Symlink {
        path: Vec<u8>,
        target: Vec<u8>,
    },
    /// Make `to` a copy of file `from`, its bytes and permission bits,
    /// in place of whatever stood there.
    Copy {
        from: Vec<u8>,
        to: Vec<u8>,
    },
    /// Move a name, a link moving as itself.
    Rename {
        from: Vec<u8>,
        to: Vec<u8>,
    },
    /// Hand standard input back what was read of it and not used, for the
    /// next command to read, where the host's input can take it back.
    Unread {
        data: Vec<u8>,
    },
    /// Remove one directory, which must be empty.
    Rmdir {
        path: Vec<u8>,
    },
    /// Set a file's permission bits.
    Chmod {
        path: Vec<u8>,
        mode: u32,
    },
    /// Read each time, in seconds since the epoch, on the session's wall
    /// clock, counted as an epoch is.
    Walls {
        times: Vec<i64>,
    },
    /// Set a file's modification time, in seconds since the epoch, or in
    /// the session's local time when `local`; its access time becomes now.
    Utime {
        path: Vec<u8>,
        mtime: i64,
        local: bool,
    },
    Write {
        path: Vec<u8>,
        mode: WriteMode,
        data: Vec<u8>,
    },
    /// Commit one file's writes, or every file's.
    Flush {
        path: Option<Vec<u8>>,
    },
    Spool {
        fd: u32,
        data: Vec<u8>,
    },
    /// Send a spool to the output and drop it; a window, `(skip, size)`,
    /// sends those bytes and keeps it.
    Emit {
        fd: u32,
        window: Option<(u64, u64)>,
    },
    /// Run a command line: its input a spool or the run's own, its output
    /// input `stdout` or the run's own.
    Run {
        command: Vec<u8>,
        stdin: Option<u32>,
        stdout: Option<u32>,
    },
    /// One call to the service an account CLI drives, which the host
    /// signs and sends: the JSON body, when there is one, as the payload.
    #[cfg(feature = "gh")]
    Http {
        method: String,
        path: String,
        params: Vec<(String, String)>,
        headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        /// `body` goes as it is rather than read as JSON by the host.
        raw_body: bool,
    },
    /// A Markdown attachment for the installation's GitHub repository.
    #[cfg(feature = "gh")]
    UploadAttachment {
        repository_id: String,
        name: String,
        content_type: String,
        bytes: Vec<u8>,
    },
    /// A file a command's option names, or standard input as `-`.
    #[cfg(feature = "gh")]
    ReadFile {
        flag: Option<String>,
        path: Option<String>,
        option: String,
    },
    /// The time, for a command that reads the clock.
    #[cfg(feature = "gh")]
    Now,
    /// Wait `seconds` on the host, for a command that polls.
    #[cfg(feature = "gh")]
    Sleep {
        seconds: u64,
    },
    /// Whether an object grown to `size` bytes still fits the workspace's
    /// memory, the host refusing it if not.
    Memory {
        size: u64,
    },
    /// The next batch of what the host planned for the run, as a JSON list,
    /// from its first member again when `start`; the reply says `end` with
    /// the last.
    Members {
        start: bool,
    },
    /// Run a jq program over one value; the reply's bytes are its outputs,
    /// a compact dump to a line, and the reply says what stopped it.
    #[cfg(feature = "gh")]
    Jq {
        program: String,
        doc: Vec<u8>,
    },
    /// End the run the way the host ends a command that failed.
    #[cfg(feature = "gh")]
    Fail {
        kind: &'static str,
        message: String,
        code: i32,
    },
}

/// Hand a payload on without copying it when nothing came before it.
pub(crate) fn take_payload(data: &mut Vec<u8>, payload: &mut Vec<u8>) {
    if data.is_empty() {
        std::mem::swap(data, payload);
    } else {
        data.append(payload);
    }
}

fn latin1(bytes: &[u8]) -> Cow<'_, str> {
    match str::from_utf8(bytes) {
        Ok(text) if text.is_ascii() => Cow::Borrowed(text),
        _ => Cow::Owned(crate::byte_text(bytes)),
    }
}

fn opening<M: SerializeMap>(header: &mut M, path: &[u8], opening: Opening) -> Result<(), M::Error> {
    match opening {
        Opening::Spool { fd, skip } => {
            header.serialize_entry("spool", &fd)?;
            if skip > 0 {
                header.serialize_entry("skip", &skip)?;
            }
        }
        Opening::Window { fd, skip, size } => {
            header.serialize_entry("spool", &fd)?;
            header.serialize_entry("skip", &skip)?;
            header.serialize_entry("size", &size)?;
        }
        Opening::Operand(operand) => {
            header.serialize_entry("path", &latin1(path))?;
            header.serialize_entry("operand", &operand)?;
        }
        Opening::Range(operand, skip, size) => {
            header.serialize_entry("path", &latin1(path))?;
            header.serialize_entry("operand", &operand)?;
            header.serialize_entry("skip", &skip)?;
            if let Some(size) = size {
                header.serialize_entry("size", &size)?;
            }
        }
        Opening::AsOperand => {
            header.serialize_entry("path", &latin1(path))?;
            header.serialize_entry("as_operand", &true)?;
        }
        Opening::File => {
            header.serialize_entry("path", &latin1(path))?;
            header.serialize_entry("file", &true)?;
        }
        Opening::Name => header.serialize_entry("path", &latin1(path))?,
    }
    Ok(())
}

impl Request {
    /// The request as the host reads it: its JSON header, its payload
    /// moved to `data`.
    pub(crate) fn encode(&mut self, data: &mut Vec<u8>) -> Vec<u8> {
        let mut out = Vec::with_capacity(64);
        let mut serializer = serde_json::Serializer::new(&mut out);
        let header = serializer
            .serialize_map(None)
            .expect("request header starts");
        self.write_header(header, data)
            .expect("request header serializes");
        out
    }

    fn write_header<M: SerializeMap>(
        &mut self,
        mut header: M,
        data: &mut Vec<u8>,
    ) -> Result<M::Ok, M::Error> {
        match self {
            Request::Date {
                zone,
                instant,
                year,
            } => {
                header.serialize_entry("op", "date")?;
                header.serialize_entry("zone", zone)?;
                if let Some(instant) = instant {
                    header.serialize_entry("instant", instant)?;
                }
                if let Some(year) = year {
                    header.serialize_entry("year", year)?;
                }
            }
            Request::Clock => header.serialize_entry("op", "clock")?,
            Request::Read { fd, open, least } => {
                header.serialize_entry("op", "read")?;
                header.serialize_entry("fd", fd)?;
                if *least > 0 {
                    header.serialize_entry("least", least)?;
                }
                if let Some((path, how)) = open {
                    opening(&mut header, path, *how)?;
                }
            }
            Request::Close { fd } => {
                header.serialize_entry("op", "close")?;
                header.serialize_entry("fd", fd)?;
            }
            Request::Fill {
                spool,
                open: (path, how),
            } => {
                header.serialize_entry("op", "fill")?;
                opening(&mut header, path, *how)?;
                header.serialize_entry("into", spool)?;
            }
            Request::Unlink { path } => {
                header.serialize_entry("op", "unlink")?;
                header.serialize_entry("path", &latin1(path))?;
            }
            Request::Scratch { path } => {
                header.serialize_entry("op", "scratch")?;
                header.serialize_entry("path", &latin1(path))?;
            }
            Request::Stat { path } => {
                header.serialize_entry("op", "stat")?;
                header.serialize_entry("path", &latin1(path))?;
            }
            Request::StatUnread { path } => {
                header.serialize_entry("op", "stat")?;
                header.serialize_entry("path", &latin1(path))?;
                header.serialize_entry("unread", &true)?;
            }
            Request::Mkdir { path } => {
                header.serialize_entry("op", "mkdir")?;
                header.serialize_entry("path", &latin1(path))?;
            }
            Request::Readlink { path } => {
                header.serialize_entry("op", "readlink")?;
                header.serialize_entry("path", &latin1(path))?;
            }
            Request::Symlink { path, target } => {
                header.serialize_entry("op", "symlink")?;
                header.serialize_entry("path", &latin1(path))?;
                header.serialize_entry("target", &latin1(target))?;
            }
            Request::Copy { from, to } => {
                header.serialize_entry("op", "copy")?;
                header.serialize_entry("path", &latin1(from))?;
                header.serialize_entry("to", &latin1(to))?;
            }
            Request::Rename { from, to } => {
                header.serialize_entry("op", "rename")?;
                header.serialize_entry("path", &latin1(from))?;
                header.serialize_entry("to", &latin1(to))?;
            }
            Request::Unread { data: payload } => {
                header.serialize_entry("op", "unread")?;
                take_payload(data, payload);
            }
            Request::Rmdir { path } => {
                header.serialize_entry("op", "rmdir")?;
                header.serialize_entry("path", &latin1(path))?;
            }
            Request::Chmod { path, mode } => {
                header.serialize_entry("op", "chmod")?;
                header.serialize_entry("path", &latin1(path))?;
                header.serialize_entry("mode", mode)?;
            }
            Request::Walls { times } => {
                header.serialize_entry("op", "walls")?;
                header.serialize_entry("times", times)?;
            }
            Request::Utime { path, mtime, local } => {
                header.serialize_entry("op", "utime")?;
                header.serialize_entry("path", &latin1(path))?;
                header.serialize_entry("mtime", mtime)?;
                header.serialize_entry("local", local)?;
            }
            Request::Write {
                path,
                mode,
                data: payload,
            } => {
                header.serialize_entry("op", "write")?;
                header.serialize_entry("path", &latin1(path))?;
                match mode {
                    WriteMode::Truncate => header.serialize_entry("append", &false)?,
                    WriteMode::Append => header.serialize_entry("append", &true)?,
                    WriteMode::Create => header.serialize_entry("create", &true)?,
                    WriteMode::Whole => header.serialize_entry("whole", &true)?,
                    WriteMode::Replace => header.serialize_entry("atomic", &true)?,
                    WriteMode::Spool { fd, skip } => {
                        header.serialize_entry("append", &true)?;
                        header.serialize_entry("spool", fd)?;
                        if *skip > 0 {
                            header.serialize_entry("skip", skip)?;
                        }
                    }
                    WriteMode::Window { fd, skip, size } => {
                        header.serialize_entry("create", &true)?;
                        header.serialize_entry("spool", fd)?;
                        header.serialize_entry("skip", skip)?;
                        header.serialize_entry("size", size)?;
                    }
                    WriteMode::Slice { fd, skip, size } => {
                        header.serialize_entry("append", &true)?;
                        header.serialize_entry("spool", fd)?;
                        header.serialize_entry("skip", skip)?;
                        header.serialize_entry("size", size)?;
                    }
                }
                take_payload(data, payload);
            }
            Request::Flush { path } => {
                header.serialize_entry("op", "flush")?;
                if let Some(path) = path {
                    header.serialize_entry("path", &latin1(path))?;
                }
            }
            Request::Spool { fd, data: payload } => {
                header.serialize_entry("op", "spool")?;
                header.serialize_entry("fd", fd)?;
                take_payload(data, payload);
            }
            Request::Emit { fd, window } => {
                header.serialize_entry("op", "emit")?;
                header.serialize_entry("fd", fd)?;
                if let Some((skip, size)) = window {
                    header.serialize_entry("skip", skip)?;
                    header.serialize_entry("size", size)?;
                }
            }
            Request::Run {
                command,
                stdin,
                stdout,
            } => {
                header.serialize_entry("op", "run")?;
                header.serialize_entry("command", &latin1(command))?;
                if let Some(stdin) = stdin {
                    header.serialize_entry("stdin", stdin)?;
                }
                if let Some(stdout) = stdout {
                    header.serialize_entry("stdout", stdout)?;
                }
            }
            #[cfg(feature = "gh")]
            Request::Http {
                method,
                path,
                params,
                headers,
                body,
                raw_body,
            } => {
                header.serialize_entry("op", "http")?;
                header.serialize_entry("method", method)?;
                header.serialize_entry("path", path)?;
                header.serialize_entry("params", params)?;
                header.serialize_entry("headers", headers)?;
                if let Some(payload) = body {
                    header.serialize_entry("has_body", &true)?;
                    if *raw_body {
                        header.serialize_entry("raw_body", &true)?;
                    }
                    take_payload(data, payload);
                }
            }
            #[cfg(feature = "gh")]
            Request::UploadAttachment {
                repository_id,
                name,
                content_type,
                bytes,
            } => {
                header.serialize_entry("op", "upload_attachment")?;
                header.serialize_entry("repository_id", repository_id)?;
                header.serialize_entry("name", name)?;
                header.serialize_entry("content_type", content_type)?;
                take_payload(data, bytes);
            }
            #[cfg(feature = "gh")]
            Request::ReadFile { flag, path, option } => {
                header.serialize_entry("op", "read_file")?;
                if let Some(flag) = flag {
                    header.serialize_entry("flag", flag)?;
                }
                if let Some(path) = path {
                    header.serialize_entry("path", path)?;
                }
                header.serialize_entry("option", option)?;
            }
            #[cfg(feature = "gh")]
            Request::Now => header.serialize_entry("op", "now")?,
            #[cfg(feature = "gh")]
            Request::Sleep { seconds } => {
                header.serialize_entry("op", "sleep")?;
                header.serialize_entry("seconds", seconds)?;
            }
            Request::Memory { size } => {
                header.serialize_entry("op", "memory")?;
                header.serialize_entry("size", size)?;
            }
            Request::Members { start } => {
                header.serialize_entry("op", "members")?;
                header.serialize_entry("start", start)?;
            }
            #[cfg(feature = "gh")]
            Request::Jq { program, doc } => {
                header.serialize_entry("op", "jq")?;
                header.serialize_entry("program", program)?;
                take_payload(data, doc);
            }
            #[cfg(feature = "gh")]
            Request::Fail {
                kind,
                message,
                code,
            } => {
                header.serialize_entry("op", "fail")?;
                header.serialize_entry("kind", kind)?;
                header.serialize_entry("message", message)?;
                header.serialize_entry("code", code)?;
            }
        }
        header.end()
    }

    /// Whether the host writes to the output while doing it.
    pub(crate) fn emits(&self) -> bool {
        matches!(
            self,
            Request::Emit { .. } | Request::Run { stdout: None, .. }
        )
    }
}

/// The host's answer to a request; its text is bytes, one character
/// each.
#[derive(Deserialize, Default)]
#[serde(default)]
pub(crate) struct Reply {
    /// The input ended; a read's bytes, if any, are its last.
    pub(crate) end: bool,
    /// Why an input, a write or a flush failed, as a diagnostic words it.
    pub(crate) error: Option<String>,
    /// The condition that failure names (`ENOENT`, `EISDIR`, ...), when
    /// the host's vocabulary names one.
    pub(crate) errno: Option<String>,
    /// Whether that failure is the store's own, which hands over nothing of
    /// an input it fails on, rather than one of the file.
    pub(crate) store: bool,
    /// A failed operand's diagnostic as the host words it, whole.
    pub(crate) line: Option<String>,
    /// The file a flush of every file failed on.
    pub(crate) path: Option<String>,
    /// Why the host refused outright, which ends the run.
    pub(crate) fatal: Option<String>,
    pub(crate) status: Option<f64>,
    /// A filled spool's length, or the length of the file a range opened.
    pub(crate) size: u64,
    /// How far into its file a range opened; none when the host read it
    /// from its start.
    pub(crate) skipped: Option<u64>,
    /// What a stat found: `dir` or `file`; none when nothing stands there.
    pub(crate) kind: Option<String>,
    /// The permission bits a stat found, where the host keeps them.
    pub(crate) mode: Option<u32>,
    /// The length of the file a stat found, where the host knows it.
    pub(crate) length: Option<u64>,
    /// The modification time a stat found, where the host keeps one.
    pub(crate) mtime: Option<i64>,
    /// That time as the session's wall clock reads it, counted in seconds
    /// as an epoch is: what a DOS stamp records.
    pub(crate) wall: Option<i64>,
    /// What a walls request read each time as, in its order.
    pub(crate) walls: Vec<i64>,
    /// What a link a readlink found holds; none for a name that is no
    /// link.
    pub(crate) target: Option<String>,
    /// A failed call's message, in the service's words where it gave any.
    #[cfg(feature = "gh")]
    pub(crate) message: Option<String>,
    /// A call's response headers, their names lowercased.
    #[cfg(feature = "gh")]
    pub(crate) headers: BTreeMap<String, String>,
    /// The URL a failed call reached.
    #[cfg(feature = "gh")]
    pub(crate) url: Option<String>,
    /// The time, in seconds.
    #[cfg(feature = "gh")]
    pub(crate) now: Option<f64>,
    /// Whether what stopped a jq run was a string.
    #[cfg(feature = "gh")]
    pub(crate) string: bool,
    /// Whether the program raised that stop with `error` itself.
    #[cfg(feature = "gh")]
    pub(crate) own: bool,
}

impl Reply {
    pub(crate) fn decode(reply: &[u8]) -> Result<Reply, String> {
        if reply == b"{}" {
            return Ok(Self::default());
        }
        serde_json::from_slice(reply).map_err(|err| format!("bad stream reply: {err}"))
    }

    /// Whether the failure names a condition: `ENOENT` and the like.
    pub(crate) fn names(&self, conditions: &[&str]) -> bool {
        self.errno
            .as_deref()
            .is_some_and(|errno| conditions.contains(&errno))
    }

    /// Whether the input opened and only its read failed: a directory,
    /// or a standard input no read can use (`<&-`, `0<&1`).
    pub(crate) fn read_after_open(&self) -> bool {
        self.names(&["EISDIR", "EBADF"])
    }
}

/// The requests a run waits on, in the order it asks.
#[derive(Default)]
pub(crate) struct Io {
    pub(crate) requests: VecDeque<Request>,
    pub(crate) in_flight: Option<Request>,
    next_fd: u32,
}

impl Io {
    pub(crate) fn idle(&self) -> bool {
        self.requests.is_empty() && self.in_flight.is_none()
    }

    pub(crate) fn fd(&mut self) -> u32 {
        self.next_fd += 1;
        self.next_fd
    }

    pub(crate) fn push(&mut self, request: Request) {
        self.requests.push_back(request);
    }

    pub(crate) fn take(&mut self, data: &mut Vec<u8>) -> Option<Vec<u8>> {
        let mut request = self.requests.pop_front()?;
        let header = request.encode(data);
        self.in_flight = Some(request);
        Some(header)
    }

    /// The host's reply, decoded, and the request in flight it answers.
    pub(crate) fn answer(&mut self, reply: &[u8]) -> Result<(Request, Reply), String> {
        let reply = Reply::decode(reply)?;
        let request = self.in_flight.take().ok_or("no request is waiting")?;
        Ok((request, reply))
    }
}

/// What a stream asks of a host holding nothing but a standard input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StandardInput {
    /// Open `-` as input `fd` and read its first chunk.
    Open(u64),
    /// Read on from input `fd`.
    Read(u64),
    /// Let go of an input.
    Close,
    /// Give back what it read and left, which a pipe drops.
    Unread,
}

/// What a request, its JSON `header`, asks of a host holding nothing but
/// a standard input; None for any other request, which only a host
/// reaching files and commands serves.
pub(crate) fn standard_input(header: &[u8]) -> Option<StandardInput> {
    let request: Map<String, Json> = serde_json::from_slice(header).ok()?;
    let fd = request.get("fd").and_then(Json::as_u64);
    match request.get("op")?.as_str()? {
        "close" => Some(StandardInput::Close),
        "unread" => Some(StandardInput::Unread),
        "read" if request.get("path").is_none() => {
            let plain = request
                .keys()
                .all(|key| matches!(key.as_str(), "op" | "fd" | "least"));
            plain.then_some(StandardInput::Read(fd?))
        }
        "read" => {
            let plain = request
                .keys()
                .all(|key| matches!(key.as_str(), "op" | "fd" | "path" | "least"));
            (plain && request.get("path")?.as_str()? == "-").then_some(StandardInput::Open(fd?))
        }
        _ => None,
    }
}

/// A reply's text as the bytes it stands for.
pub(crate) fn bytes(text: &str) -> Vec<u8> {
    text.chars().map(|c| c as u8).collect()
}

/// Whether the host failed the request.
pub(crate) fn failed(reply: &Reply) -> bool {
    reply.error.is_some() || reply.fatal.is_some()
}

/// Whether a stat's answer finds a file a run may leave unread past where
/// it stops: a file not of length zero, as a named pipe on a disk stats,
/// whose writer would meet a closed reader where awk or sed reads it to
/// its end; one whose length the host does not know is no such pipe.
pub(crate) fn leaves_unread(reply: &Reply) -> bool {
    !failed(reply) && reply.kind.as_deref() == Some("file") && reply.length != Some(0)
}

/// What the host said at a stop of whether a run may leave the rest of an
/// input unread (`leaves_unread`), asked once an input: the input `K`
/// asked about, and its answer, None while it is out.
pub(crate) struct Unread<K>(Option<(K, Option<bool>)>);

impl<K> Default for Unread<K> {
    fn default() -> Self {
        Unread(None)
    }
}

impl<K: PartialEq + Clone> Unread<K> {
    /// Whether the host is still to be asked about `key`: true the first
    /// time, which counts it as asked.
    pub(crate) fn asks(&mut self, key: &K) -> bool {
        if matches!(&self.0, Some((asked, _)) if asked == key) {
            return false;
        }
        self.0 = Some((key.clone(), None));
        true
    }

    /// The answer about the input last asked of; None while it is out.
    pub(crate) fn answer(&self) -> Option<bool> {
        self.0.as_ref().and_then(|(_, answer)| *answer)
    }

    /// Take the host's reply to the stat that asked.
    pub(crate) fn take(&mut self, reply: &Reply) {
        if let Some((_, answer)) = self.0.as_mut() {
            *answer = Some(leaves_unread(reply));
        }
    }
}

/// A host reply's failure text as bytes.
pub(crate) fn failure_text(reply: &Reply) -> Vec<u8> {
    bytes(
        reply
            .error
            .as_deref()
            .or(reply.fatal.as_deref())
            .unwrap_or_default(),
    )
}

/// A failed read as the run reports it: the host's own line for an
/// operand, else `NAME: TEXT`.
pub(crate) fn read_failure(command: &[u8], name: &[u8], reply: &Reply) -> Vec<u8> {
    if let Some(line) = &reply.line {
        return bytes(line);
    }
    let text = bytes(reply.error.as_deref().unwrap_or_default());
    [command, b": ", name, b": ", &text, b"\n"].concat()
}

/// A run its options or operands refused before it read anything, which
/// a host reads as it reads any run: its stderr and its status.
pub(crate) struct Refused {
    stderr: Vec<u8>,
    status: i32,
}

impl Refused {
    pub(crate) fn new(refusal: StreamError) -> Refused {
        let mut stderr = refusal.stderr();
        stderr.push(b'\n');
        Refused {
            stderr,
            status: refusal.status,
        }
    }
}

impl Stream for Refused {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("the run was refused"))
    }

    fn finish(&mut self, _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Ok(())
    }

    fn status(&self) -> i32 {
        self.status
    }

    fn take_stderr(&mut self, err: &mut Vec<u8>) {
        err.append(&mut self.stderr);
    }
}
