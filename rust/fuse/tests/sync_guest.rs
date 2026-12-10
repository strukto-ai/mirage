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
use std::time::Duration;

use base64::Engine as _;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

const BIN: &str = env!("CARGO_BIN_EXE_mirage-fuse");
const INCARNATION: &str = "0123456789abcdef0123456789abcdef";
const NONCE: &str = "n0nce";
const PART_BYTES: usize = 4_194_304;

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

    fn entries(&self) -> Vec<(msync::Entry, Vec<u8>)> {
        decode(self.archive.as_ref().expect("an inline archive")).1
    }
}

fn parse_outcome(output: std::process::Output) -> Outcome {
    let stderr = output.stderr;
    let mark = format!("\n\x1emirage-sync {NONCE} ");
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

/// One guest home, its fake cgroup home, and one replica.
struct Guest {
    home: PathBuf,
    cgroup: PathBuf,
    replica: PathBuf,
    generation: u64,
    head: u64,
    epoch: u64,
    receipt: Option<Value>,
    model: Model,
    env: Vec<(String, String)>,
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
            cgroup,
            replica: base.join("replica"),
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
            path(&self.cgroup),
        ]
    }

    fn control(&self, mut request: Value) -> Value {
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
        let output = child.wait_with_output().unwrap();
        serde_json::from_slice(&output.stdout).unwrap()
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
            "scratch": {"exclude": [], "include": []},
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
                None => {
                    let id = sealed["archive"]["id"].as_str().unwrap();
                    fs::read(self.home.join("transfers").join(id).join("0")).unwrap()
                }
            };
            self.model.apply(&decode(&bytes).1);
            self.head += 1;
        }
        self.receipt = Some(json!({
            "attempt": run, "sha256": sealed["archive"]["sha256"], "revision": self.head,
        }));
        self.epoch += 1;
    }

    fn durable(&self) -> Model {
        Model::read(&self.replica, self.model.0.keys().cloned())
    }
}

