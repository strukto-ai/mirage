//! Black-box tests of `mirage-fuse sync`: each drives the built binary the
//! way a host does, through `once` control requests and `exec` runs, with a
//! cgroup home of plain files that always reads empty.

#![cfg(any(target_os = "linux", target_os = "macos"))]

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

const BIN: &str = env!("CARGO_BIN_EXE_mirage-fuse");
const INCARNATION: &str = "0123456789abcdef0123456789abcdef";
const NONCE: &str = "n0nce";
const PART_BYTES: usize = 4_194_304;

/// The scratch rules a host sends for a config that names no `exclude`:
/// the shared default list.
fn default_scratch() -> Value {
    let table: Value =
        serde_json::from_str(include_str!("../../../integ/config/sync-globs.json")).unwrap();
    json!({"exclude": table["default_exclude"], "include": []})
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// One file the host holds: a directory, file bytes, or a link target.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Node {
    Directory,
    File(Vec<u8>),
    Symlink(String),
}

/// The host's copy of the replica, which captured deltas update.
#[derive(Default, Clone, Debug, PartialEq, Eq)]
struct Model(BTreeMap<String, Node>);

impl Model {
    fn apply(&mut self, entries: &[(msync::Entry, Vec<u8>)]) {
        for (entry, body) in entries {
            match entry {
                msync::Entry::Directory(d) => {
                    self.0.insert(d.path.clone(), Node::Directory);
                }
                msync::Entry::File(f) => {
                    self.0.insert(f.path.clone(), Node::File(body.clone()));
                }
                msync::Entry::Symlink(s) => {
                    self.0
                        .insert(s.path.clone(), Node::Symlink(s.target.clone()));
                }
                msync::Entry::Remove(r) => {
                    let below = format!("{}/", r.path);
                    self.0
                        .retain(|path, _| *path != r.path && !path.starts_with(&below));
                }
            }
        }
    }

    /// Reads the durable files of `root` the model names.
    fn read(root: &Path, paths: impl Iterator<Item = String>) -> Self {
        let mut out = Model::default();
        for path in paths {
            let full = root.join(&path);
            let meta = fs::symlink_metadata(&full).unwrap();
            let node = if meta.is_dir() {
                Node::Directory
            } else if meta.file_type().is_symlink() {
                Node::Symlink(fs::read_link(&full).unwrap().to_string_lossy().into_owned())
            } else {
                Node::File(fs::read(&full).unwrap())
            };
            out.0.insert(path, node);
        }
        out
    }
}

