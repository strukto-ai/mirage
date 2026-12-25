//! What `jq` spends per input document, driven the way the hosts drive it:
//! 16 KiB reads answered one at a time and `drain_steps` between them.
//!
//! `cargo bench -p mirage-rs --bench jq_documents -- [FILTER]` prints the
//! best and median time per document. `--write DIR` saves the inputs, so a
//! reference binary can read the same bytes.

use serde_json::json;
use std::time::Instant;

const DOCUMENTS: usize = 100_000;
const CHUNK: usize = 16 * 1024;
const WORDS: [&str; 24] = [
    "customer",
    "billing",
    "rollback",
    "canary",
    "staging",
    "deploy",
    "kubectl",
    "invoice",
    "refund",
    "latency",
    "queue",
    "retry",
    "timeout",
    "schema",
    "migration",
    "index",
    "shard",
    "tenant",
    "quota",
    "review",
    "design",
    "meeting",
    "notes",
    "summary",
];

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn word(&mut self) -> &'static str {
        WORDS[(self.next() % WORDS.len() as u64) as usize]
    }

    fn percent(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64 * 100.0
    }
}

/// Five-field event objects, one a line, or the elements of one array.
fn events(separator: &str) -> String {
    let mut random = Random(0x9E37_79B9_7F4A_7C15);
    let mut text = String::new();
    for id in 0..DOCUMENTS {
        if id > 0 {
            text.push_str(separator);
        }
        text.push_str(&format!(
            "{{\"id\": {id}, \"user\": \"u{}\", \"kind\": \"{}\", \"ms\": {}, \"tags\": [\"{}\", \"{}\", \"{}\"]}}",
            id % 500,
            random.word(),
            random.percent(),
            random.word(),
            random.word(),
            random.word(),
        ));
    }
    text
}

/// The bytes written, their FNV-1a hash and the exit status.
#[derive(Clone, Copy)]
struct Ran {
    written: usize,
    hash: u64,
    status: i32,
}

impl Ran {
    fn begin() -> Self {
        Self {
            written: 0,
            hash: 0xcbf2_9ce4_8422_2325,
            status: 0,
        }
    }

    fn wrote(&mut self, bytes: &[u8]) {
        self.written += bytes.len();
        for byte in bytes {
            self.hash = (self.hash ^ u64::from(*byte)).wrapping_mul(0x100_0000_01b3);
        }
    }
}

/// Run one invocation over `input`; `check` also hashes what it writes,
/// which the timed rounds leave out.
fn run(config: &str, input: &[u8], check: bool) -> Ran {
    let mut stream = mirage_rs::open("jq", config.as_bytes()).unwrap();
    let mut chunks = input.chunks(CHUNK);
    let mut out = Vec::new();
    let mut ran = Ran::begin();
    loop {
        while stream.busy() {
            mirage_rs::drain_steps(&mut *stream, &mut out).unwrap();
            if check {
                ran.wrote(&out);
            }
            out.clear();
        }
        if stream.request(&mut Vec::new()).is_none() {
            break;
        }
        match chunks.next() {
            Some(chunk) => stream.respond(br#"{"kind":"data"}"#, chunk, &mut out),
            None => stream.respond(br#"{"kind":"end"}"#, b"", &mut out),
        }
        .unwrap();
    }
    let mut stderr = Vec::new();
    stream.take_stderr(&mut stderr);
    assert!(stderr.is_empty(), "{}", String::from_utf8_lossy(&stderr));
    ran.status = stream.status();
    ran
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let lines = events("\n") + "\n";
    let array = format!("[{}]\n", events(", "));
    if let Some(at) = args.iter().position(|arg| arg == "--write") {
        let dir = std::path::Path::new(&args[at + 1]);
        std::fs::write(dir.join("events.jsonl"), &lines).unwrap();
        std::fs::write(dir.join("events.json"), &array).unwrap();
        return;
    }
    let rounds = std::env::var("ROUNDS").map_or(5, |rounds| rounds.parse().unwrap());
    let cases = [
        ("parse-only", &lines, json!({"program": "empty"})),
        ("field", &lines, json!({"program": ".user"})),
        (
            "field-raw",
            &lines,
            json!({"program": ".user", "raw_output": true}),
        ),
        ("field-dropped", &lines, json!({"program": ".user | empty"})),
        (
            "select",
            &lines,
            json!({"program": "select(.ms > 99)", "compact": true}),
        ),
        (
            "select-none",
            &lines,
            json!({"program": "select(.ms > 101)", "compact": true}),
        ),
        (
            "identity-compact",
            &lines,
            json!({"program": ".", "compact": true}),
        ),
        ("identity-pretty", &lines, json!({"program": "."})),
        (
            "identity-sorted",
            &lines,
            json!({"program": ".", "sort_keys": true}),
        ),
        ("tags-length", &lines, json!({"program": ".tags | length"})),
        (
            "tsv",
            &lines,
            json!({"program": "[.id, .kind] | @tsv", "raw_output": true}),
        ),
        ("one-array", &array, json!({"program": "map(.ms) | add"})),
    ];
    for (name, input, mut config) in cases {
        if args
            .iter()
            .find(|arg| !arg.starts_with("--"))
            .is_some_and(|filter| !name.contains(filter.as_str()))
        {
            continue;
        }
        config["inputs"] = json!(["events.jsonl"]);
        let config = config.to_string();
        let mut times: Vec<f64> = Vec::new();
        let Ran {
            written,
            hash,
            status,
        } = run(&config, input.as_bytes(), true);
        for _ in 0..rounds {
            let start = Instant::now();
            run(&config, input.as_bytes(), false);
            times.push(start.elapsed().as_secs_f64() * 1e9 / DOCUMENTS as f64);
        }
        times.sort_by(f64::total_cmp);
        println!(
            "{name}: best {:.0} ns, median {:.0} ns, worst {:.0} ns a document, {written} bytes, hash {hash:016x}, status {status}",
            times[0],
            times[rounds / 2],
            times[rounds - 1],
        );
    }
}
