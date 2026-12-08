use crate::proto::Frame;
use crate::upper::{Upper, View, relative};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::fs::{File, Metadata};
use std::io;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

/// The most names a page of a folder carries.
pub const PAGE: usize = 4096;

/// The most bytes a chunk of a file carries.
pub const CHUNK: u64 = 1 << 20;

/// How long a pinned file stays open with no chunk read from it.
pub const IDLE: Duration = Duration::from_secs(30);

type Head = Map<String, Value>;

/// The host's `read_upper` requests, answered from the upper layer alone on
/// a thread of their own: what it holds at a path, a page of a folder's
/// upper side, or a chunk of an upper file. No answer asks the host for
/// anything, so none can wait on a request the host makes meanwhile. Holds
/// the upper layer the answers come from, if one is bound, and the files
/// the host is reading in chunks.
pub struct Answers {
    root: String,
    upper: Option<Arc<Upper>>,
    pins: HashMap<u64, (File, Instant)>,
    next_pin: u64,
}

impl Answers {
    pub fn new(root: String, upper: Option<Arc<Upper>>) -> Answers {
        Answers {
            root,
            upper,
            pins: HashMap::new(),
            next_pin: 1,
        }
    }

    /// Answer each request on `asks` through `send` until no one can send
    /// another, closing pinned files left idle past IDLE on the way.
    pub fn serve(mut self, asks: Receiver<Frame>, send: impl Fn(&Head, &[u8])) {
        loop {
            match asks.recv_timeout(IDLE) {
                Ok(frame) => {
                    let (head, body) = self.answer(&frame);
                    send(&head, &body);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            self.reap(Instant::now());
        }
    }

    /// The reply to one request of the host's: its answer, or the errno it
    /// failed with, under the request's `hid`.
    pub fn answer(&mut self, frame: &Frame) -> (Head, Vec<u8>) {
        let (mut head, body) = match self.reply(frame) {
            Ok(reply) => reply,
            Err(err) => (errno(&err), Vec::new()),
        };
        head.insert(
            "hid".into(),
            frame.head.get("hid").cloned().unwrap_or(Value::Null),
        );
        (head, body)
    }

    fn reply(&mut self, frame: &Frame) -> io::Result<(Head, Vec<u8>)> {
        if frame.str("op") != Some("read_upper") {
            return Err(code(libc::ENOSYS));
        }
        let upper = self.upper.clone().ok_or(code(libc::ENOSYS))?;
        if let Some(pin) = frame.u64("pin") {
            return self.chunk(pin, frame);
        }
        let path = frame.str("path").ok_or(code(libc::EINVAL))?;
        let rel = relative(&self.root, path).ok_or(code(libc::ENOENT))?;
        let view = upper.view(&rel)?;
        match frame.str("what") {
            Some("stat") => Ok((self.state(&upper, &rel, &view)?, Vec::new())),
            Some("list") => Ok((
                self.page(&upper, &rel, &view, frame.str("cursor"))?,
                Vec::new(),
            )),
            Some("read") => self.first_chunk(&upper, &rel, &view, frame),
            _ => Err(code(libc::EINVAL)),
        }
    }

    /// What the merged view holds at a path, as the upper layer says: the
    /// store's entry (`lower`), nothing (`gone`), a non-folder on the way
    /// (`notdir`), an upper symlink on the way (`symlink`, where and to
    /// what), or an upper entry with its attributes, its target when it is
    /// a symlink, and for a folder whether the store's entries under it are
    /// hidden (`opaque`).
    fn state(&self, upper: &Upper, rel: &str, view: &View) -> io::Result<Head> {
        let mut head = Head::new();
        let state = match view {
            View::Lower => "lower",
            View::Gone => "gone",
            View::NotDir => "notdir",
            View::Symlink { at } => {
                head.insert("at".into(), self.absolute(at).into());
                head.insert("target".into(), target(upper, at)?.into());
                "symlink"
            }
            View::Upper {
                meta,
                lower,
                opaque,
            } => {
                head.insert("a".into(), attrs(meta));
                if meta.file_type().is_symlink() {
                    head.insert("target".into(), target(upper, rel)?.into());
                }
                if meta.is_dir() {
                    head.insert("opaque".into(), (*opaque || !lower).into());
                }
                "upper"
            }
        };
        head.insert("state".into(), state.into());
        Ok(head)
    }

    /// One page of folder `rel`'s upper side after `cursor`: the upper
    /// entries it adds and the store's names it hides, by name, with the
    /// name to ask after next while more remain.
    fn page(
        &self,
        upper: &Upper,
        rel: &str,
        view: &View,
        cursor: Option<&str>,
    ) -> io::Result<Head> {
        let mut head = self.state(upper, rel, view)?;
        match view {
            View::Upper { meta, .. } if !meta.is_dir() => return Err(code(libc::ENOTDIR)),
            View::Upper { .. } | View::Lower => {}
            _ => return Ok(head),
        }
        let listing = upper.list(rel)?;
        head.insert("opaque".into(), (!listing.lower).into());
        let mut names: Vec<(&str, Option<&Metadata>)> = listing
            .rows
            .iter()
            .map(|(name, meta)| (name.as_str(), Some(meta)))
            .chain(listing.hide.iter().map(|name| (name.as_str(), None)))
            .filter(|(name, _)| cursor.is_none_or(|after| *name > after))
            .collect();
        names.sort_by(|a, b| a.0.cmp(b.0));
        if names.len() > PAGE {
            names.truncate(PAGE);
            head.insert("cursor".into(), names[PAGE - 1].0.into());
        }
        let (mut add, mut hide) = (Vec::new(), Vec::new());
        for (name, meta) in names {
            match meta {
                Some(meta) => add.push(json!([name, attrs(meta)])),
                None => hide.push(json!(name)),
            }
        }
        head.insert("add".into(), add.into());
        head.insert("hide".into(), hide.into());
        Ok(head)
    }

    /// The first chunk of upper file `rel`, opened without following a
    /// symlink; any other state is answered as `stat` answers it, with no
    /// bytes.
    fn first_chunk(
        &mut self,
        upper: &Upper,
        rel: &str,
        view: &View,
        frame: &Frame,
    ) -> io::Result<(Head, Vec<u8>)> {
        let mut head = self.state(upper, rel, view)?;
        let View::Upper { meta, .. } = view else {
            return Ok((head, Vec::new()));
        };
        if meta.file_type().is_symlink() {
            return Ok((head, Vec::new()));
        }
        let file = upper.open_file(rel)?;
        let pin = self.next_pin;
        self.next_pin += 1;
        self.pins.insert(pin, (file, Instant::now()));
        let (more, body) = self.chunk(pin, frame)?;
        head.extend(more);
        Ok((head, body))
    }

    /// Up to `size` bytes (CHUNK at most) of the file pinned as `pin`
    /// from `offset`, and whether they reach its end, which unpins it.
    fn chunk(&mut self, pin: u64, frame: &Frame) -> io::Result<(Head, Vec<u8>)> {
        let offset = frame.u64("offset").unwrap_or(0);
        let want = frame.u64("size").unwrap_or(CHUNK).min(CHUNK) as usize;
        let (file, used) = self.pins.get_mut(&pin).ok_or(code(libc::EBADF))?;
        *used = Instant::now();
        let mut body = vec![0; want];
        let mut got = 0;
        while got < want {
            match file.read_at(&mut body[got..], offset + got as u64) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => {}
                Err(err) => {
                    self.pins.remove(&pin);
                    return Err(err);
                }
            }
        }
        body.truncate(got);
        let eof = got < want || offset + got as u64 >= file.metadata()?.len();
        let mut head = Head::new();
        head.insert("state".into(), "upper".into());
        head.insert("eof".into(), eof.into());
        if eof {
            self.pins.remove(&pin);
        } else {
            head.insert("pin".into(), pin.into());
        }
        Ok((head, body))
    }

    /// Close every pinned file no chunk was read from since IDLE before
    /// `now`.
    fn reap(&mut self, now: Instant) {
        self.pins
            .retain(|_, (_, used)| now.duration_since(*used) < IDLE);
    }

    fn absolute(&self, rel: &str) -> String {
        let root = self.root.trim_end_matches('/');
        if rel.is_empty() {
            self.root.clone()
        } else {
            format!("{root}/{rel}")
        }
    }
}

/// An upper entry's attributes as the host writes its own.
fn attrs(meta: &Metadata) -> Value {
    let ms = |s: i64, ns: i64| s as f64 * 1000.0 + ns as f64 / 1e6;
    json!({
        "m": meta.mode(),
        "s": meta.size(),
        "a": ms(meta.atime(), meta.atime_nsec()),
        "t": ms(meta.mtime(), meta.mtime_nsec()),
        "c": ms(meta.ctime(), meta.ctime_nsec()),
        "n": meta.nlink(),
    })
}

/// What the upper symlink at `rel` points to.
fn target(upper: &Upper, rel: &str) -> io::Result<String> {
    let to = std::fs::read_link(upper.tree(rel))?;
    to.into_os_string()
        .into_string()
        .map_err(|_| code(libc::EINVAL))
}

fn code(errno: i32) -> io::Error {
    io::Error::from_raw_os_error(errno)
}

/// `{errno}` naming `err` as the host names errors.
fn errno(err: &io::Error) -> Head {
    let name = match err.raw_os_error() {
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::ENOTDIR) => "ENOTDIR",
        Some(libc::EISDIR) => "EISDIR",
        Some(libc::EINVAL) => "EINVAL",
        Some(libc::EBADF) => "EBADF",
        Some(libc::ELOOP) => "ELOOP",
        Some(libc::EACCES) => "EACCES",
        Some(libc::ENOSYS) => "ENOSYS",
        _ => "EIO",
    };
    let mut head = Head::new();
    head.insert("errno".into(), name.into());
    head
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::upper::Step;
    use crate::upper::tests::{Scratch, create, mkdir};
    use std::os::unix::fs::symlink;