#[test]
fn runs_a_command_and_seals_what_it_changed() {
    let mut guest = Guest::new("runs");
    guest.hydrate(&[("a.txt", Node::File(b"a\n".to_vec()))]);
    let outcome = guest.exec("r1", json!({}), "echo hi > b.txt; echo out; exit 3");
    assert_eq!(outcome.status, 3);
    assert!(outcome.started());
    assert_eq!(outcome.frame["exit"], 3);
    assert_eq!(outcome.frame["sealed"]["exit"], 3);
    assert_eq!(outcome.frame["sealed"]["populated"], false);
    assert_eq!(paths(&outcome.entries()), ["b.txt"]);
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
fn replays_a_claimed_run_without_running_it() {
    let mut guest = Guest::new("claim");
    guest.hydrate(&[]);
    let first = guest.exec("r1", json!({}), "echo x >> log");
    assert!(first.started());
    let receipt = guest.receipt.take();
    let replay = guest.exec("r1", json!({}), "echo x >> log");
    assert!(!replay.started());
    assert_eq!(replay.status, 125);
    assert_eq!(replay.frame["claim"], "sealed");
    assert_eq!(replay.frame["exit"], 0);
    assert_eq!(
        fs::read_to_string(guest.replica.join("log")).unwrap(),
        "x\n"
    );

    guest.receipt = receipt;
    guest.head = 2;
    let next = guest.exec("r2", json!({}), "true");
    assert!(next.started(), "{}", next.frame);
    let again = guest.exec("r1", json!({"ack": null}), "echo x >> log");
    assert_eq!(again.frame["claim"], "acknowledged");
    assert_eq!(
        fs::read_to_string(guest.replica.join("log")).unwrap(),
        "x\n"
    );
}

#[test]
fn refuses_a_generation_opened_before() {
    let mut guest = Guest::new("generation");
    guest.hydrate(&[]);
    guest.exec("r1", json!({}), "true");
    let stale = guest.request("r2", json!({}));
    let mut stale = stale;
    stale["generation"] = json!(1);
    let outcome = guest.exec_request(&stale, &["/bin/sh", "-c", "touch ran"]);
    assert!(!outcome.started());
    assert_eq!(outcome.error(), "fence");
    assert_eq!(outcome.status, 125);
    assert!(!guest.replica.join("ran").exists());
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
    assert!(!guest.replica.join("ran").exists());

    let discarded = guest.exec(
        "r3",
        json!({"discard_attempt": {"attempt": "r1", "sha256": sha}}),
        "echo two > two",
    );
    assert!(discarded.started(), "{}", discarded.frame);
    assert_eq!(paths(&discarded.entries()), ["one", "two"]);
}

#[test]
fn refuses_a_run_armed_and_never_sealed_until_the_host_captures_it() {
    let mut guest = Guest::new("unsealed");
    guest.hydrate(&[]);
    let request = guest.request("r1", json!({}));
    let output = Command::new(BIN)
        .arg("sync")
        .arg("exec")
        .args(guest.args())
        .arg("--request")
        .arg(request.to_string())
        .arg("--")
        .args(["/bin/sh", "-c", "echo lost > lost; kill -9 $PPID"])
        .output()
        .unwrap();
    assert_ne!(output.status.code(), Some(0));
    std::thread::sleep(Duration::from_millis(100));

    let refused = guest.exec("r2", json!({}), "touch ran");
    assert_eq!(refused.error(), "unsealed_run");
    assert_eq!(refused.frame["error"]["run"], "r1");

    guest.ok(json!({"op": "close_admission", "generation": 1}));
    let reply = guest.ok(json!({
        "op": "capture", "root": "work", "incarnation": INCARNATION, "epoch": 1,
        "attempt": "r1", "base": 1, "scratch": {"exclude": [], "include": []},
    }));
    assert_eq!(reply["exit"], Value::Null);
    guest.accept(&reply, None, "r1");
    let next = guest.exec("r3", json!({}), "true");
    assert!(next.started(), "{}", next.frame);
    assert_eq!(guest.durable(), guest.model);
    assert!(guest.model.0.contains_key("lost"));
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

fn inline_patch(guest: &Guest, files: &[(&str, Node)]) -> Value {
    let control = guest.control_record(msync::Purpose::Apply, Some(guest.head), guest.head + 1);
    let bytes = archive(&control, files);
    json!({
        "base": guest.head,
        "inline": base64::engine::general_purpose::STANDARD.encode(&bytes),
        "sha256": hex(&Sha256::digest(&bytes)),
    })
}

#[test]
fn applies_a_patch_that_creates_the_working_folder() {
    let mut guest = Guest::new("patch");
    guest.hydrate(&[]);
    let patch = inline_patch(
        &guest,
        &[
            ("sub", Node::Directory),
            ("sub/f", Node::File(b"patched\n".to_vec())),
        ],
    );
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
    assert_eq!(outcome.frame["sealed"]["noop"], true);
}

fn files_left(dir: &Path, prefix: &str) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
        .filter(|name| name.starts_with(prefix))
        .collect()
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
        let patch = inline_patch(
            &guest,
            &[
                ("dir", Node::Directory),
                ("dir/new", Node::File(b"new".to_vec())),
            ],
        );
        guest.head += 1;
        guest.env = vec![("MIRAGE_SYNC_FAIL".into(), point.into())];
        let request = guest.request("r1", json!({"patch": patch}));
        let crashed = Command::new(BIN)
            .arg("sync")
            .arg("exec")
            .args(guest.args())
            .arg("--request")
            .arg(request.to_string())
            .arg("--")
            .args(["/bin/sh", "-c", "touch ran"])
            .env("MIRAGE_SYNC_FAIL", point)
            .output()
            .unwrap();
        assert!(!crashed.status.success(), "{point}");
        assert!(!guest.replica.join("ran").exists(), "{point}");
        guest.env.clear();

        let replay = if point == "armed" {
            guest.ok(json!({
                "op": "capture", "root": "work", "incarnation": INCARNATION, "epoch": 1,
                "attempt": "r1", "base": 2, "scratch": {"exclude": [], "include": []},
            }));
            let state = guest.ok(json!({"op": "state", "root": "work"}));
            let sealed = &state["roots"][0]["sealed"];
            guest.exec(
                "r2",
                json!({"ack": {"attempt": "r1", "sha256": sealed["sha256"], "revision": 2}}),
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
        guest.env = vec![("MIRAGE_SYNC_FAIL".into(), point.into())];
        let request = guest.request("r1", json!({}));
        let output = Command::new(BIN)
            .arg("sync")
            .arg("exec")
            .args(guest.args())
            .arg("--request")
            .arg(request.to_string())
            .arg("--")
            .args(["/bin/sh", "-c", "echo kept > kept"])
            .env("MIRAGE_SYNC_FAIL", point)
            .output()
            .unwrap();
        assert!(!output.status.success(), "{point}");
        guest.env.clear();

        guest.ok(json!({"op": "close_admission", "generation": 1}));
        let reply = guest.ok(json!({
            "op": "capture", "root": "work", "incarnation": INCARNATION, "epoch": 1,
            "attempt": "r1", "base": 1, "scratch": {"exclude": [], "include": []},
        }));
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
    }
}

#[test]
fn replays_an_ack_after_a_crash() {
    let mut guest = Guest::new("crash-ack");
    guest.hydrate(&[]);
    guest.exec("r1", json!({}), "echo a > a");
    guest.env = vec![("MIRAGE_SYNC_FAIL".into(), "acked".into())];
    let request = guest.request("r2", json!({}));
    let crashed = Command::new(BIN)
        .arg("sync")
        .arg("exec")
        .args(guest.args())
        .arg("--request")
        .arg(request.to_string())
        .arg("--")
        .args(["/bin/sh", "-c", "touch ran"])
        .env("MIRAGE_SYNC_FAIL", "acked")
        .output()
        .unwrap();
    assert!(!crashed.status.success());
    guest.env.clear();
    let replay = guest.exec("r2", json!({}), "echo b > b");
    assert!(replay.started(), "{}", replay.frame);
    assert_eq!(paths(&replay.entries()), ["b"]);
}

#[test]
fn keeps_a_durable_file_moved_into_scratch_durable() {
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
    assert_eq!(
        paths(&moved.entries()),
        ["node_modules", "node_modules/a.py", "src", "-src/a.py"]
    );
    let edited = guest.exec("r2", json!({}), "echo 'print(2)' >> node_modules/a.py");
    assert_eq!(paths(&edited.entries()), ["node_modules/a.py"]);
    let sibling = guest.exec("r3", json!({}), "echo x > node_modules/b.py");
    assert_eq!(paths(&sibling.entries()), ["node_modules"]);
    assert_eq!(sibling.frame["sealed"]["scratch"], json!(["node_modules"]));
    assert_eq!(guest.durable(), guest.model);

    let mut fresh = Guest::new("move-hydrate");
    let files: Vec<(String, Node)> = guest.model.0.clone().into_iter().collect();
    let borrowed: Vec<(&str, Node)> = files.iter().map(|(p, n)| (p.as_str(), n.clone())).collect();
    fresh.hydrate(&borrowed);
    assert!(fresh.replica.join("node_modules/a.py").exists());
    assert!(!fresh.replica.join("node_modules/b.py").exists());
    assert_eq!(fresh.durable(), guest.model);
}

#[test]
fn leaves_new_scratch_out_and_reports_it() {
    let mut guest = Guest::new("scratch");
    guest.hydrate(&[]);
    let outcome = guest.exec(
        "r1",
        json!({"scratch": {"exclude": ["build"], "include": ["build/report.html"]}}),
        "mkdir -p node_modules/x build && touch node_modules/x/i.js build/out.o build/report.html \
         && mkdir -p .venv && touch .venv/pyvenv.cfg && echo k > keep",
    );
    assert_eq!(
        paths(&outcome.entries()),
        ["build", "build/report.html", "keep"]
    );
    assert_eq!(
        outcome.frame["sealed"]["scratch"],
        json!([".venv", "build", "node_modules"])
    );
}

#[test]
fn reads_a_same_size_rewrite_whose_mtime_was_put_back() {
    let mut guest = Guest::new("touch-r");
    guest.env = vec![("MIRAGE_SYNC_SHORTCUT".into(), "1".into())];
    guest.hydrate(&[]);
    guest.exec("r1", json!({}), "echo aaaa > a.txt && touch -r a.txt ref");
    std::thread::sleep(Duration::from_millis(1_100));
    guest.exec("r2", json!({}), "true");
    std::thread::sleep(Duration::from_millis(1_100));
    let rewritten = guest.exec("r3", json!({}), "echo bbbb > a.txt && touch -r ref a.txt");
    assert_eq!(paths(&rewritten.entries()), ["a.txt"]);
    assert_eq!(guest.durable(), guest.model);
}

/// A small deterministic generator for the differential test.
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
                let mtime = filetime(&before);
                set_mtime(&path, mtime);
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

fn filetime(meta: &fs::Metadata) -> std::time::SystemTime {
    meta.modified().unwrap()
}

fn set_mtime(path: &Path, time: std::time::SystemTime) {
    let file = fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_modified(time).unwrap();
}

#[test]
fn shortcut_matches_a_full_hash() {
    let mut guest = Guest::new("differential");
    guest.hydrate(&[]);
    let mut rng = Lcg(7);
    let scratch = json!({"exclude": [], "include": []});
    let mut trusted = 0;
    for round in 0..6u64 {
        mutate(&guest.replica, &mut rng);
        if round % 2 == 0 {
            std::thread::sleep(Duration::from_millis(1_100));
        }
        let capture = |guest: &Guest, attempt: &str| {
            guest.ok(json!({
                "op": "capture", "root": "work", "incarnation": INCARNATION,
                "epoch": guest.epoch, "attempt": attempt, "base": guest.head, "scratch": scratch,
            }))
        };
        let read = |guest: &Guest, reply: &Value| {
            let id = reply["archive"]["id"].as_str().unwrap();
            decode(&fs::read(guest.home.join("transfers").join(id).join("0")).unwrap()).1
        };
        guest.env = vec![("MIRAGE_SYNC_SHORTCUT".into(), "1".into())];
        let fast_attempt = format!("s{round}");
        let fast = capture(&guest, &fast_attempt);
        let fast_entries = read(&guest, &fast);
        guest.ok(json!({
            "op": "discard_attempt", "root": "work", "incarnation": INCARNATION,
            "attempt": fast_attempt, "sha256": fast["archive"]["sha256"],
        }));
        guest.env.clear();
        let full_attempt = format!("f{round}");
        let full = capture(&guest, &full_attempt);
        let full_entries = read(&guest, &full);
        assert_eq!(fast_entries, full_entries, "round {round}");
        trusted += full["hashed"].as_u64().unwrap() - fast["hashed"].as_u64().unwrap();
        guest.accept(&full, None, &full_attempt);
        let receipt = guest.receipt.take().unwrap();
        guest.ok(json!({
            "op": "ack", "root": "work", "incarnation": INCARNATION,
            "attempt": receipt["attempt"], "sha256": receipt["sha256"], "revision": receipt["revision"],
        }));
        assert_eq!(guest.durable(), guest.model, "round {round}");
    }
    if cfg!(target_os = "linux") {
        assert!(trusted > 0, "the shortcut never trusted a file");
    }
}

#[test]
fn answers_control_requests_and_refuses_bad_frames() {
    let guest = Guest::new("control");
    let probe = guest.ok(json!({"op": "probe"}));
    assert_eq!(probe["msync"], 1);
    assert_eq!(
        probe["admission"],
        json!({"state": "closed", "generation": 1})
    );
    let bad = guest.control(json!({"op": "probe", "extra": 1}));
    assert_eq!(bad["error"]["code"], "bad_request");
    let opened = guest.ok(json!({"op": "open_admission", "generation": 2}));
    assert_eq!(opened["admission"]["state"], "open");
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

/// Needs cgroup v2 with a writable `MIRAGE_SYNC_CGROUP_TESTS` home, as in
/// a privileged container: a background writer keeps the run group
/// populated, so `post` freezes it, captures, frames, then thaws.
#[test]
#[cfg(target_os = "linux")]
fn freezes_a_background_writer_and_reads_its_shared_mapping() {
    let Some(home) = std::env::var_os("MIRAGE_SYNC_CGROUP_TESTS") else {
        return;
    };
    let mut guest = Guest::new("freezer");
    guest.cgroup = PathBuf::from(home);
    let run_group = guest.cgroup.join("tag1/run1");
    fs::create_dir_all(&run_group).unwrap();
    guest.env = vec![("MIRAGE_SYNC_SHORTCUT".into(), "1".into())];
    guest.hydrate(&[("m.bin", Node::File(vec![b'0'; 4096]))]);
    let join = format!("echo $$ > {}/cgroup.procs", run_group.display());
    let script = format!(
        "{join}; python3 -c \"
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
\"; sleep 0.3"
    );
    let first = guest.exec("r1", json!({}), &script);
    assert!(first.started(), "{}", first.frame);
    assert_eq!(first.frame["sealed"]["populated"], true, "{}", first.frame);
    assert!(!first.frame["sealed"]["blocking"].as_array().unwrap().is_empty());
    let captured: Vec<String> = paths(&first.entries());
    assert!(captured.contains(&"bg".to_owned()), "{captured:?}");
    assert!(captured.contains(&"m.bin".to_owned()), "{captured:?}");
    std::thread::sleep(Duration::from_millis(1_200));
    let second = guest.exec("r2", json!({}), "true");
    assert_eq!(second.frame["sealed"]["populated"], true);
    let captured: Vec<String> = paths(&second.entries());
    assert!(captured.contains(&"m.bin".to_owned()), "a mapped file is read again: {captured:?}");
    assert!(guest.durable().0.contains_key("bg"));
    let pids = fs::read_to_string(run_group.join("cgroup.procs")).unwrap();
    for pid in pids.split_whitespace() {
        let _ = Command::new("kill").arg("-9").arg(pid).status();
    }
}
