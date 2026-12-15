//! `serve` and `once`: control requests, one JSON line each on stdin, one
//! reply line each on stdout. A frame is at most [`FRAME_BYTES`]; a longer
//! one is drained and refused. `serve` exits after `idle` seconds with no
//! request.

use std::collections::HashSet;
use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::AsFd;
use std::process::ExitCode;

use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value, json};

use super::failure::{Failure, Result};
use super::guest::Guest;
use super::guest::Paths;
use super::protocol::{CONTROL_VERSION, FRAME_BYTES, is_identifier, json_bytes};
use super::transfer::{Xfer, is_digest};

/// The most an integer field may be: what a JavaScript host keeps exact.
pub const MAX_INT: u64 = msync::MAX_INT;

/// Each operation's required and optional fields.
const OPERATIONS: &[(&str, &[&str], &[&str])] = &[
    ("probe", &[], &[]),
    ("state", &[], &["root", "run"]),
    ("close_admission", &["generation"], &[]),
    ("open_admission", &["generation"], &[]),
    ("freeze", &[], &["timeout_ms"]),
    ("thaw", &[], &[]),
    (
        "hydrate",
        &["root", "path", "incarnation", "revision", "archive"],
        &[],
    ),
    (
        "apply",
        &["root", "incarnation", "base", "revision", "archive"],
        &[],
    ),
    (
        "capture",
        &["root", "incarnation", "epoch", "attempt", "base", "scratch"],
        &[],
    ),
    (
        "ack",
        &["root", "incarnation", "attempt", "sha256", "revision"],
        &[],
    ),
    (
        "discard_attempt",
        &["root", "incarnation", "attempt", "sha256"],
        &[],
    ),
    ("drop_root", &["root", "incarnation"], &[]),
    ("drop_transfer", &["id"], &[]),
];

/// A JSON document parsed with no duplicate keys and no non-finite
/// numbers.
pub struct Strict(pub Value);

impl<'de> serde::Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(Strict)
    }
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Value;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("JSON")
    }

    fn visit_bool<E>(self, value: bool) -> std::result::Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> std::result::Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> std::result::Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> std::result::Result<Value, E> {
        Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| E::custom("non-finite number"))
    }

    fn visit_str<E>(self, value: &str) -> std::result::Result<Value, E> {
        Ok(Value::String(value.to_owned()))
    }

    fn visit_string<E>(self, value: String) -> std::result::Result<Value, E> {
        Ok(Value::String(value))
    }

    fn visit_unit<E>(self) -> std::result::Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Value, A::Error> {
        let mut out = Vec::new();
        while let Some(Strict(item)) = seq.next_element()? {
            out.push(item);
        }
        Ok(Value::Array(out))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Value, A::Error> {
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            let Strict(value) = map.next_value()?;
            if out.insert(key, value).is_some() {
                return Err(de::Error::custom("duplicate key"));
            }
        }
        Ok(Value::Object(out))
    }
}

/// Parses `raw` as one strict JSON object.
pub fn parse_object(raw: &[u8]) -> Result<Map<String, Value>> {
    match serde_json::from_slice::<Strict>(raw) {
        Ok(Strict(Value::Object(object))) => Ok(object),
        _ => Err(Failure::new("bad_request", "Invalid control JSON")),
    }
}

/// `value` as an integer in `low..=high`.
pub fn integer(value: &Value, low: u64, high: u64) -> Option<u64> {
    value.as_u64().filter(|n| (low..=high).contains(n))
}

