//! A host serving a stream's requests from memory, as the Python and
//! TypeScript hosts serve them: reads three bytes at a time so records
//! cross chunks, writes held until a flush commits them.

use std::collections::HashMap;

use serde_json::{Value as Json, json};

use crate::Stream;

/// A read that fails: after `after` bytes, with `errno` and its words. One
/// with no `errno` is the store's own.
#[derive(Clone)]
pub(crate) struct Fault {
    pub(crate) after: usize,
    pub(crate) errno: &'static str,
    pub(crate) text: &'static str,
}

enum Writer {
    Append(Vec<u8>),
    Replace(Vec<u8>),
}

/// The time a directory takes when a name in it changes: well past every
/// time a test sets.
const NOW: i64 = 4_102_444_800;

#[derive(Default)]
pub(crate) struct Host {
    pub(crate) files: HashMap<String, Vec<u8>>,
    pub(crate) faults: HashMap<String, Fault>,
    pub(crate) directories: Vec<String>,
    /// The permission bits a `chmod` request set.
    pub(crate) modes: HashMap<String, u32>,
    /// Whether a `stat` reports a file's length, as a host that knows it
    /// does.
    pub(crate) sized: bool,
    /// The files a `stat` reports as a disk's named pipe stats, a file of
    /// length zero, whatever their reads serve.
    pub(crate) pipes: Vec<String>,
    /// The modification times a `stat` request reports and a `utime`
    /// request sets, in seconds.
    pub(crate) mtimes: HashMap<String, i64>,
    /// Links by name and what each holds, which reads and writes follow.
    pub(crate) links: HashMap<String, String>,
    /// How far the session's wall clock runs ahead of UTC, in seconds.
    pub(crate) offset: i64,
    /// Standard input, and once a run ends what it left unread.
    pub(crate) stdin: Vec<u8>,
    stdin_fd: Option<u64>,
    inputs: HashMap<u64, (Vec<u8>, Option<Fault>)>,
    /// What a range opened past and the file's length, for its first reply.
    ranges: HashMap<u64, (usize, usize)>,
    /// The bytes every read sent.
    pub(crate) sent: usize,
    /// The most one read sends; none sends three.
    pub(crate) chunk: Option<usize>,
    spools: HashMap<u64, Vec<u8>>,
    writers: HashMap<String, Writer>,
    pub(crate) out: Vec<u8>,
    pub(crate) err: Vec<u8>,
    /// `out` and `err` as one place shows them written: what a step says on
    /// stderr after the output it wrote, as a host hands both on.
    pub(crate) merged: Vec<u8>,
    /// How many `drain` calls the stream took.
    pub(crate) drains: usize,
    /// What the host planned for the run, handed over two at a time so a
    /// run asks more than once, and how far the pass has taken it.
    pub(crate) members: Vec<Json>,
    planned: usize,
}

fn text(value: &Json) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn failure(errno: &str, text: &str) -> Json {
    if errno.is_empty() {
        return json!({"error": text, "store": true});
    }
    json!({"error": text, "errno": errno})
}

/// A name with `.` and `..` walked, as a namespace walks one.
fn normal(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    let joined = parts.join("/");
    if path.starts_with('/') {
        format!("/{joined}")
    } else {
        joined
    }
}

impl Host {
    /// The list a test config holds under `key`, taken out of it to be
    /// handed over as the run's planned members; none when it holds none.
    pub(crate) fn plan(&mut self, config: &mut Json, key: &str) {
        let taken = config.as_object_mut().and_then(|c| c.remove(key));
        self.members = match taken {
            Some(Json::Array(members)) => members,
            _ => Vec::new(),
        };
    }

    pub(crate) fn with(files: &[(&str, &str)], stdin: &str) -> Host {
        Host {
            stdin: stdin.as_bytes().to_vec(),
            files: files
                .iter()
                .map(|(name, body)| (name.to_string(), body.as_bytes().to_vec()))
                .collect(),
            ..Host::default()
        }
    }

    /// A name was added to or taken from `path`'s directory: its time
    /// becomes now, as a disk's does. A directory whose time nothing set
    /// keeps having none.
    fn touched(&mut self, path: &str) {
        let parent = path.rsplit_once('/').map_or("", |(dir, _)| dir);
        if let Some(mtime) = self.mtimes.get_mut(parent) {
            *mtime = NOW;
        }
    }