fn archive(control: &msync::Control, model: &[(&str, Node)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = msync::Encoder::new(control, &mut out).unwrap();
    let mut sorted: Vec<&(&str, Node)> = model.iter().collect();
    sorted.sort_by(|a, b| msync::compare_paths(a.0, b.0));
    for (path, node) in sorted {
        let entry = match node {
            Node::Directory => msync::Entry::Directory(msync::Directory {
                path: (*path).to_owned(),
                mode: 0o755,
                mtime_ns: 1_000_000_000,
            }),
            Node::File(bytes) => msync::Entry::File(msync::File {
                path: (*path).to_owned(),
                mode: 0o644,
                mtime_ns: 1_000_000_000,
                size: bytes.len() as u64,
                sha256: msync::Digest::of(bytes),
            }),
            Node::Symlink(target) => msync::Entry::Symlink(msync::Symlink {
                path: (*path).to_owned(),
                target: target.clone(),
            }),
        };
        encoder.entry(&entry, &mut out).unwrap();
        if let Node::File(bytes) = node {
            encoder.body(bytes).unwrap();
            out.extend_from_slice(bytes);
        }
    }
    encoder.finish(&mut out).unwrap();
    out
}

fn decode(bytes: &[u8]) -> (msync::Control, Vec<(msync::Entry, Vec<u8>)>) {
    let mut decoder = msync::Decoder::new();
    let mut input = bytes;
    let mut control = None;
    let mut entries: Vec<(msync::Entry, Vec<u8>)> = Vec::new();
    while let Some(event) = decoder.next(&mut input).unwrap() {
        match event {
            msync::Event::Control(c) => control = Some(c),
            msync::Event::Entry(e) => entries.push((e, Vec::new())),
            msync::Event::Body(chunk) => entries.last_mut().unwrap().1.extend_from_slice(chunk),
            msync::Event::BodyEnd | msync::Event::End(_) => {}
        }
    }
    decoder.finish().unwrap();
    (control.unwrap(), entries)
}

fn paths(entries: &[(msync::Entry, Vec<u8>)]) -> Vec<String> {
    entries
        .iter()
        .map(|(entry, _)| match entry {
            msync::Entry::Remove(r) => format!("-{}", r.path),
            other => other.path().to_owned(),
        })
        .collect()
}

/// What one `exec` printed and returned.
struct Outcome {
    status: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    frame: Value,
    archive: Option<Vec<u8>>,
}

impl Outcome {
    fn started(&self) -> bool {
        self.frame["started"] == true
    }

    fn error(&self) -> &str {
        self.frame["error"]["code"].as_str().unwrap_or("")
    }

    fn failed(&self) -> &str {
        self.frame["failed"]["code"].as_str().unwrap_or("")
    }

    fn entries(&self) -> Vec<(msync::Entry, Vec<u8>)> {
        decode(self.archive.as_ref().expect("an inline archive")).1
    }
}

fn parse_outcome(output: std::process::Output) -> Outcome {
    let stderr = output.stderr;
    let mark = format!("\x1emirage-sync {NONCE} ");
    let at = stderr
        .windows(mark.len())
        .position(|w| w == mark.as_bytes())
        .unwrap_or_else(|| panic!("no sync frame in {:?}", String::from_utf8_lossy(&stderr)));
    let rest = &stderr[at + mark.len()..];
    let newline = rest.iter().position(|&b| b == b'\n').unwrap();
    let length: usize = std::str::from_utf8(&rest[..newline])
        .unwrap()
        .parse()
        .unwrap();
    let payload = &rest[newline + 1..newline + 1 + length];
    let line_end = payload.iter().position(|&b| b == b'\n').unwrap();
    let frame: Value = serde_json::from_slice(&payload[..line_end]).unwrap();
    let mut tail = &payload[line_end + 1..];
    let archive = frame["inline"]["archive"].as_u64().map(|n| {
        let (head, more) = tail.split_at(n as usize);
        tail = more;
        head.to_vec()
    });
    let exit_mark = format!("\x1emirage-exit {NONCE} ");
    let after_frame = &stderr[at + mark.len() + newline + 1 + length..];
    assert!(
        after_frame
            .windows(exit_mark.len())
            .any(|w| w == exit_mark.as_bytes()),
        "the exit mark follows the frame"
    );
    Outcome {
        status: output.status.code().unwrap_or(-1),
        stdout: output.stdout,
        stderr,
        frame,
        archive,
    }
}

/// One guest home, its fake cgroup home, and one replica, all inside a
/// workspace removed when the fixture drops.
struct Guest {
    base: PathBuf,
    home: PathBuf,
    cgroup: PathBuf,
    cgroup_root: PathBuf,
    replica: PathBuf,
    generation: u64,
    head: u64,
    epoch: u64,
    receipt: Option<Value>,
    model: Model,
    env: Vec<(String, String)>,
}

impl Drop for Guest {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

impl Guest {
    fn new(name: &str) -> Self {
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("mirage-sync-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let cgroup = base.join("cgroup");
        fs::create_dir_all(&cgroup).unwrap();
        fs::write(cgroup.join("cgroup.events"), "populated 0\nfrozen 0\n").unwrap();
        fs::write(cgroup.join("cgroup.freeze"), "0\n").unwrap();
        Self {
            home: base.join("home"),
            cgroup_root: cgroup.clone(),
            cgroup,
            replica: base.join("replica"),
            base,
            generation: 0,
            head: 0,
            epoch: 1,
            receipt: None,
            model: Model::default(),
            env: Vec::new(),
        }
    }

    fn args(&self) -> Vec<String> {
        let path = |p: &Path| p.to_string_lossy().into_owned();
        vec![
            "--home".into(),
            path(&self.home),
            "--cgroup-home".into(),
            path(&self.cgroup),
            "--cgroup-root".into(),
            path(&self.cgroup_root),
        ]
    }

    fn control(&self, request: Value) -> Value {
        serde_json::from_slice(&self.control_output(request).stdout).unwrap()
    }

    fn control_output(&self, mut request: Value) -> std::process::Output {
        request["v"] = json!(1);
        request["id"] = json!("r1");
        let mut child = Command::new(BIN)
            .arg("sync")
            .arg("once")
            .args(self.args())
            .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = serde_json::to_vec(&request).unwrap();
        line.push(b'\n');
        child.stdin.take().unwrap().write_all(&line).unwrap();
        child.wait_with_output().unwrap()
    }

    fn drop_root(&self, incarnation: &str) -> Value {
        self.control(json!({"op": "drop_root", "root": "work", "incarnation": incarnation}))
    }

    fn ok(&self, request: Value) -> Value {
        let reply = self.control(request.clone());
        assert_eq!(reply["ok"], true, "{request} -> {reply}");
        reply
    }

    fn publish(&self, id: &str, bytes: &[u8]) -> Value {
        let dir = self.home.join("transfers").join(id);
        fs::create_dir_all(&dir).unwrap();
        let mut parts = 0;
        for (index, chunk) in bytes.chunks(PART_BYTES).enumerate() {
            fs::write(dir.join(index.to_string()), chunk).unwrap();
            parts += 1;
        }
        json!({"id": id, "size": bytes.len(), "parts": parts, "sha256": hex(&Sha256::digest(bytes))})
    }

    fn control_record(
        &self,
        purpose: msync::Purpose,
        base: Option<u64>,
        target: u64,
    ) -> msync::Control {
        msync::Control {
            purpose,
            root: "work".into(),
            incarnation: INCARNATION.into(),
            epoch: None,
            attempt: None,
            base,
            target: Some(target),
        }
    }

    fn hydrate(&mut self, files: &[(&str, Node)]) {
        let control = self.control_record(msync::Purpose::Hydrate, None, 1);
        let bytes = archive(&control, files);
        let xfer = self.publish("hydrate1", &bytes);
        self.ok(json!({
            "op": "hydrate", "root": "work", "path": self.replica.to_string_lossy(),
            "incarnation": INCARNATION, "revision": 1, "archive": xfer,
        }));
        self.head = 1;
        self.model = Model::default();
        self.model.apply(&decode(&bytes).1);
    }

    fn request(&mut self, run: &str, extra: Value) -> Value {
        self.generation += 1;
        let mut request = json!({
            "v": 1, "root": "work", "incarnation": INCARNATION, "run": run,
            "generation": self.generation, "epoch": self.epoch, "head": self.head,
            "nonce": NONCE, "cwd": self.replica.to_string_lossy(),
            "scratch": default_scratch(),
        });
        if let Some(receipt) = self.receipt.clone() {
            request["ack"] = receipt;
        }
        for (key, value) in extra.as_object().unwrap() {
            if value.is_null() {
                request.as_object_mut().unwrap().remove(key);
            } else {
                request[key] = value.clone();
            }
        }
        request
    }

    fn exec_request(&self, request: &Value, argv: &[&str]) -> Outcome {
        let output = Command::new(BIN)
            .arg("sync")
            .arg("exec")
            .args(self.args())
            .arg("--request")
            .arg(request.to_string())
            .arg("--")
            .args(argv)
            .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::null())
            .output()
            .unwrap();
        parse_outcome(output)
    }

    /// Runs `script` under `sh -c` as run `run`; a sealed capture becomes
    /// the host's head and the next run's ACK, as a publish would make it.
    fn exec(&mut self, run: &str, extra: Value, script: &str) -> Outcome {
        let request = self.request(run, extra);
        let outcome = self.exec_request(&request, &["/bin/sh", "-c", script]);
        self.accept(&outcome.frame["sealed"], outcome.archive.as_deref(), run);
        outcome
    }

    /// Takes a sealed reply as published: the model applies its delta, and
    /// the next request carries its ACK.
    fn accept(&mut self, sealed: &Value, archive: Option<&[u8]>, run: &str) {
        if !sealed.is_object() {
            return;
        }
        if sealed["noop"] != true {
            let bytes = match archive {
                Some(bytes) => bytes.to_vec(),
                None => self.transfer(&sealed["archive"]),
            };
            let (control, entries) = decode(&bytes);
            let image = control.purpose == msync::Purpose::Image;
            assert_eq!(sealed["image"] == true, image, "{sealed}");
            if image {
                self.model = Model::default();
            }
            self.model.apply(&entries);
            self.head += 1;
        }
        self.receipt = Some(json!({
            "attempt": run, "sha256": sealed["archive"]["sha256"], "revision": self.head,
        }));
        self.epoch += 1;
    }

    /// The bytes of a transfer the guest published.
    fn transfer(&self, xfer: &Value) -> Vec<u8> {
        let dir = self
            .home
            .join("transfers")
            .join(xfer["id"].as_str().unwrap());
        let mut bytes = Vec::new();
        for part in 0..xfer["parts"].as_u64().unwrap() {
            bytes.extend(fs::read(dir.join(part.to_string())).unwrap());
        }
        bytes
    }

    /// An uploaded host patch from the head to the next revision.
    fn patch(&self, files: &[(&str, Node)]) -> Value {
        let control = self.control_record(msync::Purpose::Apply, Some(self.head), self.head + 1);
        let bytes = archive(&control, files);
        let xfer = self.publish(&format!("patch{}", self.head), &bytes);
        json!({"base": self.head, "archive": xfer})
    }

    fn capture(&self, attempt: &str, base: u64) -> Value {
        self.control(json!({
            "op": "capture", "root": "work", "incarnation": INCARNATION, "epoch": 1,
            "attempt": attempt, "base": base, "scratch": default_scratch(),
        }))
    }

    fn root_state(&self) -> Value {
        self.ok(json!({"op": "state", "root": "work"}))["roots"][0].clone()
    }

    /// Sets what the fake run cgroup home reports.
    fn set_group(&self, events: &str) {
        fs::write(self.cgroup.join("cgroup.events"), events).unwrap();
    }

    fn exec_command(&self, request: &Value, script: &str) -> Command {
        let mut command = Command::new(BIN);
        command
            .arg("sync")
            .arg("exec")
            .args(self.args())
            .arg("--request")
            .arg(request.to_string())
            .arg("--")
            .args(["/bin/sh", "-c", script])
            .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        command
    }

    fn durable(&self) -> Model {
        Model::read(&self.replica, self.model.0.keys().cloned())
    }
}

#[test]
fn runs_a_command_and_seals_what_it_changed() {
    let mut guest = Guest::new("runs");
    guest.hydrate(&[("a.txt", Node::File(b"a\n".to_vec()))]);
    let outcome = guest.exec(
        "r1",
        json!({"env": {"RUN_TAG": "t1"}}),
        "echo hi > b.txt; echo \"$RUN_TAG\" > tag; echo out; exit 3",
    );
    assert_eq!(outcome.status, 3);
    assert!(outcome.started());
    assert_eq!(outcome.frame["exit"], 3);
    assert_eq!(outcome.frame["sealed"]["exit"], 3);
    assert_eq!(outcome.frame["sealed"]["proof"], "empty");
    assert_eq!(outcome.frame["sealed"]["image"], false);
    assert_eq!(paths(&outcome.entries()), ["b.txt", "tag"]);
    assert_eq!(
        fs::read_to_string(guest.replica.join("tag")).unwrap(),
        "t1\n"
    );
    let stdout = String::from_utf8_lossy(&outcome.stdout);
    assert!(stdout.starts_with("out\n"), "{stdout}");
    assert!(
        stdout.ends_with(&format!("\x1emirage-done {NONCE} 3\n")),
        "{stdout}"
    );
    assert_eq!(guest.durable(), guest.model);

    let quiet = guest.exec("r2", json!({}), "true");
    assert_eq!(quiet.frame["sealed"]["noop"], true);
    assert_eq!(quiet.entries().len(), 0);
}

#[test]
fn reports_a_signal_and_a_missing_working_folder() {
    let mut guest = Guest::new("status");
    guest.hydrate(&[]);
    let stopped = guest.exec("r1", json!({}), "echo x > x; kill -TERM $$");
    assert_eq!(stopped.status, 143);
    assert_eq!(stopped.frame["sealed"]["exit"], 143);
    assert_eq!(paths(&stopped.entries()), ["x"]);
    assert!(
        !String::from_utf8_lossy(&stopped.stdout).contains("mirage-done"),
        "a signal prints no done mark"
    );

    let missing = guest.replica.join("missing");
    let lost = guest.exec("r2", json!({"cwd": missing.to_string_lossy()}), "touch ran");
    assert!(lost.started());
    assert_eq!(lost.status, 126);
    assert_eq!(lost.frame["sealed"]["noop"], true);
}

#[test]
fn enrolls_the_program_before_it_runs() {
    let mut guest = Guest::new("enroll");
    guest.hydrate(&[]);
    let outcome = guest.exec(
        "r1",
        json!({"umask": "027"}),
        "echo $$ > pid; umask > mask; echo said >&2",
    );
    let stderr = String::from_utf8_lossy(&outcome.stderr).into_owned();
    assert_eq!(outcome.status, 0, "{stderr}");
    let after = stderr
        .strip_prefix("\x1emirage-pid ")
        .unwrap_or_else(|| panic!("the pid mark comes first: {stderr:?}"));
    let (pid, start) = after.lines().next().unwrap().split_once(' ').unwrap();
    let program = fs::read_to_string(guest.replica.join("pid")).unwrap();
    assert_eq!(pid, program.trim(), "the mark names the program itself");
    assert!(
        !start.is_empty() && start.bytes().all(|b| b.is_ascii_digit()),
        "{start:?}"
    );
    let mask = fs::read_to_string(guest.replica.join("mask")).unwrap();
    assert_eq!(mask.trim(), "0027");
    assert!(after.contains("said\n"));
}

#[test]
fn does_not_run_a_program_it_could_not_enroll() {
    let mut guest = Guest::new("unenrolled");
    guest.hydrate(&[]);
    // A folder under the fake cgroup home has no `cgroup.procs` to join.
    let group = guest.cgroup.join("t1/r1");
    let outcome = guest.exec("r1", json!({"group": group.to_string_lossy()}), "touch ran");
    assert!(outcome.started(), "{}", outcome.frame);
    assert_eq!(outcome.status, 126);
    assert_eq!(outcome.frame["sealed"]["exit"], 126);
    assert_eq!(outcome.frame["sealed"]["noop"], true);
    assert!(!guest.replica.join("ran").exists());
    assert!(!String::from_utf8_lossy(&outcome.stderr).contains("\x1emirage-pid"));
    assert!(
        !guest.cgroup.join("t1").exists(),
        "the empty group is removed"
    );

    // Only `<home>/<tag>/<run>`: the home itself, a shallower or deeper
    // folder, or one elsewhere is refused before anything runs.
    for (run, group) in [
        ("r2", guest.home.join("t1/r1")),
        ("r3", guest.cgroup.clone()),
        ("r4", guest.cgroup.join("t1")),
        ("r5", guest.cgroup.join("t1/r1/deeper")),
    ] {
        let refused = guest.exec(run, json!({"group": group.to_string_lossy()}), "touch ran");
        assert!(!refused.started(), "{group:?}: {}", refused.frame);
        assert_eq!(refused.status, 126);
        assert_eq!(refused.error(), "bad_request");
        assert!(!guest.replica.join("ran").exists());
    }
    assert!(guest.cgroup.is_dir(), "the cgroup home stays");
}

#[test]
fn refuses_a_program_without_a_group_where_cgroup_v2_is_mounted() {
    let mut guest = Guest::new("no-group");
    guest.hydrate(&[]);
    let root = guest.base.join("v2");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("cgroup.controllers"), "freezer\n").unwrap();
    guest.cgroup_root = root;
    let request = guest.request("r1", json!({}));
    let refused = guest.exec_request(&request, &["/bin/sh", "-c", "touch ran"]);
    assert_eq!(refused.error(), "bad_request", "{}", refused.frame);
    assert!(!guest.replica.join("ran").exists());
}

#[test]
fn checks_admission_before_the_program_runs() {
    let guest = Guest::new("admission");
    fs::create_dir_all(&guest.replica).unwrap();
    let admission = guest.cgroup.join("admission");
    let enroll = |state: &str| {
        fs::write(&admission, state).unwrap();
        let _ = fs::remove_file(guest.replica.join("ran"));
        let output = Command::new(BIN)
            .args(["sync", "enroll", "--admission"])
            .arg(&admission)
            .args(["--generation", "3", "--cgroup-root"])
            .arg(&guest.cgroup)
            .arg("--cwd")
            .arg(&guest.replica)
            .args(["--", "/bin/sh", "-c", "touch ran"])
            .output()
            .unwrap();
        let marked = String::from_utf8_lossy(&output.stderr).contains("\x1emirage-pid");
        (
            output.status.code(),
            guest.replica.join("ran").exists(),
            marked,
        )
    };
    assert_eq!(enroll("open 3\n"), (Some(0), true, true));
    assert_eq!(
        enroll("closed 3\n"),
        (Some(126), false, false),
        "admission closed after the run opened it"
    );
    assert_eq!(
        enroll("open 4\n"),
        (Some(126), false, false),
        "a later run holds admission"
    );
}

#[test]
fn seals_a_run_whose_child_ended_before_its_pid_mark() {
    let mut guest = Guest::new("cancelled");
    guest.hydrate(&[]);
    guest
        .env
        .push(("MIRAGE_SYNC_FAIL".into(), "enrolling".into()));
    let outcome = guest.exec("r1", json!({}), "touch ran");
    guest.env.clear();
    assert!(outcome.started(), "{}", outcome.frame);
    assert_eq!(outcome.status, 128 + 6, "the child aborted");
    assert_eq!(outcome.frame["sealed"]["exit"], 128 + 6);
    assert!(!guest.replica.join("ran").exists());
    assert!(!String::from_utf8_lossy(&outcome.stderr).contains("\x1emirage-pid"));
    assert!(
        !String::from_utf8_lossy(&outcome.stdout).contains("mirage-done"),
        "a signal prints no done mark"
    );
    let next = guest.exec("r2", json!({}), "touch ran");
    assert_eq!(next.status, 0);
    assert_eq!(paths(&next.entries()), ["ran"]);
}

#[test]
fn replays_a_claimed_run_without_running_it() {
    let mut guest = Guest::new("claim");
    guest.hydrate(&[]);
    let first = guest.exec("r1", json!({}), "echo x >> log");
    assert!(first.started());
    let receipt = guest.receipt.take();
    let replay = guest.exec("r1", json!({}), "echo x >> log");
    assert!(!replay.started());
    assert_eq!(replay.status, 126);
    assert_eq!(replay.frame["claim"]["state"], "sealed");
    assert_eq!(replay.frame["claim"]["sealed"]["exit"], 0);
    assert_eq!(
        fs::read_to_string(guest.replica.join("log")).unwrap(),
        "x\n"
    );

    guest.receipt = receipt;
    guest.head = 2;
    let next = guest.exec("r2", json!({}), "true");
    assert!(next.started(), "{}", next.frame);
    let again = guest.exec("r1", json!({"ack": null}), "echo x >> log");
    assert_eq!(
        again.frame["claim"],
        json!({"state": "acked", "revision": 2})
    );
    assert_eq!(
        fs::read_to_string(guest.replica.join("log")).unwrap(),
        "x\n"
    );
}

#[test]
fn refuses_a_generation_at_or_below_the_mark() {
    let mut guest = Guest::new("generation");
    guest.hydrate(&[]);
    guest.exec("r1", json!({}), "true");
    let mut stale = guest.request("r2", json!({}));
    stale["generation"] = json!(1);
    let outcome = guest.exec_request(&stale, &["/bin/sh", "-c", "touch ran"]);
    assert!(!outcome.started());
    assert_eq!(outcome.error(), "fence");
    assert_eq!(outcome.status, 126);
    assert!(!guest.replica.join("ran").exists());
}

#[test]
fn never_starts_a_delayed_exec_after_its_generation_closed() {
    let mut guest = Guest::new("delayed");
    guest.hydrate(&[]);
    guest.exec("r1", json!({}), "true");
    let delayed = guest.request("r2", json!({}));
    let generation = delayed["generation"].as_u64().unwrap();
    guest.ok(json!({"op": "close_admission", "generation": generation}));
    let late = guest.exec_request(&delayed, &["/bin/sh", "-c", "touch ran"]);
    assert_eq!(late.error(), "fence");
    assert!(!guest.replica.join("ran").exists());
    let reopened = guest.control(json!({"op": "open_admission", "generation": generation}));
    assert_eq!(reopened["error"]["code"], "fence");

    let resent = guest.exec("r2", json!({}), "touch ran");
    assert!(resent.started(), "{}", resent.frame);
    assert!(guest.replica.join("ran").exists());
}

#[test]
fn drops_a_root_with_its_held_seal_so_it_hydrates_again() {
    let mut guest = Guest::new("drop-root");
    guest.hydrate(&[("old", Node::File(b"old".to_vec()))]);
    let first = guest.exec(
        "r1",
        json!({}),
        "echo one > one && mkdir -p locked/deep shut && touch locked/deep/f shut/f \
         && ln -s / link && chmod 555 locked/deep locked",
    );
    // A folder its owner cannot read, made after the seal, as a later
    // writer outside a command could.
    fs::set_permissions(
        guest.replica.join("shut"),
        fs::Permissions::from_mode(0o000),
    )
    .unwrap();
    let archive = first.frame["sealed"]["archive"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let transfer = guest.home.join("transfers").join(&archive);
    assert!(transfer.exists());

    let other = guest.drop_root("ffffffffffffffffffffffffffffffff");
    assert_eq!(other["error"]["code"], "fence");
    assert!(guest.replica.join("one").exists());
    assert_eq!(guest.drop_root(INCARNATION)["ok"], true);
    assert!(!guest.replica.exists());
    assert!(!transfer.exists());
    assert_eq!(
        guest.ok(json!({"op": "state", "root": "work"}))["roots"],
        json!([])
    );
    assert_eq!(guest.drop_root(INCARNATION)["ok"], true);

    guest.hydrate(&[("new", Node::File(b"new".to_vec()))]);
    assert_eq!(fs::read(guest.replica.join("new")).unwrap(), b"new");
    assert!(!guest.replica.join("old").exists());
}

#[test]
fn keeps_a_replaced_folder_when_it_drops_a_root() {
    let mut guest = Guest::new("drop-replaced");
    guest.hydrate(&[("old", Node::File(b"old".to_vec()))]);
    let moved = guest.base.join("moved");
    fs::rename(&guest.replica, &moved).unwrap();
    fs::create_dir(&guest.replica).unwrap();
    fs::write(guest.replica.join("mine"), "mine").unwrap();
    assert_eq!(guest.drop_root(INCARNATION)["ok"], true);
    assert_eq!(fs::read(guest.replica.join("mine")).unwrap(), b"mine");
    assert_eq!(fs::read(moved.join("old")).unwrap(), b"old");

    let control = guest.control_record(msync::Purpose::Hydrate, None, 1);
    let xfer = guest.publish("hydrate2", &archive(&control, &[]));
    let refused = guest.control(json!({
        "op": "hydrate", "root": "work", "path": guest.replica.to_string_lossy(),
        "incarnation": INCARNATION, "revision": 1, "archive": xfer,
    }));
    assert_eq!(refused["error"]["code"], "unexpected_tree");
}

#[test]
fn finishes_a_root_drop_a_crash_interrupted() {
    let mut guest = Guest::new("drop-crash");
    guest.hydrate(&[("old", Node::File(b"old".to_vec()))]);
    guest
        .env
        .push(("MIRAGE_SYNC_FAIL".into(), "root_folder_dropped".into()));
    let crashed = guest
        .control_output(json!({"op": "drop_root", "root": "work", "incarnation": INCARNATION}));
    guest.env.clear();
    assert!(!crashed.status.success());
    assert!(!guest.replica.exists());
    assert_eq!(guest.root_state()["incarnation"], INCARNATION);

    assert_eq!(guest.drop_root(INCARNATION)["ok"], true);
    assert_eq!(
        guest.ok(json!({"op": "state", "root": "work"}))["roots"],
        json!([])
    );
    guest.hydrate(&[("new", Node::File(b"new".to_vec()))]);
    assert_eq!(fs::read(guest.replica.join("new")).unwrap(), b"new");
}

#[test]
fn holds_new_runs_until_the_seal_is_acknowledged_or_discarded() {
    let mut guest = Guest::new("sealed");
    guest.hydrate(&[]);
    let first = guest.exec("r1", json!({}), "echo one > one");
    let sha = first.frame["sealed"]["archive"]["sha256"].clone();
    guest.receipt = None;
    guest.head = 1;
    let refused = guest.exec("r2", json!({}), "touch ran");
    assert_eq!(refused.error(), "sealed_pending");
    let stale = json!({"attempt": "r0", "sha256": sha, "revision": 2});
    let wrong = guest.exec("r2", json!({"ack": stale}), "touch ran");
    assert_eq!(wrong.error(), "sealed_pending");
    assert!(!guest.replica.join("ran").exists());

    let discard = json!({"attempt": "r1", "sha256": sha});
    let discarded = guest.exec(
        "r3",
        json!({"discard_attempt": discard.clone()}),
        "echo two > two",
    );
    assert!(discarded.started(), "{}", discarded.frame);
    assert_eq!(paths(&discarded.entries()), ["one", "two"]);
    let replayed = guest.capture("r1", 1);
    assert_eq!(replayed["error"]["code"], "claimed");
    assert_eq!(replayed["error"]["disposition"]["state"], "discarded");
}

#[test]
fn takes_a_repeated_ack_as_already_applied() {
    let mut guest = Guest::new("ack-twice");
    guest.hydrate(&[]);
    guest.exec("r1", json!({}), "echo a > a");
    let receipt = guest.receipt.clone().unwrap();
    let ack = json!({
        "op": "ack", "root": "work", "incarnation": INCARNATION,
        "attempt": receipt["attempt"], "sha256": receipt["sha256"], "revision": receipt["revision"],
    });
    guest.ok(ack.clone());
    guest.ok(ack);
    let next = guest.exec("r2", json!({}), "echo b > b");
    assert!(next.started(), "{}", next.frame);
    assert_eq!(paths(&next.entries()), ["b"]);
}

#[test]
fn refuses_a_run_armed_and_never_sealed_until_the_host_captures_it() {
    let mut guest = Guest::new("unsealed");
    guest.hydrate(&[]);
    let request = guest.request("r1", json!({}));
    let output = guest
        .exec_command(&request, "echo lost > lost; kill -9 $PPID")
        .output()
        .unwrap();
    assert_ne!(output.status.code(), Some(0));
    let deadline = Instant::now() + Duration::from_secs(10);
    while guest.root_state()["exec_active"] != false {
        assert!(
            Instant::now() < deadline,
            "the dead supervisor still holds its run"
        );
        std::thread::sleep(Duration::from_millis(10));
    }

    let refused = guest.exec("r2", json!({}), "touch ran");
    assert_eq!(refused.error(), "unsealed_run");
    assert_eq!(refused.frame["error"]["run"], "r1");

    guest.ok(json!({"op": "close_admission", "generation": 1}));
    let reply = guest.capture("r1", 1);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["exit"], Value::Null);
    assert_eq!(reply["proof"], "empty");
    guest.accept(&reply, None, "r1");
    let next = guest.exec("r3", json!({}), "true");
    assert!(next.started(), "{}", next.frame);
    assert_eq!(guest.durable(), guest.model);
    assert!(guest.model.0.contains_key("lost"));
}

#[test]
fn names_what_it_knows_of_a_run() {
    let mut guest = Guest::new("run-claim");
    guest.hydrate(&[]);
    let claim = |guest: &Guest, run: &str| {
        guest.ok(json!({"op": "state", "root": "work", "run": run}))["roots"][0]["claim"].clone()
    };
    assert_eq!(claim(&guest, "r1"), Value::Null);
    let first = guest.exec("r1", json!({}), "true");
    assert_eq!(claim(&guest, "r1"), "sealed");
    guest.accept(&first.frame["sealed"], None, "r1");
    let second = guest.exec("r2", json!({}), "true");
    assert_eq!(claim(&guest, "r1"), "finished");
    guest.accept(&second.frame["sealed"], None, "r2");
    let request = guest.request("r3", json!({}));
    let crashed = guest
        .exec_command(&request, "true")
        .env("MIRAGE_SYNC_FAIL", "armed")
        .output()
        .unwrap();
    assert!(!crashed.status.success());
    assert_eq!(claim(&guest, "r3"), "armed");
    assert_eq!(claim(&guest, "r4"), Value::Null);
    assert!(guest.root_state().get("claim").is_none());
}

#[test]
fn recovers_an_armed_run_with_the_rules_it_was_armed_with() {
    let mut guest = Guest::new("armed-rules");
    guest.hydrate(&[]);
    let request = guest.request("r1", json!({}));
    let crashed = guest
        .exec_command(&request, "true")
        .env("MIRAGE_SYNC_FAIL", "armed")
        .output()
        .unwrap();
    assert!(!crashed.status.success());
    fs::write(guest.replica.join("notes.log"), "kept").unwrap();
    guest.ok(json!({"op": "close_admission", "generation": request["generation"]}));
    let other = guest.control(json!({
        "op": "capture", "root": "work", "incarnation": INCARNATION, "epoch": 1,
        "attempt": "r1", "base": 1, "scratch": {"exclude": ["*.log"], "include": []},
    }));
    assert_eq!(other["error"]["code"], "fence", "{other}");
    let sealed = guest.capture("r1", 1);
    assert_eq!(sealed["ok"], true, "{sealed}");
    let captured = paths(&decode(&guest.transfer(&sealed["archive"])).1);
    assert!(captured.contains(&"notes.log".to_owned()), "{captured:?}");
    let again = guest.capture("r1", 1);
    assert_eq!(again["archive"], sealed["archive"], "{again}");
}

#[test]
fn refuses_a_run_another_root_claimed() {
    let mut guest = Guest::new("two-roots");
    guest.hydrate(&[]);
    let first = guest.exec("r1", json!({}), "true");
    assert!(first.started(), "{}", first.frame);
    let other = guest.base.join("other");
    let mut control = guest.control_record(msync::Purpose::Hydrate, None, 1);
    control.root = "other".into();
    let xfer = guest.publish("hydrate-other", &archive(&control, &[]));
    guest.ok(json!({
        "op": "hydrate", "root": "other", "path": other.to_string_lossy(),
        "incarnation": INCARNATION, "revision": 1, "archive": xfer,
    }));
    let request = guest.request(
        "r1",
        json!({"root": "other", "head": 1, "cwd": other.to_string_lossy(), "ack": null}),
    );
    let refused = guest.exec_request(&request, &["/bin/sh", "-c", "touch ran"]);
    assert_eq!(refused.error(), "fence", "{}", refused.frame);
    assert!(!other.join("ran").exists());
}

#[test]
fn refuses_a_run_older_than_the_recent_runs() {
    let mut guest = Guest::new("retired");
    guest.hydrate(&[]);
    for index in 0..66 {
        let run = format!("r{index}");
        let outcome = guest.exec(&run, json!({}), "true");
        assert!(outcome.started(), "{run}: {}", outcome.frame);
        let sealed = outcome.frame["sealed"].clone();
        guest.accept(&sealed, None, &run);
    }
    let request = guest.request("r0", json!({}));
    let replay = guest.exec_request(&request, &["/bin/sh", "-c", "touch ran"]);
    assert_eq!(replay.error(), "fence", "{}", replay.frame);
    assert!(!guest.replica.join("ran").exists());
}

#[test]
fn reports_a_live_supervisor_and_refuses_a_second_one() {
    let mut guest = Guest::new("live");
    guest.hydrate(&[]);
    let request = guest.request("r1", json!({}));
    let release = guest.base.join("release");
    let script = format!(
        "touch started; for _ in $(seq 3000); do [ -e '{}' ] && break; sleep 0.01; done",
        release.display()
    );
    let mut running = guest
        .exec_command(&request, &script)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !guest.replica.join("started").exists() {
        assert!(
            running.try_wait().unwrap().is_none(),
            "the supervisor exited before its program started"
        );
        assert!(Instant::now() < deadline, "the program did not start");
        std::thread::sleep(Duration::from_millis(10));
    }
    let state = guest.root_state();
    assert_eq!(state["armed"], "r1");
    assert_eq!(state["exec_active"], true);
    let twin = guest.exec_request(&request, &["/bin/sh", "-c", "touch twin"]);
    assert_eq!(twin.error(), "exec_active");
    guest.ok(json!({"op": "close_admission", "generation": request["generation"]}));
    let early = guest.capture("r1", 1);
    assert_eq!(early["error"]["code"], "exec_active");
    let dropped = guest.drop_root(INCARNATION);
    assert_eq!(dropped["error"]["code"], "exec_active");
    assert!(guest.replica.join("started").exists());
    fs::write(&release, "").unwrap();
    assert!(running.wait().unwrap().success());
    assert!(!guest.replica.join("twin").exists());
    let state = guest.root_state();
    assert_eq!(state["armed"], Value::Null);
    assert_eq!(state["sealed"]["attempt"], "r1");
}

#[test]
fn thaws_a_hold_an_earlier_post_left() {
    let mut guest = Guest::new("hold");
    guest.hydrate(&[]);
    let tag = guest.cgroup.join("tag1");
    fs::create_dir_all(&tag).unwrap();
    fs::write(tag.join("cgroup.events"), "populated 0\nfrozen 0\n").unwrap();
    fs::write(tag.join("cgroup.freeze"), "1\n").unwrap();
    fs::write(guest.home.join("state/freeze.json"), "[\"tag1\"]").unwrap();
    let outcome = guest.exec("r1", json!({}), "true");
    assert!(outcome.started(), "{}", outcome.frame);
    assert_eq!(
        fs::read_to_string(tag.join("cgroup.freeze"))
            .unwrap()
            .trim(),
        "0"
    );
    assert!(!guest.home.join("state/freeze.json").exists());
}

#[test]
fn thaws_when_a_recorded_group_is_gone() {
    let mut guest = Guest::new("hold-gone");
    guest.hydrate(&[]);
    fs::write(guest.home.join("state/freeze.json"), "[\"tag1\"]").unwrap();
    let outcome = guest.exec("r1", json!({}), "true");
    assert!(outcome.started(), "{}", outcome.frame);
    assert!(!guest.home.join("state/freeze.json").exists());
}

#[test]
fn records_a_freeze_timeout_and_runs_the_next_command() {
    let mut guest = Guest::new("busy");
    guest.hydrate(&[]);
    guest.set_group("populated 1\nfrozen 0\n");
    let busy = guest.exec("r1", json!({"freeze_ms": 50}), "echo a > a");
    assert!(busy.started());
    assert_eq!(busy.status, 0);
    assert_eq!(busy.failed(), "busy", "{}", busy.frame);
    assert_eq!(
        fs::read_to_string(guest.cgroup.join("cgroup.freeze"))
            .unwrap()
            .trim(),
        "0",
        "a failed freeze releases what it set"
    );
    let state = guest.root_state();
    assert_eq!(state["armed"], Value::Null);

    guest.set_group("populated 0\nfrozen 0\n");
    let cleanup = guest.exec("r2", json!({}), "echo b > b");
    assert!(cleanup.started(), "{}", cleanup.frame);
    assert_eq!(paths(&cleanup.entries()), ["a", "b"]);
    let replay = guest.exec("r1", json!({}), "touch ran");
    assert_eq!(replay.frame["claim"]["state"], "failed");
    assert_eq!(replay.frame["claim"]["code"], "busy");
    assert!(!guest.replica.join("ran").exists());
}

#[test]
fn records_a_scan_failure_and_runs_the_cleanup_command() {
    let mut guest = Guest::new("scan-failure");
    guest.hydrate(&[("pipe", Node::File(b"x".to_vec()))]);
    let broken = guest.exec("r1", json!({}), "rm pipe && mkfifo pipe && echo a > a");
    assert_eq!(broken.failed(), "special_replaced", "{}", broken.frame);
    let cleanup = guest.exec("r2", json!({}), "rm pipe");
    assert!(cleanup.started(), "{}", cleanup.frame);
    assert_eq!(paths(&cleanup.entries()), ["a", "-pipe"]);
    assert_eq!(guest.durable(), guest.model);
}

fn count_in(dir: &Path) -> usize {
    fs::read_dir(dir)
        .map(|entries| entries.count())
        .unwrap_or(0)
}

#[test]
fn records_an_archive_limit_failure_and_runs_the_cleanup_command() {
    let mut guest = Guest::new("archive-limit");
    guest.hydrate(&[]);
    let transfers = count_in(&guest.home.join("transfers"));
    // 50,001 entries: over the entry cap, as a delta and as an image.
    let many = guest.exec(
        "r1",
        json!({}),
        "python3 -c \"import os
os.mkdir('d')
for i in range(50000): open('d/f%d' % i, 'w').close()\"",
    );
    // 3,000 paths of 3,000 bytes: past 8 MiB of headers, as a delta and
    // as an image. Built one folder at a time to stay under PATH_MAX.
    let long = guest.exec(
        "r2",
        json!({}),
        "rm -rf d && python3 -c \"import os
os.mkdir('l'); os.chdir('l')
for _ in range(12): os.mkdir('x' * 250); os.chdir('x' * 250)
for i in range(3000): open('f%d' % i, 'w').close()\"",
    );
    for (outcome, run, message) in [
        (&many, "r1", "Capture entry limit exceeded"),
        (&long, "r2", "Archive limit exceeded"),
    ] {
        assert!(outcome.started(), "{run}");
        assert_eq!(outcome.status, 0, "{run}");
        assert_eq!(outcome.failed(), "limit", "{run}: {}", outcome.frame);
        assert_eq!(outcome.frame["failed"]["message"], message, "{run}");
    }
    let state = guest.root_state();
    assert_eq!(state["armed"], Value::Null);
    assert_eq!(state["sealed"], Value::Null);
    assert!(files_left(&guest.home.join("state"), "capture-").is_empty());
    assert_eq!(count_in(&guest.home.join("transfers")), transfers);

    let cleanup = guest.exec("r3", json!({}), "rm -rf l && echo k > k");
    assert!(cleanup.started(), "{}", cleanup.frame);
    assert_eq!(paths(&cleanup.entries()), ["k"]);
    assert_eq!(guest.durable(), guest.model);
}

#[test]
fn seals_a_delta_past_the_archive_limits_as_a_full_image() {
    let mut guest = Guest::new("image");
    guest.hydrate(&[]);
    let made = guest.exec(
        "r1",
        json!({}),
        "python3 -c \"import os
os.mkdir('d')
for i in range(25001): open('d/f%d' % i, 'w').close()\"",
    );
    assert_eq!(made.frame["sealed"]["image"], false, "{}", made.frame);
    let renamed = guest.exec(
        "r2",
        json!({}),
        "python3 -c \"import os
for name in os.listdir('d'): os.rename('d/' + name, 'd/g' + name)\"",
    );
    assert_eq!(renamed.frame["sealed"]["image"], true, "{}", renamed.frame);
    assert_eq!(renamed.frame["sealed"]["entries"], 25_002);
    assert_eq!(guest.model.0.len(), 25_002);
    assert!(guest.model.0.contains_key("d/gf25000"));
    assert_eq!(guest.durable(), guest.model);
}

#[test]
fn keeps_the_frozen_proof_when_the_frame_is_lost() {
    let mut guest = Guest::new("lost-frame");
    guest.hydrate(&[]);
    guest.set_group("populated 1\nfrozen 1\n");
    let request = guest.request("r1", json!({}));
    let output = guest
        .exec_command(&request, "echo a > a")
        .env("MIRAGE_SYNC_FAIL", "framed")
        .output()
        .unwrap();
    assert!(!output.status.success());
    guest.set_group("populated 0\nfrozen 0\n");
    let reply = guest.capture("r1", 1);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["proof"], "frozen");
    assert_eq!(reply["exit"], 0);
    guest.accept(&reply, None, "r1");
    let next = guest.exec("r2", json!({}), "true");
    assert!(next.started(), "{}", next.frame);
    assert!(!guest.home.join("state/freeze.json").exists());
    assert_eq!(guest.durable(), guest.model);
}