fn is_incarnation(text: &str) -> bool {
    text.len() == 32 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The fields one request reads, each checked against its shape.
pub struct Fields(Map<String, Value>);

impl Fields {
    /// Keeps only `required` and `optional` keys besides the envelope,
    /// and checks every value whose key it knows.
    pub fn check(
        request: &Map<String, Value>,
        required: &[&str],
        optional: &[&str],
        envelope: &[&str],
    ) -> Result<Self> {
        let keys: HashSet<&str> = request.keys().map(String::as_str).collect();
        let missing = required.iter().any(|key| !keys.contains(key));
        let unexpected = keys.iter().any(|key| {
            !required.contains(key) && !optional.contains(key) && !envelope.contains(key)
        });
        if missing || unexpected {
            return Err(Failure::new(
                "bad_request",
                "Unexpected or missing operation fields",
            ));
        }
        for (key, value) in request {
            let valid = match key.as_str() {
                "root" | "attempt" | "run" | "id" | "nonce" => {
                    value.as_str().is_some_and(is_identifier)
                }
                "incarnation" => value.as_str().is_some_and(is_incarnation),
                "sha256" => value.as_str().is_some_and(is_digest),
                "generation" => integer(value, 1, MAX_INT).is_some(),
                "timeout_ms" | "freeze_ms" => integer(value, 0, 30_000).is_some(),
                "revision" | "base" | "epoch" | "head" | "v" => {
                    integer(value, 0, MAX_INT).is_some()
                }
                "path" | "cwd" => value.as_str().is_some(),
                _ => true,
            };
            if !valid {
                return Err(Failure::new("bad_request", format!("Invalid {key}")));
            }
        }
        if let Some(archive) = request.get("archive") {
            Xfer::parse(archive)?;
        }
        Ok(Self(request.clone()))
    }

    /// The string at `key`, which `check` required and validated.
    pub fn str(&self, key: &str) -> Result<&str> {
        self.0
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| Failure::new("bad_request", format!("Invalid {key}")))
    }

    pub fn u64(&self, key: &str) -> u64 {
        self.0.get(key).and_then(Value::as_u64).unwrap_or(0)
    }

    pub fn opt_u64(&self, key: &str) -> Option<u64> {
        self.0.get(key).and_then(Value::as_u64)
    }

    pub fn value(&self, key: &str) -> Option<&Value> {
        self.0.get(key)
    }

    pub fn xfer(&self, key: &str) -> Result<Xfer> {
        Xfer::parse(self.0.get(key).unwrap_or(&Value::Null))
    }
}

fn dispatch(guest: &Guest, request: &Map<String, Value>) -> Result<Value> {
    let op = request.get("op").and_then(Value::as_str).unwrap_or("");
    let Some((_, required, optional)) = OPERATIONS.iter().find(|(name, ..)| *name == op) else {
        return Err(Failure::new("bad_request", "Unknown operation"));
    };
    let fields = Fields::check(request, required, optional, &["op", "v", "id"])?;
    let _lock = guest.lock()?;
    if matches!(op, "hydrate" | "apply" | "capture") {
        guest.reclaim()?;
    }
    match op {
        "probe" => guest.probe(),
        "state" => guest.state_op(
            fields.value("root").and_then(Value::as_str),
            fields.value("run").and_then(Value::as_str),
        ),
        "close_admission" => guest.close_admission(fields.u64("generation")),
        "open_admission" => guest.open_admission(fields.u64("generation")),
        "freeze" => guest.freeze(fields.opt_u64("timeout_ms").unwrap_or(5_000)),
        "thaw" => guest.thaw(),
        "hydrate" => guest.hydrate(
            fields.str("root")?,
            fields.str("path")?,
            fields.str("incarnation")?,
            fields.u64("revision"),
            &fields.xfer("archive")?,
        ),
        "apply" => guest.apply(
            fields.str("root")?,
            fields.str("incarnation")?,
            fields.u64("base"),
            fields.u64("revision"),
            &fields.xfer("archive")?,
        ),
        "capture" => guest.capture(
            fields.str("root")?,
            fields.str("incarnation")?,
            fields.u64("epoch"),
            fields.str("attempt")?,
            fields.u64("base"),
            fields.value("scratch").unwrap_or(&Value::Null),
        ),
        "ack" => guest.ack(
            fields.str("root")?,
            fields.str("incarnation")?,
            fields.str("attempt")?,
            fields.str("sha256")?,
            fields.u64("revision"),
        ),
        "discard_attempt" => guest.discard_attempt(
            fields.str("root")?,
            fields.str("incarnation")?,
            fields.str("attempt")?,
            fields.str("sha256")?,
        ),
        "drop_root" => guest.drop_root(fields.str("root")?, fields.str("incarnation")?),
        _ => guest.drop_transfer(fields.str("id")?),
    }
}

fn error_reply(id: &Value, failure: &Failure) -> Value {
    json!({"v": CONTROL_VERSION, "id": id, "ok": false, "error": failure.to_json()})
}