    /// What a name leads to through its links.
    fn follow(&self, path: &str) -> String {
        let mut name = normal(path);
        for _ in 0..40 {
            let Some(target) = self.links.get(&name) else {
                break;
            };
            name = match (target.starts_with('/'), name.rfind('/')) {
                (false, Some(slash)) => normal(&format!("{}{target}", &name[..=slash])),
                _ => normal(target),
            };
        }
        name
    }

    pub(crate) fn commit(&mut self, path: Option<&str>) {
        let names: Vec<String> = match path {
            Some(path) => vec![path.to_owned()],
            None => self.writers.keys().cloned().collect(),
        };
        for name in names {
            match self.writers.remove(&name) {
                Some(Writer::Append(data)) => self.files.entry(name).or_default().extend(data),
                Some(Writer::Replace(data)) => {
                    self.files.insert(name, data);
                }
                None => {}
            }
        }
    }

    /// A command line of the few forms the tests run.
    fn shell(&mut self, command: &str, stdin: Option<Vec<u8>>) -> (Vec<u8>, i64) {
        let input = stdin.unwrap_or_else(|| std::mem::take(&mut self.stdin));
        match command {
            "cat" => (input, 0),
            "sort" => {
                let mut lines: Vec<&[u8]> = input.split_inclusive(|&c| c == b'\n').collect();
                lines.sort();
                (lines.concat(), 0)
            }
            _ if command.starts_with("echo ") => (format!("{}\n", &command[5..]).into_bytes(), 0),
            _ if command.starts_with("exit ") => (Vec::new(), command[5..].parse().unwrap_or(0)),
            _ => (Vec::new(), 127),
        }
    }

    fn read(&mut self, fd: u64, request: &Json) -> (Json, Vec<u8>) {
        let (mut reply, data) = self.read_input(fd, request);
        if let Some(opened) = self.ranges.remove(&fd) {
            reply["skipped"] = json!(opened.0);
            reply["size"] = json!(opened.1);
        }
        (reply, data)
    }

    fn read_input(&mut self, fd: u64, request: &Json) -> (Json, Vec<u8>) {
        let path = request["path"].as_str();
        if let Some(spool) = request["spool"].as_u64() {
            let skip = request["skip"].as_u64().unwrap_or(0) as usize;
            let held = self.spools.get(&spool).cloned().unwrap_or_default();
            let mut held = held.get(skip..).unwrap_or_default().to_vec();
            if let Some(size) = request["size"].as_u64() {
                held.truncate(size as usize);
                return (json!({}), held);
            }
            self.inputs.insert(fd, (held, None));
        }
        if let Some(path) = path {
            let file = request["file"] == json!(true);
            if self.directories.iter().any(|dir| dir == path) {
                return (failure("EISDIR", "Is a directory"), Vec::new());
            }
            let source = match path {
                "-" | "/dev/stdin" | "/dev/fd/0" if !file => {
                    self.stdin_fd = Some(fd);
                    Some(std::mem::take(&mut self.stdin))
                }
                _ => self.files.get(&self.follow(path)).cloned(),
            };
            let fault = self.faults.get(path).cloned();
            match (source, &fault) {
                // A range opens past `skip`, at most `size` bytes, saying
                // how far it skipped and the file's length.
                (Some(source), _)
                    if request["skip"].is_u64()
                        && !matches!(path, "-" | "/dev/stdin" | "/dev/fd/0") =>
                {
                    let length = source.len();
                    let start = (request["skip"].as_u64().unwrap_or(0) as usize).min(length);
                    let end = request["size"]
                        .as_u64()
                        .map_or(length, |size| (start + size as usize).min(length));
                    self.ranges.insert(fd, (start, length));
                    self.inputs.insert(fd, (source[start..end].to_vec(), fault));
                }
                (Some(source), _) => {
                    self.inputs.insert(fd, (source, fault));
                }
                (None, Some(fault)) => {
                    self.inputs.insert(fd, (Vec::new(), Some(fault.clone())));
                }
                (None, None) => {
                    return (failure("ENOENT", "No such file or directory"), Vec::new());
                }
            }
        }
        let Some((input, fault)) = self.inputs.get_mut(&fd) else {
            return (json!({"end": true}), Vec::new());
        };
        if let Some(fault) = fault.as_mut() {
            if fault.after == 0 {
                let reply = failure(fault.errno, fault.text);
                self.inputs.remove(&fd);
                return (reply, Vec::new());
            }
        }
        if input.is_empty() {
            self.inputs.remove(&fd);
            return (json!({"end": true}), Vec::new());
        }
        let mut take = input.len().min(self.chunk.unwrap_or(3));
        if let Some(fault) = fault.as_mut() {
            take = take.min(fault.after);
            fault.after -= take;
        }
        let chunk: Vec<u8> = input.drain(..take).collect();
        self.sent += chunk.len();
        // A gathered read's last bytes come with the end, as hosts send them.
        if input.is_empty() && fault.is_none() && request["least"].is_u64() {
            self.inputs.remove(&fd);
            return (json!({"end": true}), chunk);
        }
        (json!({}), chunk)
    }