#[test]
fn abandons_a_frame_nobody_reads_and_keeps_the_seal() {
    let mut guest = Guest::new("blocked");
    guest.hydrate(&[]);
    let request = guest.request("r1", json!({}));
    // Once the program runs, the test fills its stderr pipe, whatever the
    // pipe's capacity, and nobody reads it until the supervisor exits.
    let (reader, writer) = std::io::pipe().unwrap();
    let running = guest.base.join("running");
    let filled = guest.base.join("filled");
    let script = format!(
        "echo a > a; touch '{}'; for _ in $(seq 2000); do [ -e '{}' ] && break; sleep 0.01; done",
        running.display(),
        filled.display(),
    );
    let mut child = guest
        .exec_command(&request, &script)
        .stdout(Stdio::null())
        .stderr(Stdio::from(writer.try_clone().unwrap()))
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !running.exists() {
        assert!(Instant::now() < deadline, "the program did not start");
        std::thread::sleep(Duration::from_millis(10));
    }
    let flags = fcntl_getfl(&writer).unwrap();
    fcntl_setfl(&writer, flags | OFlags::NONBLOCK).unwrap();
    while rustix::io::write(&writer, &[0; 512]).is_ok() {}
    fcntl_setfl(&writer, flags).unwrap();
    drop(writer);
    fs::write(&filled, "").unwrap();
    let started = std::time::Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the supervisor waited on its frame"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(status.success());
    drop(reader);
    let reply = guest.capture("r1", 1);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["exit"], 0);
}