/// The reply line to one request frame, newline included.
pub fn respond(guest: &Guest, frame: &[u8]) -> Vec<u8> {
    let mut id = Value::Null;
    let reply = (|| {
        if frame.len() >= FRAME_BYTES {
            return Err(Failure::new(
                "bad_request",
                "Control frame exceeds 65536 bytes",
            ));
        }
        let request = parse_object(frame)?;
        match request.get("id") {
            Some(Value::String(text)) if is_identifier(text) => id = Value::String(text.clone()),
            _ => return Err(Failure::new("bad_request", "Invalid request identifier")),
        }
        match request.get("v").and_then(|v| integer(v, 0, MAX_INT)) {
            None => return Err(Failure::new("bad_request", "Invalid control version")),
            Some(CONTROL_VERSION) => {}
            Some(_) => return Err(Failure::new("version", "Unsupported control version")),
        }
        let result = dispatch(guest, &request)?;
        let mut reply = Map::new();
        reply.insert("v".into(), CONTROL_VERSION.into());
        reply.insert("id".into(), id.clone());
        reply.insert("ok".into(), true.into());
        if let Value::Object(result) = result {
            reply.extend(result);
        }
        Ok(Value::Object(reply))
    })()
    .unwrap_or_else(|failure| error_reply(&id, &failure));
    let mut encoded = json_bytes(&reply);
    if encoded.len() >= FRAME_BYTES {
        encoded = json_bytes(&error_reply(
            &id,
            &Failure::new("limit", "Reply exceeds the control frame"),
        ));
    }
    encoded.push(b'\n');
    encoded
}

enum Frame {
    Line(Vec<u8>),
    Oversized,
    Closed,
    Idle,
}

/// Waits up to `idle` seconds for input on stdin, when nothing is
/// buffered.
fn wait_for_input(reader: &BufReader<impl Read>, idle: Option<f64>) -> io::Result<bool> {
    let Some(idle) = idle else { return Ok(true) };
    if !reader.buffer().is_empty() {
        return Ok(true);
    }
    let stdin = io::stdin();
    let fd = stdin.as_fd();
    let mut fds = [rustix::event::PollFd::new(
        &fd,
        rustix::event::PollFlags::IN,
    )];
    let timeout = rustix::event::Timespec {
        tv_sec: idle.trunc() as i64,
        tv_nsec: (idle.fract() * 1e9) as i64,
    };
    loop {
        match rustix::event::poll(&mut fds, Some(&timeout)) {
            Ok(0) => return Ok(false),
            Ok(_) => return Ok(true),
            Err(rustix::io::Errno::INTR) => continue,
            Err(errno) => return Err(errno.into()),
        }
    }
}

/// Reads one frame of at most [`FRAME_BYTES`], draining a longer one to its
/// newline.
fn read_frame(reader: &mut BufReader<impl Read>, idle: Option<f64>) -> io::Result<Frame> {
    let mut line = Vec::new();
    let mut oversized = false;
    loop {
        if !wait_for_input(reader, idle)? {
            return Ok(Frame::Idle);
        }
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(Frame::Closed);
        }
        let (take, done) = match chunk.iter().position(|&b| b == b'\n') {
            Some(at) => (at + 1, true),
            None => (chunk.len(), false),
        };
        if !oversized {
            line.extend_from_slice(&chunk[..take]);
            if line.len() > FRAME_BYTES {
                oversized = true;
                line.clear();
            }
        }
        reader.consume(take);
        if done {
            if oversized {
                return Ok(Frame::Oversized);
            }
            line.pop();
            return Ok(Frame::Line(line));
        }
    }
}

pub fn run(paths: &Paths, once: bool, idle: f64) -> ExitCode {
    let guest = Guest::new(paths);
    let mut reader = BufReader::new(io::stdin());
    let mut stdout = io::stdout().lock();
    let idle = (!once).then_some(idle);
    loop {
        let reply = match read_frame(&mut reader, idle) {
            Ok(Frame::Line(frame)) => respond(&guest, &frame),
            Ok(Frame::Oversized) => respond(&guest, &vec![b' '; FRAME_BYTES + 1]),
            Ok(Frame::Closed | Frame::Idle) => return ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("mirage-fuse sync: reading stdin failed: {error}");
                return ExitCode::from(1);
            }
        };
        if stdout
            .write_all(&reply)
            .and_then(|()| stdout.flush())
            .is_err()
        {
            return ExitCode::from(1);
        }
        if once {
            return ExitCode::SUCCESS;
        }
    }
}