    fn write(&mut self, request: &Json, data: Vec<u8>) -> Json {
        let path = self.follow(&text(&request["path"]));
        if path.starts_with("/missing/") {
            return failure("ENOENT", "No such file or directory");
        }
        if path.starts_with("/denied/") {
            return failure("EACCES", "Permission denied");
        }
        if path.starts_with("/full/") {
            return failure("EDQUOT", "Disk quota exceeded");
        }
        let parent = path.rsplit_once('/').map_or("", |(dir, _)| dir);
        if self.modes.get(parent).is_some_and(|mode| mode & 0o200 == 0) {
            return failure("EACCES", "Permission denied");
        }
        let window = match (request["spool"].as_u64(), request["size"].as_u64()) {
            (Some(fd), Some(size)) => {
                let skip = request["skip"].as_u64().unwrap_or(0) as usize;
                Some(self.spools[&fd][skip..skip + size as usize].to_vec())
            }
            _ => None,
        };
        if let (Some(window), true) = (&window, request["create"] == json!(true)) {
            self.files.insert(path, window.clone());
            return json!({});
        }
        if request["whole"] == json!(true) {
            self.files.insert(path, data);
            return json!({});
        }
        if request["atomic"] == json!(true) || request["create"] == json!(true) {
            self.writers.insert(path, Writer::Replace(data));
            return json!({});
        }
        if request["append"] == json!(false) {
            self.commit(None);
            self.files.insert(path.clone(), Vec::new());
        }
        let data = match request["spool"].as_u64() {
            Some(_) if window.is_some() => window.unwrap_or_default(),
            Some(fd) => {
                let skip = request["skip"].as_u64().unwrap_or(0) as usize;
                let spool = self.spools.remove(&fd).unwrap_or_default();
                spool.get(skip..).unwrap_or_default().to_vec()
            }
            None => data,
        };
        if !data.is_empty() {
            match self
                .writers
                .entry(path)
                .or_insert(Writer::Append(Vec::new()))
            {
                Writer::Append(held) | Writer::Replace(held) => held.extend(data),
            }
        }
        json!({})
    }