fn files_left(dir: &Path, prefix: &str) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
        .filter(|name| name.starts_with(prefix))
        .collect()
}

fn mode_of(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
}

#[test]
fn keeps_a_folder_mode_when_a_patch_adds_two_files_to_it() {
    let mut guest = Guest::new("parent-mode");
    guest.hydrate(&[("d", Node::Directory)]);
    let folder = guest.replica.join("d");
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o500)).unwrap();
    let patch = guest.patch(&[
        ("d/a", Node::File(b"a".to_vec())),
        ("d/b", Node::File(b"b".to_vec())),
    ]);
    guest.head += 1;
    let outcome = guest.exec("r1", json!({"patch": patch}), "true");
    let mode = mode_of(&folder);
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(outcome.started(), "{}", outcome.frame);
    assert_eq!(mode, 0o500);
}

#[test]
fn hydrates_a_closed_folder_that_holds_a_file() {
    let guest = Guest::new("closed-folder");
    let control = guest.control_record(msync::Purpose::Hydrate, None, 1);
    let mut bytes = Vec::new();
    let mut encoder = msync::Encoder::new(&control, &mut bytes).unwrap();
    let entries = [
        msync::Entry::Directory(msync::Directory {
            path: "d".into(),
            mode: 0o000,
            mtime_ns: 1_000_000_000,
        }),
        msync::Entry::File(msync::File {
            path: "d/a".into(),
            mode: 0o644,
            mtime_ns: 1_000_000_000,
            size: 1,
            sha256: msync::Digest::of(b"a"),
        }),
    ];
    for entry in &entries {
        encoder.entry(entry, &mut bytes).unwrap();
        if let msync::Entry::File(_) = entry {
            encoder.body(b"a").unwrap();
            bytes.extend_from_slice(b"a");
        }
    }
    encoder.finish(&mut bytes).unwrap();
    let xfer = guest.publish("hydrate1", &bytes);
    guest.ok(json!({
        "op": "hydrate", "root": "work", "path": guest.replica.to_string_lossy(),
        "incarnation": INCARNATION, "revision": 1, "archive": xfer,
    }));
    let folder = guest.replica.join("d");
    let mode = mode_of(&folder);
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(mode, 0o000);
}