    fn layer(scratch: &Scratch) -> (Arc<Upper>, Answers) {
        let upper = Arc::new(Upper::open(&scratch.0, 1 << 30, 10_000).unwrap());
        let answers = Answers::new("/w".into(), Some(upper.clone()));
        (upper, answers)
    }

    fn ask(answers: &mut Answers, head: Value) -> (Head, Vec<u8>) {
        let mut head = head.as_object().unwrap().clone();
        head.insert("hid".into(), 9.into());
        head.insert("op".into(), "read_upper".into());
        let (reply, body) = answers.answer(&Frame::new(Value::Object(head), vec![]));
        assert_eq!(reply["hid"], 9);
        (reply, body)
    }

    fn link(upper: &Upper, path: &str, to: &str) {
        let (staged, ()) = upper.staged(0, None, |at| symlink(to, at)).unwrap();
        upper
            .commit(vec![Step::Place {
                staged,
                path: path.into(),
            }])
            .unwrap();
    }

    #[test]
    fn stat_says_where_the_merged_view_finds_a_path() {
        let scratch = Scratch::new();
        let (upper, mut answers) = layer(&scratch);
        create(&upper, "f", b"abc");
        mkdir(&upper, "d", true);
        link(&upper, "l", "/elsewhere");
        upper
            .commit(vec![Step::Hide {
                path: "gone".into(),
            }])
            .unwrap();
        let state = |answers: &mut Answers, path: &str| {
            ask(answers, json!({"what": "stat", "path": path})).0
        };
        assert_eq!(state(&mut answers, "/w/other")["state"], "lower");
        assert_eq!(state(&mut answers, "/w/gone")["state"], "gone");
        assert_eq!(state(&mut answers, "/w/f/x")["state"], "notdir");
        let file = state(&mut answers, "/w/f");
        assert_eq!(
            (file["state"].as_str(), file["a"]["s"].as_u64()),
            (Some("upper"), Some(3))
        );
        assert!(file.get("opaque").is_none());
        assert_eq!(state(&mut answers, "/w/d")["opaque"], true);
        let through = state(&mut answers, "/w/l/x");
        assert_eq!(
            (
                through["state"].as_str(),
                through["at"].as_str(),
                through["target"].as_str()
            ),
            (Some("symlink"), Some("/w/l"), Some("/elsewhere"))
        );
        assert_eq!(state(&mut answers, "/elsewhere")["errno"], "ENOENT");
    }

