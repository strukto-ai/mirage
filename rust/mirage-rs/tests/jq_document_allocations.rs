//! What `jq` allocates for each document of a stream, once the first ones
//! have warmed its buffers.

mod common;

use common::{ALLOCATED, ALLOCATION_CALLS};
use std::sync::atomic::Ordering;

const CHUNK: usize = 16 * 1024;

fn documents(count: usize) -> String {
    (0..count)
        .map(|id| {
            format!(
                "{{\"id\": {id}, \"user\": \"u{}\", \"kind\": \"billing\", \"ms\": {}.{:03}, \"tags\": [\"queue\", \"retry\", \"index\"]}}\n",
                id % 500,
                id % 100,
                1 + id % 899 * 10 % 899,
            )
        })
        .collect()
}

/// The allocation calls and bytes one invocation makes over `input`.
fn allocations(config: &str, input: &str) -> (usize, usize) {
    let mut out = Vec::with_capacity(1 << 20);
    let calls = ALLOCATION_CALLS.load(Ordering::Relaxed);
    let bytes = ALLOCATED.load(Ordering::Relaxed);
    let mut stream = mirage_rs::open("jq", config.as_bytes()).unwrap();
    let mut chunks = input.as_bytes().chunks(CHUNK);
    loop {
        while stream.busy() {
            mirage_rs::drain_steps(&mut *stream, &mut out).unwrap();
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
    assert_eq!(stream.status(), 0);
    (
        ALLOCATION_CALLS.load(Ordering::Relaxed) - calls,
        ALLOCATED.load(Ordering::Relaxed) - bytes,
    )
}

/// The calls and bytes a further document costs: twice the documents less
/// the first half, which leaves out compiling, after one run that leaves
/// out what the process sets up once.
fn per_document(program: &str, options: serde_json::Value) -> (f64, f64) {
    const COUNT: usize = 1000;
    let mut config = options;
    config["program"] = program.into();
    config["inputs"] = serde_json::json!(["events.jsonl"]);
    let config = config.to_string();
    allocations(&config, &documents(COUNT));
    let (calls, bytes) = allocations(&config, &documents(COUNT));
    let (more_calls, more_bytes) = allocations(&config, &documents(2 * COUNT));
    (
        (more_calls - calls) as f64 / COUNT as f64,
        (more_bytes - bytes) as f64 / COUNT as f64,
    )
}

#[test]
fn a_document_allocates_little_more_than_its_own_values() {
    let compact = || serde_json::json!({ "compact": true });
    let raw = || serde_json::json!({ "raw_output": true });
    for (program, options, most_calls, most_bytes) in [
        ("empty", compact(), 5.0, 400.0),
        (".user", compact(), 5.0, 400.0),
        (".user", raw(), 5.0, 400.0),
        ("select(.ms > 101)", compact(), 6.0, 420.0),
        (".", compact(), 5.0, 400.0),
        (".tags | length", compact(), 5.0, 400.0),
        ("[.id, .kind] | @tsv", raw(), 14.0, 750.0),
    ] {
        let (calls, bytes) = per_document(program, options);
        assert!(
            calls <= most_calls && bytes <= most_bytes,
            "{program}: {calls:.2} calls, {bytes:.0} bytes a document"
        );
    }
}