/// Linux only: macOS refuses a name that is not UTF-8.
#[test]
#[cfg(target_os = "linux")]
fn refuses_a_patch_that_must_remove_a_name_it_cannot_record() {
    use std::os::unix::ffi::OsStrExt;
    let mut guest = Guest::new("raw-name");
    guest.hydrate(&[("d", Node::Directory)]);
    let raw = guest
        .replica
        .join("d")
        .join(std::ffi::OsStr::from_bytes(b"\xff"));
    fs::write(&raw, "x").unwrap();
    let patch = guest.patch(&[("d", Node::File(b"f".to_vec()))]);
    guest.head += 1;
    let outcome = guest.exec("r1", json!({"patch": patch}), "true");
    assert!(!outcome.started(), "{}", outcome.frame);
    assert_eq!(outcome.error(), "archive", "{}", outcome.frame);
    assert_eq!(guest.root_state()["pending"], Value::Null);
    assert!(raw.exists());
}

#[test]
fn applies_a_patch_that_creates_the_working_folder() {
    let mut guest = Guest::new("patch");
    guest.hydrate(&[]);
    let patch = guest.patch(&[
        ("sub", Node::Directory),
        ("sub/empty", Node::File(Vec::new())),
        ("sub/f", Node::File(b"patched\n".to_vec())),
    ]);
    guest.head += 1;
    let cwd = guest.replica.join("sub");
    let outcome = guest.exec(
        "r1",
        json!({"patch": patch, "cwd": cwd.to_string_lossy()}),
        "cat f",
    );
    assert_eq!(
        outcome.status,
        0,
        "{}",
        String::from_utf8_lossy(&outcome.stderr)
    );
    assert!(String::from_utf8_lossy(&outcome.stdout).starts_with("patched\n"));
    assert_eq!(fs::read(cwd.join("empty")).unwrap(), b"");
    assert_eq!(outcome.frame["sealed"]["noop"], true);
}