    pub(crate) fn serve(&mut self, header: &[u8], data: Vec<u8>) -> (Json, Vec<u8>) {
        let request: Json = serde_json::from_slice(header).expect("a JSON request");
        let fd = request["fd"].as_u64().unwrap_or(0);
        match request["op"].as_str().unwrap_or_default() {
            "read" => self.read(fd, &request),
            "close" => {
                self.inputs.remove(&fd);
                self.spools.remove(&fd);
                (json!({}), Vec::new())
            }
            "write" => (self.write(&request, data), Vec::new()),
            "stat" => {
                let path = self.follow(&text(&request["path"]));
                if path.contains("denied/") {
                    return (failure("EACCES", "Permission denied"), Vec::new());
                }
                let mut kind = if self.directories.contains(&path) {
                    json!({"kind": "dir"})
                } else if let Some(file) = self.files.get(&path) {
                    if self.pipes.contains(&path) {
                        json!({"kind": "file", "length": 0})
                    } else if self.sized {
                        json!({"kind": "file", "length": file.len()})
                    } else {
                        json!({"kind": "file"})
                    }
                } else {
                    json!({})
                };
                if let (Some(mode), true) = (self.modes.get(&path), kind.get("kind").is_some()) {
                    kind["mode"] = json!(mode);
                }
                if let Some(mtime) = self.mtimes.get(&path) {
                    kind["mtime"] = json!(mtime);
                    kind["wall"] = json!(mtime + self.offset);
                }
                (kind, Vec::new())
            }
            "mkdir" => {
                let path = text(&request["path"]);
                if path.starts_with("/denied") || self.files.contains_key(&path) {
                    return (failure("EACCES", "Permission denied"), Vec::new());
                }
                self.directories.push(path);
                (json!({}), Vec::new())
            }
            "chmod" => {
                let path = text(&request["path"]);
                if !self.files.contains_key(&path) && !self.directories.contains(&path) {
                    return (failure("ENOENT", "No such file or directory"), Vec::new());
                }
                let parent = path.rsplit_once('/').map_or("", |(dir, _)| dir);
                if self.modes.get(parent).is_some_and(|mode| mode & 0o100 == 0) {
                    return (failure("EACCES", "Permission denied"), Vec::new());
                }
                let mode = request["mode"].as_u64().unwrap_or_default() as u32;
                self.modes.insert(path, mode);
                (json!({}), Vec::new())
            }
            "utime" => {
                let path = text(&request["path"]);
                if !self.files.contains_key(&path) && !self.directories.contains(&path) {
                    return (failure("ENOENT", "No such file or directory"), Vec::new());
                }
                let mtime = request["mtime"].as_i64().unwrap_or_default();
                self.mtimes.insert(path, mtime);
                (json!({}), Vec::new())
            }
            "scratch" => (json!({}), Vec::new()),
            "unlink" => {
                let path = text(&request["path"]);
                if self.links.remove(&path).is_some() || self.files.remove(&path).is_some() {
                    return (json!({}), Vec::new());
                }
                (failure("ENOENT", "No such file or directory"), Vec::new())
            }
            "readlink" => {
                let path = normal(&text(&request["path"]));
                if path.contains("denied/") {
                    return (failure("EACCES", "Permission denied"), Vec::new());
                }
                if let Some(target) = self.links.get(&path) {
                    let mtime = self.mtimes.get(&path);
                    let wall = mtime.map(|mtime| mtime + self.offset);
                    return (
                        json!({"target": target, "mtime": mtime, "wall": wall}),
                        Vec::new(),
                    );
                }
                if self.files.contains_key(&path) || self.directories.contains(&path) {
                    return (json!({}), Vec::new());
                }
                (failure("ENOENT", "No such file or directory"), Vec::new())
            }
            "symlink" => {
                let (path, target) = (text(&request["path"]), text(&request["target"]));
                if self.files.contains_key(&path)
                    || self.links.contains_key(&path)
                    || self.directories.contains(&path)
                {
                    return (failure("EEXIST", "File exists"), Vec::new());
                }
                self.touched(&path);
                self.links.insert(path, target);
                (json!({}), Vec::new())
            }
            "copy" | "rename" => {
                let (from, to) = (text(&request["path"]), text(&request["to"]));
                if to.starts_with("/missing/") {
                    return (failure("ENOENT", "No such file or directory"), Vec::new());
                }
                if self.directories.contains(&to) {
                    return (failure("EISDIR", "Is a directory"), Vec::new());
                }
                // A store that moves nothing refuses a rename.
                if request["op"] == json!("rename") && to.starts_with("/fixed/") {
                    return (failure("ENOTSUP", "Operation not supported"), Vec::new());
                }
                if request["op"] == json!("rename") {
                    if let Some(target) = self.links.remove(&from) {
                        self.links.insert(to, target);
                        return (json!({}), Vec::new());
                    }
                }
                let source = self.follow(&from);
                let Some(body) = self.files.get(&source).cloned() else {
                    return (failure("ENOENT", "No such file or directory"), Vec::new());
                };
                if request["op"] == json!("rename") {
                    self.files.remove(&source);
                }
                if let Some(mode) = self.modes.get(&source).copied() {
                    self.modes.insert(to.clone(), mode);
                }
                self.files.insert(to, body);
                (json!({}), Vec::new())
            }
            "unread" => {
                match self.stdin_fd.and_then(|fd| self.inputs.get_mut(&fd)) {
                    Some((held, _)) => held.splice(0..0, data),
                    None => self.stdin.splice(0..0, data),
                };
                (json!({}), Vec::new())
            }
            "rmdir" => {
                let path = text(&request["path"]);
                let inside = format!("{path}/");
                let mut names = self.files.keys().chain(self.directories.iter());
                let busy = names.any(|name| name.starts_with(&inside));
                match self.directories.iter().position(|dir| *dir == path) {
                    Some(at) if !busy => {
                        self.directories.remove(at);
                        self.touched(&path);
                        (json!({}), Vec::new())
                    }
                    Some(_) => (failure("ENOTEMPTY", "Directory not empty"), Vec::new()),
                    None => (failure("ENOENT", "No such file or directory"), Vec::new()),
                }
            }
            "flush" => {
                let path = request["path"].as_str();
                // A full disk refuses the bytes as they land.
                if path.is_some_and(|path| path.starts_with("/brim/")) {
                    self.writers.remove(path.unwrap_or_default());
                    return (failure("ENOSPC", "No space left on device"), Vec::new());
                }
                // A conditional write finds the file changed at its commit.
                if path.is_some_and(|path| path.starts_with("/stale/")) {
                    self.writers.remove(path.unwrap_or_default());
                    let reply = failure(
                        "STALE_WRITE",
                        "changed since it was read; read it again before writing",
                    );
                    return (reply, Vec::new());
                }
                self.commit(path);
                (json!({}), Vec::new())
            }
            "spool" => {
                self.spools.entry(fd).or_default().extend(data);
                (json!({}), Vec::new())
            }
            "emit" => {
                match (request["skip"].as_u64(), request["size"].as_u64()) {
                    (Some(skip), Some(size)) => {
                        let held = &self.spools[&fd];
                        self.out
                            .extend_from_slice(&held[skip as usize..(skip + size) as usize]);
                    }
                    _ => self.out.extend(self.spools.remove(&fd).unwrap_or_default()),
                }
                (json!({}), Vec::new())
            }
            "fill" => {
                let into = request["into"].as_u64().unwrap_or(0);
                let mut held = Vec::new();
                let (mut reply, mut chunk) = self.read(into, &request);
                while reply.get("end").is_none() {
                    if reply.get("error").is_some() {
                        return (reply, Vec::new());
                    }
                    held.append(&mut chunk);
                    (reply, chunk) = self.read(into, &json!({}));
                }
                let size = held.len();
                self.spools.insert(into, held);
                (json!({"size": size}), Vec::new())
            }
            "run" => {
                let stdin = request["stdin"]
                    .as_u64()
                    .map(|fd| self.spools.remove(&fd).unwrap_or_default());
                let (output, status) = self.shell(&text(&request["command"]), stdin);
                match request["stdout"].as_u64() {
                    Some(fd) => {
                        self.inputs.insert(fd, (output, None));
                    }
                    None => self.out.extend(output),
                }
                (json!({"status": status}), Vec::new())
            }
            "clock" => (json!({}), b"[1795147261,0]".to_vec()),
            "memory" => (json!({}), Vec::new()),
            "members" => {
                if request["start"] == json!(true) {
                    self.planned = 0;
                }
                let to = self.members.len().min(self.planned + 2);
                let batch = self.members[self.planned..to].to_vec();
                self.planned = to;
                let end = to == self.members.len();
                (
                    json!({"end": end}),
                    serde_json::to_vec(&batch).expect("JSON"),
                )
            }
            "walls" => {
                let times = request["times"].as_array().cloned().unwrap_or_default();
                let walls: Vec<i64> = times
                    .iter()
                    .map(|at| at.as_i64().unwrap_or_default() + self.offset)
                    .collect();
                (json!({"walls": walls}), Vec::new())
            }
            op => panic!("unknown request {op}"),
        }
    }