    #[test]
    fn a_listing_pages_the_names_a_folder_adds_and_hides() {
        let scratch = Scratch::new();
        let (upper, mut answers) = layer(&scratch);
        mkdir(&upper, "d", false);
        for i in 0..PAGE + 1 {
            create(&upper, &format!("d/f{i:05}"), b"");
        }
        upper
            .commit(vec![Step::Hide {
                path: "d/zz".into(),
            }])
            .unwrap();
        let (first, _) = ask(&mut answers, json!({"what": "list", "path": "/w/d"}));
        assert_eq!(
            (first["state"].as_str(), &first["opaque"]),
            (Some("upper"), &json!(false))
        );
        let cursor = first["cursor"].as_str().unwrap().to_string();
        let (next, _) = ask(
            &mut answers,
            json!({"what": "list", "path": "/w/d", "cursor": cursor}),
        );
        assert!(next.get("cursor").is_none());
        let names = |page: &Head| -> Vec<String> {
            page["add"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row[0].as_str().unwrap().to_string())
                .collect()
        };
        let mut added = names(&first);
        added.extend(names(&next));
        assert_eq!(added.len(), PAGE + 1);
        assert_eq!(
            first["add"].as_array().unwrap().len() + first["hide"].as_array().unwrap().len(),
            PAGE
        );
        assert_eq!(next["hide"], json!(["zz"]));
    }