#[test]
fn replays_a_patch_after_a_crash_at_each_step() {
    for point in [
        "pending_recorded",
        "plan_saved",
        "applied",
        "apply_committed",
        "armed",
    ] {
        let mut guest = Guest::new(&format!("crash-apply-{point}"));
        guest.hydrate(&[("old", Node::File(b"old".to_vec()))]);
        let patch = guest.patch(&[
            ("dir", Node::Directory),
            ("dir/new", Node::File(b"new".to_vec())),
        ]);
        guest.head += 1;
        let request = guest.request("r1", json!({"patch": patch}));
        let crashed = guest
            .exec_command(&request, "touch ran")
            .env("MIRAGE_SYNC_FAIL", point)
            .output()
            .unwrap();
        assert!(!crashed.status.success(), "{point}");
        assert!(!guest.replica.join("ran").exists(), "{point}");

        let replay = if point == "armed" {
            let sealed = guest.capture("r1", 2);
            assert_eq!(sealed["ok"], true, "{point}: {sealed}");
            guest.exec(
                "r2",
                json!({"ack": {"attempt": "r1", "sha256": sealed["archive"]["sha256"], "revision": 2}}),
                "cat dir/new",
            )
        } else {
            guest.exec("r1", json!({"patch": patch}), "cat dir/new")
        };
        assert!(replay.started(), "{point}: {}", replay.frame);
        assert!(replay.stdout.starts_with(b"new"), "{point}");
        assert_eq!(
            fs::read(guest.replica.join("old")).unwrap(),
            b"old",
            "{point}"
        );
        assert!(
            files_left(&guest.home.join("state"), "patch-").is_empty(),
            "{point}"
        );
    }
}

#[test]
fn recovers_a_seal_after_a_crash_at_each_step() {
    for point in ["closed", "before_seal", "sealed", "framed"] {
        let mut guest = Guest::new(&format!("crash-seal-{point}"));
        guest.hydrate(&[]);
        let request = guest.request("r1", json!({}));
        let output = guest
            .exec_command(&request, "echo kept > kept")
            .env("MIRAGE_SYNC_FAIL", point)
            .output()
            .unwrap();
        assert!(!output.status.success(), "{point}");

        guest.ok(json!({"op": "close_admission", "generation": 1}));
        let reply = guest.capture("r1", 1);
        assert_eq!(reply["ok"], true, "{point}: {reply}");
        let expected_exit = if matches!(point, "sealed" | "framed") {
            json!(0)
        } else {
            Value::Null
        };
        assert_eq!(reply["exit"], expected_exit, "{point}");
        guest.accept(&reply, None, "r1");
        let next = guest.exec("r2", json!({}), "true");
        assert!(next.started(), "{point}: {}", next.frame);
        assert!(guest.model.0.contains_key("kept"), "{point}");
        assert_eq!(guest.durable(), guest.model, "{point}");
        assert!(
            files_left(&guest.home.join("state"), "run-r1").is_empty(),
            "{point}"
        );
    }
}