    /// What a step wrote past `start`, then what it said on stderr, onto
    /// `merged`.
    fn said(&mut self, stream: &mut dyn Stream, start: usize) {
        self.merged.extend_from_slice(&self.out[start..]);
        let at = self.err.len();
        stream.take_stderr(&mut self.err);
        self.merged.extend_from_slice(&self.err[at..]);
    }

    /// What a stream has written by the time it asks for its second request.
    pub(crate) fn written_by_second(&mut self, stream: &mut dyn Stream) -> String {
        let mut out = Vec::new();
        for second in [false, true] {
            while stream.busy() {
                stream.drain(&mut out).expect("drains");
            }
            if !second {
                let mut data = Vec::new();
                let header = stream.request(&mut data).expect("a request");
                let (reply, data) = self.serve(&header, data);
                stream
                    .respond(reply.to_string().as_bytes(), &data, &mut out)
                    .expect("answers");
            }
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    /// Run a stream to its end, serving every request; its status.
    pub(crate) fn drive(&mut self, stream: &mut dyn Stream) -> i32 {
        loop {
            while stream.busy() {
                let start = self.out.len();
                stream.drain(&mut self.out).expect("drains");
                self.drains += 1;
                self.said(stream, start);
            }
            let mut data = Vec::new();
            let Some(header) = stream.request(&mut data) else {
                break;
            };
            let (reply, data) = self.serve(&header, data);
            let start = self.out.len();
            stream
                .respond(reply.to_string().as_bytes(), &data, &mut self.out)
                .expect("answers");
            self.said(stream, start);
        }
        let start = self.out.len();
        stream.finish(&mut self.out).expect("finishes");
        self.said(stream, start);
        if let Some((held, _)) = self.stdin_fd.take().and_then(|fd| self.inputs.remove(&fd)) {
            self.stdin = held;
        }
        self.spools.clear();
        self.inputs.clear();
        stream.status()
    }
}