    #[test]
    fn a_folder_only_the_store_holds_still_lists_what_the_machine_removed() {
        let scratch = Scratch::new();
        let (upper, mut answers) = layer(&scratch);
        upper
            .commit(vec![Step::Hide { path: "d/x".into() }])
            .unwrap();
        let (page, _) = ask(&mut answers, json!({"what": "list", "path": "/w/d"}));
        assert_eq!(
            (
                page["state"].as_str(),
                &page["opaque"],
                &page["add"],
                &page["hide"]
            ),
            (Some("lower"), &json!(false), &json!([]), &json!(["x"]))
        );
    }

    #[test]
    fn a_file_is_read_in_chunks_from_one_pinned_open() {
        let scratch = Scratch::new();
        let (upper, mut answers) = layer(&scratch);
        let data: Vec<u8> = (0..CHUNK + 10).map(|i| i as u8).collect();
        create(&upper, "big", &data);
        let (first, head) = ask(&mut answers, json!({"what": "read", "path": "/w/big"}));
        assert_eq!(
            (first["eof"].as_bool(), head.len() as u64),
            (Some(false), CHUNK)
        );
        let pin = first["pin"].as_u64().unwrap();
        upper
            .commit(vec![Step::Remove { path: "big".into() }])
            .unwrap();
        let (last, tail) = ask(
            &mut answers,
            json!({"what": "read", "pin": pin, "offset": CHUNK}),
        );
        assert_eq!(last["eof"], true);
        assert!(last.get("pin").is_none());
        assert_eq!([head, tail].concat(), data);
        let (gone, _) = ask(
            &mut answers,
            json!({"what": "read", "pin": pin, "offset": 0}),
        );
        assert_eq!(gone["errno"], "EBADF");
    }

    #[test]
    fn a_read_follows_no_upper_symlink() {
        let scratch = Scratch::new();
        let (upper, mut answers) = layer(&scratch);
        link(&upper, "l", "/etc/passwd");
        let (at, body) = ask(&mut answers, json!({"what": "read", "path": "/w/l"}));
        assert_eq!(
            (at["state"].as_str(), at["target"].as_str()),
            (Some("upper"), Some("/etc/passwd"))
        );
        assert!(at.get("eof").is_none() && body.is_empty());
        let (under, _) = ask(&mut answers, json!({"what": "read", "path": "/w/l/x"}));
        assert_eq!(under["state"], "symlink");
        let (stat, _) = ask(&mut answers, json!({"what": "stat", "path": "/w/l"}));
        assert_eq!(stat["target"], "/etc/passwd");
    }

    #[test]
    fn a_pin_left_idle_is_closed() {
        let scratch = Scratch::new();
        let (upper, mut answers) = layer(&scratch);
        create(&upper, "f", b"abcdef");
        let (first, _) = ask(
            &mut answers,
            json!({"what": "read", "path": "/w/f", "size": 2}),
        );
        let pin = first["pin"].as_u64().unwrap();
        answers.reap(Instant::now() + IDLE);
        let (later, _) = ask(
            &mut answers,
            json!({"what": "read", "pin": pin, "offset": 2}),
        );
        assert_eq!(later["errno"], "EBADF");
    }

    #[test]
    fn a_request_this_client_does_not_serve_fails_under_its_hid() {
        let mut answers = Answers::new("/w".into(), None);
        let (reply, _) = ask(&mut answers, json!({"what": "stat", "path": "/w"}));
        assert_eq!(reply["errno"], "ENOSYS");
        let (other, _) = answers.answer(&Frame::new(json!({"hid": 3, "op": "later"}), vec![]));
        assert_eq!(
            (other["hid"].as_u64(), other["errno"].as_str()),
            (Some(3), Some("ENOSYS"))
        );
    }
}