#[test]
fn replays_an_ack_after_a_crash() {
    let mut guest = Guest::new("crash-ack");
    guest.hydrate(&[]);
    let first = guest.exec("r1", json!({}), "echo a > a");
    let archive = guest
        .home
        .join("transfers")
        .join(first.frame["sealed"]["archive"]["id"].as_str().unwrap());
    assert!(archive.exists());
    let request = guest.request("r2", json!({}));
    let crashed = guest
        .exec_command(&request, "touch ran")
        .env("MIRAGE_SYNC_FAIL", "acked")
        .output()
        .unwrap();
    assert!(!crashed.status.success());
    assert!(archive.exists(), "the crash left the settled archive");
    let replay = guest.exec("r2", json!({}), "echo b > b");
    assert!(replay.started(), "{}", replay.frame);
    assert_eq!(paths(&replay.entries()), ["b"]);
    assert!(!archive.exists(), "the replay removed the settled archive");
}

#[test]
fn returns_a_seal_with_more_scratch_entries_than_a_frame_holds() {
    let mut guest = Guest::new("many-scratch");
    guest.hydrate(&[]);
    let made = guest.exec(
        "r1",
        json!({}),
        "for i in $(seq 4000); do mkdir -p package-$i/node_modules; done",
    );
    let sealed = &made.frame["sealed"];
    let kept = sealed["scratch"].as_array().unwrap().len() as u64;
    assert!(kept > 0, "{sealed}");
    assert_eq!(kept + sealed["scratch_omitted"].as_u64().unwrap(), 4000);

    let reply = guest.capture("r1", 1);
    assert_eq!(reply["ok"], true, "{}", reply["error"]);
    assert_eq!(reply["scratch"], sealed["scratch"]);
    assert_eq!(reply["scratch_omitted"], sealed["scratch_omitted"]);
}

#[test]
fn publishes_a_delete_for_a_file_moved_into_an_excluded_folder() {
    let mut guest = Guest::new("move");
    guest.hydrate(&[
        ("src", Node::Directory),
        ("src/a.py", Node::File(b"print(1)\n".to_vec())),
    ]);
    let moved = guest.exec(
        "r1",
        json!({}),
        "mkdir node_modules && mv src/a.py node_modules/a.py",
    );
    assert_eq!(paths(&moved.entries()), ["src", "-src/a.py"]);
    assert_eq!(moved.frame["sealed"]["scratch"], json!(["node_modules"]));
    assert_eq!(moved.frame["sealed"]["excluded"], json!([]));
    let edited = guest.exec("r2", json!({}), "echo 'print(2)' >> node_modules/a.py");
    assert_eq!(edited.frame["sealed"]["noop"], true);
    let renamed = guest.exec("r3", json!({}), "mv node_modules/a.py src/b.py");
    assert_eq!(paths(&renamed.entries()), ["src", "src/b.py"]);
    assert_eq!(guest.durable(), guest.model);

    let mut fresh = Guest::new("move-hydrate");
    let files: Vec<(String, Node)> = guest.model.0.clone().into_iter().collect();
    let borrowed: Vec<(&str, Node)> = files.iter().map(|(p, n)| (p.as_str(), n.clone())).collect();
    fresh.hydrate(&borrowed);
    assert!(!fresh.replica.join("node_modules").exists());
    assert_eq!(fresh.durable(), guest.model);
}

#[test]
fn deletes_and_lists_a_stored_path_the_rules_now_exclude() {
    let mut guest = Guest::new("now-excluded");
    guest.hydrate(&[
        ("vendor", Node::Directory),
        ("vendor/node_modules", Node::Directory),
        ("vendor/node_modules/x.js", Node::File(b"x\n".to_vec())),
        ("app.log", Node::File(b"log\n".to_vec())),
        ("keep.py", Node::File(b"k\n".to_vec())),
    ]);
    let kept =
        json!({"scratch": {"exclude": ["node_modules"], "include": ["vendor/node_modules"]}});
    let quiet = guest.exec("r1", kept.clone(), "true");
    assert_eq!(quiet.frame["sealed"]["noop"], true, "{}", quiet.frame);

    let dropped = guest.exec("r2", json!({}), "true");
    assert_eq!(paths(&dropped.entries()), ["-vendor/node_modules"]);
    assert_eq!(
        dropped.frame["sealed"]["excluded"],
        json!(["vendor/node_modules"])
    );
    assert!(guest.replica.join("vendor/node_modules/x.js").exists());
    assert_eq!(guest.durable(), guest.model);

    let logs = guest.exec(
        "r3",
        json!({"scratch": {"exclude": ["*.log"], "include": []}}),
        "true",
    );
    assert_eq!(
        paths(&logs.entries()),
        [
            "-app.log",
            "vendor/node_modules",
            "vendor/node_modules/x.js"
        ]
    );
    assert_eq!(logs.frame["sealed"]["excluded"], json!(["app.log"]));
    assert_eq!(guest.durable(), guest.model);
}

#[test]
fn follows_the_path_rules_and_reports_scratch() {
    let mut guest = Guest::new("scratch");
    guest.hydrate(&[]);
    let outcome = guest.exec(
        "r1",
        json!({"scratch": {
            "exclude": ["node_modules", "__pycache__", ".venv", "build/*", "*.log"],
            "include": ["build/report.html", "keep.log"],
        }}),
        "mkdir -p node_modules/x build src/__pycache__ .venv env && touch node_modules/x/i.js \
         build/out.o build/report.html src/__pycache__/a.pyc .venv/pyvenv.cfg env/pyvenv.cfg \
         app.log keep.log",
    );
    assert_eq!(
        paths(&outcome.entries()),
        [
            "build",
            "build/report.html",
            "env",
            "env/pyvenv.cfg",
            "keep.log",
            "src",
        ]
    );
    assert_eq!(
        outcome.frame["sealed"]["scratch"],
        json!([
            ".venv",
            "app.log",
            "build/out.o",
            "node_modules",
            "src/__pycache__"
        ])
    );
    assert_eq!(outcome.frame["sealed"]["excluded"], json!([]));
}

#[test]
fn refuses_rules_that_exclude_git() {
    let mut guest = Guest::new("git");
    guest.hydrate(&[]);
    let reply = guest.control(json!({
        "op": "capture", "root": "work", "incarnation": INCARNATION, "epoch": 1,
        "attempt": "c1", "base": 1, "scratch": {"exclude": [".*"], "include": []},
    }));
    assert_eq!(reply["error"]["code"], "bad_request", "{reply}");
    let request = guest.request(
        "r1",
        json!({"scratch": {"exclude": [".git"], "include": []}}),
    );
    let refused = guest.exec_command(&request, "touch ran").output().unwrap();
    assert_eq!(refused.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&refused.stderr).contains("must not exclude .git"));
    assert!(!guest.replica.join("ran").exists());
    let kept = guest.exec(
        "r2",
        json!({"scratch": {"exclude": [".*"], "include": [".git"]}}),
        "mkdir .git && echo ref > .git/HEAD && echo s > .env",
    );
    assert_eq!(paths(&kept.entries()), [".git", ".git/HEAD"]);
    assert_eq!(kept.frame["sealed"]["scratch"], json!([".env"]));
}

#[test]
fn reads_a_same_size_rewrite_whose_mtime_was_put_back() {
    let mut guest = Guest::new("touch-r");
    guest.hydrate(&[]);
    guest.exec("r1", json!({}), "echo aaaa > a.txt && touch -r a.txt ref");
    let rewritten = guest.exec("r2", json!({}), "echo bbbb > a.txt && touch -r ref a.txt");
    assert_eq!(paths(&rewritten.entries()), ["a.txt"]);
    assert_eq!(guest.durable(), guest.model);
}

/// A small deterministic generator for the randomized edit test.
struct Lcg(u64);

impl Lcg {
    fn next(&mut self, below: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % below
    }
}

fn mutate(root: &Path, rng: &mut Lcg) {
    let name = |rng: &mut Lcg| format!("d{}/f{}", rng.next(3), rng.next(8));
    for _ in 0..12 {
        let path = root.join(name(rng));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        match rng.next(7) {
            0 => fs::write(&path, format!("v{}", rng.next(1000))).unwrap(),
            1 if path.exists() => {
                let before = fs::metadata(&path).unwrap();
                let len = before.len() as usize;
                fs::write(&path, vec![b'z'; len]).unwrap();
                let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
                file.set_modified(before.modified().unwrap()).unwrap();
            }
            2 if path.exists() => {
                let mut perms = fs::metadata(&path).unwrap().permissions();
                perms.set_mode(if perms.mode() & 0o100 == 0 {
                    0o755
                } else {
                    0o644
                });
                fs::set_permissions(&path, perms).unwrap();
            }
            3 => {
                let _ = fs::remove_file(&path);
            }
            4 if path.exists() => {
                let to = root.join(name(rng));
                if !to.exists() {
                    fs::rename(&path, &to).unwrap();
                }
            }
            5 if path.exists() => {
                let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
                file.write_all(b"+").unwrap();
            }
            _ => {}
        }
    }
}

#[test]
fn captures_random_edits_exactly() {
    let mut guest = Guest::new("random");
    guest.hydrate(&[]);
    let mut rng = Lcg(7);
    for round in 0..8u64 {
        mutate(&guest.replica, &mut rng);
        let attempt = format!("c{round}");
        let reply = guest.control(json!({
            "op": "capture", "root": "work", "incarnation": INCARNATION,
            "epoch": guest.epoch, "attempt": attempt, "base": guest.head,
            "scratch": {"exclude": [], "include": []},
        }));
        assert_eq!(reply["ok"], true, "round {round}: {reply}");
        guest.accept(&reply, None, &attempt);
        let receipt = guest.receipt.take().unwrap();
        guest.ok(json!({
            "op": "ack", "root": "work", "incarnation": INCARNATION,
            "attempt": receipt["attempt"], "sha256": receipt["sha256"], "revision": receipt["revision"],
        }));
        let mut on_disk = Vec::new();
        let mut stack = vec![String::new()];
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(guest.replica.join(&dir)).unwrap() {
                let entry = entry.unwrap();
                let path = if dir.is_empty() {
                    entry.file_name().to_string_lossy().into_owned()
                } else {
                    format!("{dir}/{}", entry.file_name().to_string_lossy())
                };
                if entry.file_type().unwrap().is_dir() {
                    stack.push(path.clone());
                }
                on_disk.push(path);
            }
        }
        on_disk.sort();
        let modeled: Vec<String> = guest.model.0.keys().cloned().collect();
        assert_eq!(on_disk, modeled, "round {round}");
        assert_eq!(guest.durable(), guest.model, "round {round}");
    }
}

#[test]
fn answers_control_requests_and_refuses_bad_frames() {
    let guest = Guest::new("control");
    let probe = guest.ok(json!({"op": "probe"}));
    assert_eq!(probe["msync"], 1);
    assert_eq!(
        probe["admission"],
        json!({"state": "closed", "generation": 0})
    );
    let bad = guest.control(json!({"op": "probe", "extra": 1}));
    assert_eq!(bad["error"]["code"], "bad_request");
    let opened = guest.ok(json!({"op": "open_admission", "generation": 2}));
    assert_eq!(opened["admission"]["state"], "open");
    let again = guest.ok(json!({"op": "open_admission", "generation": 2}));
    assert_eq!(again["admission"], opened["admission"]);
    let stale = guest.control(json!({"op": "close_admission", "generation": 1}));
    assert_eq!(stale["error"]["code"], "fence");
    guest.ok(json!({"op": "close_admission", "generation": 2}));
    let closed = guest.ok(json!({"op": "close_admission", "generation": 1}));
    assert_eq!(
        closed["admission"],
        json!({"state": "closed", "generation": 2})
    );
    let mut child = Command::new(BIN)
        .arg("sync")
        .arg("once")
        .args(guest.args())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"{\"v\":1,\"id\":\"a\",\"id\":\"b\",\"op\":\"probe\"}\n")
        .unwrap();
    let reply: Value = serde_json::from_slice(&child.wait_with_output().unwrap().stdout).unwrap();
    assert_eq!(reply["error"]["code"], "bad_request");
}

#[test]
fn counts_the_newline_against_the_frame_limit() {
    let guest = Guest::new("frame");
    let send = |content: usize| -> Value {
        let mut line = br#"{"v":1,"id":"a","op":"probe"}"#.to_vec();
        line.resize(content, b' ');
        line.push(b'\n');
        let mut child = Command::new(BIN)
            .arg("sync")
            .arg("once")
            .args(guest.args())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(&line).unwrap();
        serde_json::from_slice(&child.wait_with_output().unwrap().stdout).unwrap()
    };
    assert_eq!(send(65_535)["ok"], true);
    assert_eq!(send(65_536)["error"]["code"], "bad_request");
}

/// Needs cgroup v2 with a writable `MIRAGE_SYNC_CGROUP_TESTS` home, as in
/// a privileged container: a background writer keeps the run group
/// populated, so `post` freezes it, captures, frames, then thaws.
#[test]
#[cfg(target_os = "linux")]
fn freezes_a_background_writer_and_reads_its_shared_mapping() {
    let Some(home) = std::env::var_os("MIRAGE_SYNC_CGROUP_TESTS") else {
        return;
    };
    let owned =
        OwnedCgroup::create(&PathBuf::from(home).join(format!("freezer-{}", std::process::id())));
    let mut guest = Guest::new("freezer");
    guest.cgroup = owned.0.clone();
    guest.cgroup_root = PathBuf::from("/sys/fs/cgroup");
    let run_group = guest.cgroup.join("tag1/run1");
    guest.hydrate(&[("m.bin", Node::File(vec![b'0'; 4096]))]);
    let script = "python3 -c \"
import mmap, os, time
pid = os.fork()
if pid == 0:
    os.setsid()
    f = open('m.bin', 'r+b'); m = mmap.mmap(f.fileno(), 0)
    i = 0
    while True:
        m[0:8] = b'%08d' % i; i += 1
        with open('bg', 'a') as log: log.write('x')
        time.sleep(0.01)
\" </dev/null >/dev/null 2>&1; for _ in $(seq 2000); do [ -s bg ] && break; sleep 0.01; done";
    let first = guest.exec("r1", json!({"group": run_group.to_string_lossy()}), script);
    assert!(first.started(), "{}", first.frame);
    assert!(
        String::from_utf8_lossy(&first.stderr).starts_with("\x1emirage-pid "),
        "the child joined its group: {}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert_eq!(first.frame["sealed"]["proof"], "frozen", "{}", first.frame);
    assert!(
        !first.frame["sealed"]["blockers"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let captured: Vec<String> = paths(&first.entries());
    assert!(captured.contains(&"bg".to_owned()), "{captured:?}");
    assert!(captured.contains(&"m.bin".to_owned()), "{captured:?}");
    // Two more appends to `bg` mean the thawed writer finished at least one
    // whole loop, so `m.bin` holds a counter the first seal never saw.
    let second = guest.exec(
        "r2",
        json!({"group": guest.cgroup.join("tag1/run2").to_string_lossy()}),
        "s=$(stat -c %s bg); for _ in $(seq 500); do \
         [ \"$(stat -c %s bg)\" -ge $((s + 2)) ] && break; sleep 0.01; done",
    );
    assert_eq!(second.frame["sealed"]["proof"], "frozen");
    let captured: Vec<String> = paths(&second.entries());
    assert!(
        captured.contains(&"m.bin".to_owned()),
        "a mapped file is read again: {captured:?}"
    );
    assert!(guest.durable().0.contains_key("bg"));
}

/// A cgroup subtree this test made, whose processes are killed and whose
/// folders are removed when it drops, pass or fail.
#[cfg(target_os = "linux")]
struct OwnedCgroup(PathBuf);

#[cfg(target_os = "linux")]
impl OwnedCgroup {
    fn create(path: &Path) -> Self {
        fs::create_dir(path).unwrap();
        Self(path.to_owned())
    }
}

#[cfg(target_os = "linux")]
impl Drop for OwnedCgroup {
    fn drop(&mut self) {
        let mut folders = vec![self.0.clone()];
        let mut at = 0;
        while at < folders.len() {
            if let Ok(entries) = fs::read_dir(&folders[at]) {
                for entry in entries.flatten() {
                    if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                        folders.push(entry.path());
                    }
                }
            }
            at += 1;
        }
        // Kernels before 5.14 have no `cgroup.kill`; a frozen task still
        // takes SIGKILL.
        if fs::write(self.0.join("cgroup.kill"), "1").is_err() {
            for folder in &folders {
                let procs = fs::read_to_string(folder.join("cgroup.procs")).unwrap_or_default();
                let pids: Vec<&str> = procs.split_whitespace().collect();
                if !pids.is_empty() {
                    let _ = Command::new("kill").arg("-9").args(&pids).status();
                }
            }
        }
        for _ in 0..500 {
            let events = fs::read_to_string(self.0.join("cgroup.events")).unwrap_or_default();
            if events.lines().any(|line| line == "populated 0") {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        for folder in folders.iter().rev() {
            if let Err(error) = fs::remove_dir(folder) {
                eprintln!("cannot remove test cgroup {}: {error}", folder.display());
            }
        }
    }
}
