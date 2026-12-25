mod common;

use common::{ALLOCATED, ALLOCATION_CALLS, LARGEST_REALLOC, LIVE, PEAK};
use mirage_rs::workspace::executor::builtin::{read_counted, read_fields, read_text};
use std::sync::atomic::Ordering;

fn short_record_allocations(config: &[u8], data: &[u8], expected: &[u8]) -> usize {
    let mut stream = mirage_rs::open("rg", config).unwrap();
    stream.begin(b"{}").unwrap();
    let mut out = Vec::new();
    ALLOCATION_CALLS.store(0, Ordering::Relaxed);
    for chunk in data.chunks(16 * 1024) {
        stream.feed(chunk, &mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
    }
    stream.finish(&mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    let calls = ALLOCATION_CALLS.load(Ordering::Relaxed);
    assert_eq!(out, expected);
    assert_eq!(stream.status(), i32::from(expected.is_empty()));
    let mut metadata = Vec::new();
    stream.metadata(&mut metadata);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&metadata).unwrap()["searched"],
        data.len(),
    );
    calls
}

fn filter_memory(kind: &str, config: &[u8], begin: &[u8], chunk: &[u8], bytes: usize) -> usize {
    let mut stream = mirage_rs::open(kind, config).unwrap();
    if !begin.is_empty() {
        stream.begin(begin).unwrap();
    }
    let mut out = Vec::new();
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);
    ALLOCATED.store(0, Ordering::Relaxed);
    ALLOCATION_CALLS.store(0, Ordering::Relaxed);
    for _ in 0..bytes / chunk.len() {
        out.clear();
        stream.feed(chunk, &mut out).unwrap();
        while stream.busy() {
            out.clear();
            stream.drain(&mut out).unwrap();
        }
    }
    out.clear();
    stream.finish(&mut out).unwrap();
    while stream.busy() {
        out.clear();
        stream.drain(&mut out).unwrap();
    }
    let peak = PEAK.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(
        peak < 2 * 1024 * 1024,
        "{kind} retained {peak} live bytes while processing {bytes} input bytes",
    );
    assert_eq!(stream.status(), 0);
    ALLOCATED.load(Ordering::Relaxed)
}

#[test]
fn short_records_bound_allocation_volume_and_live_input() {
    display_allocations();
    read_request_allocations();
    whole_file_reply_is_not_copied();
    giant_record_growth();
    giant_search_record_growth();
    {
        let line = vec![b'x'; 1 << 20];
        ALLOCATED.store(0, Ordering::Relaxed);
        assert_eq!(read_counted(&line, false), (line.len(), false));
        assert_eq!(read_text(&line, false), line);
        assert_eq!(read_fields(&line, b" \t\n", 2, false)[0], line);
        assert!(ALLOCATED.load(Ordering::Relaxed) <= 2 * line.len() + 1024);
    }
    diff_releases_finished_inputs();
    comparison_rows_stay_bounded();
    checksum_lists_stay_bounded();
    giant_record_capacity_is_released();
    grep_context_capacity_is_released();
    suppressed_records_stay_bounded();
    selection_and_sort_windows();
    let records =
        b"alpha,theta,words\nalpha,theta,words\nbeta,theta,words\nbeta,theta,words\n".repeat(128);
    for (kind, config) in [
        ("wc", br#"{"lines":false,"words":true,"bytes":false,"chars":false,"max_line_length":false}"#.as_slice()),
        ("cut", br#"{"options":[["fields","2"],["delimiter",","]]}"#),
        ("uniq", br#"{"count":true,"repeated":false,"unique":false,"typed":[],"ignore_case":true,"all_repeated":null,"group":null,"zero_terminated":false}"#),
    ] {
        filter_memory(kind, config, b"", &records, records.len() * 8);
        let calls = ALLOCATION_CALLS.load(Ordering::Relaxed);
        assert!(calls < 100, "{kind}: {calls} allocations for 4096 records");
    }
    for bytes in [4 * 1024 * 1024, 64 * 1024 * 1024] {
        // Long records answered word for word, as a seeded source does, and
        // short ones answered with the platform source's surplus words.
        scatter_memory(bytes, 4096, false);
        scatter_memory(bytes, 16, true);
    }
    shuffle_plan_memory();
    let row = [b"theta,\x80,".as_slice(), &vec![b'x'; 1015], b"\n"].concat();
    let rows = row.repeat(16);
    let unended = vec![255; 16 * 1024];
    for bytes in [4 * 1024 * 1024, 64 * 1024 * 1024] {
        for flag in [
            "count",
            "quiet",
            "files_with_matches",
            "files_without_match",
        ] {
            let config = serde_json::json!({
                "patterns": ["absent"], "syntax": "fixed", "invert": true, flag: true
            });
            filter_memory(
                "grep",
                &serde_json::to_vec(&config).unwrap(),
                br#"{"label":"f"}"#,
                &unended,
                bytes,
            );
        }
        let allocated = filter_memory(
            "rg",
            br#"{"patterns":["theta"],"fixed_string":true,"count_only":true}"#,
            br#"{"binary_mode":"text"}"#,
            &rows,
            bytes,
        );
        assert!(
            allocated < 1024 * 1024,
            "rg allocated {allocated} bytes on {bytes} bytes"
        );
        filter_memory("cat", br#"{"number_lines":true}"#, b"", &rows, bytes);
        filter_memory("cat", br#"{"show_nonprinting":true}"#, b"", &unended, bytes);
        let allocated = filter_memory(
            "grep",
            br#"{"patterns":["theta"],"syntax":"basic","count":true}"#,
            br#"{"label":"f"}"#,
            &rows,
            bytes,
        );
        assert!(
            allocated < rows.len(),
            "grep allocated {allocated} bytes for complete records"
        );
        for mode in ["convert", "quit"] {
            let begin = format!(r#"{{"binary_mode":"{mode}","encoding":"windows-1252"}}"#);
            filter_memory(
                "rg",
                br#"{"patterns":["theta"],"count_only":true}"#,
                begin.as_bytes(),
                &rows,
                bytes,
            );
        }
    }

    for records in [16_384, 131_072] {
        for (config, row, expected) in [
            (
                br#"{"patterns":["z"]}"#.as_slice(),
                b"a\n".as_slice(),
                Vec::new(),
            ),
            (
                br#"{"patterns":["a"],"count_only":true}"#.as_slice(),
                b"a\n".as_slice(),
                format!("{records}\n").into_bytes(),
            ),
            (
                br#"{"patterns":["a"],"count_matches":true}"#.as_slice(),
                b"a\nz\n".as_slice(),
                format!("{records}\n").into_bytes(),
            ),
            // Printed lines, as they stand and behind a line number.
            (
                br#"{"patterns":["a"]}"#.as_slice(),
                b"a\n".as_slice(),
                b"a\n".repeat(records),
            ),
            (
                br#"{"patterns":["[a-c]+,d"],"line_numbers":true}"#.as_slice(),
                b"abc,d\n".as_slice(),
                (1..=records)
                    .flat_map(|number| format!("{number}:abc,d\n").into_bytes())
                    .collect(),
            ),
        ] {
            let data = row.repeat(records);
            let calls = short_record_allocations(config, &data, &expected);
            let chunks = data.len().div_ceil(16 * 1024);
            assert!(
                calls < chunks * 32 + 128,
                "{records} short records used {calls} allocation calls across {chunks} chunks",
            );
        }
    }

    for (config, oversized, short, expected) in [
        (
            br#"{"patterns":["z"],"count_only":true}"#.as_slice(),
            [vec![b'x'; 512 * 1024], b"\n".to_vec()].concat(),
            b"x\n".repeat(32_768),
            Vec::new(),
        ),
        (
            br#"{"patterns":["a"],"count_matches":true}"#.as_slice(),
            [vec![b'a'; 32_768], b"\n".to_vec()].concat(),
            b"a\n".repeat(32_768),
            b"65537\n".to_vec(),
        ),
    ] {
        let mut stream = mirage_rs::open("rg", config).unwrap();
        stream.begin(b"{}").unwrap();
        let mut out = Vec::new();
        stream.feed(b"a\n", &mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let baseline = LIVE.load(Ordering::Relaxed);
        for phase in [&oversized, &short] {
            for chunk in phase.chunks(16 * 1024) {
                stream.feed(chunk, &mut out).unwrap();
                while stream.busy() {
                    stream.drain(&mut out).unwrap();
                }
            }
            let retained = LIVE.load(Ordering::Relaxed).saturating_sub(baseline);
            assert!(
                retained < 96 * 1024 * 8,
                "discarded oversized record retained {retained} bytes after {} input bytes for {}",
                phase.len(),
                String::from_utf8_lossy(config),
            );
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert_eq!(out, expected);
    }

    let data = b"a\n".repeat(32768);
    let mut stream = mirage_rs::open("rg", br#"{"patterns":["z"]}"#).unwrap();
    stream.begin(b"{}").unwrap();
    let mut out = Vec::new();
    ALLOCATED.store(0, Ordering::Relaxed);
    stream.feed(&data, &mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    stream.finish(&mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    let allocated = ALLOCATED.load(Ordering::Relaxed);
    assert!(out.is_empty());
    assert_eq!(stream.status(), 1);
    let mut metadata = Vec::new();
    stream.metadata(&mut metadata);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&metadata).unwrap()["searched"],
        data.len()
    );
    assert!(
        allocated < data.len() * 128,
        "short records allocated {allocated} bytes for {} input bytes",
        data.len()
    );

    const CHUNK: usize = 64 * 1024;
    let records = CHUNK * 8;
    let data = [b"x".to_vec(), b"a\n".repeat(records)].concat();
    let mut stream = mirage_rs::open(
        "rg",
        br#"{"patterns":["a"],"count_only":true,"stats":true}"#,
    )
    .unwrap();
    stream.begin(b"{}").unwrap();
    let mut out = Vec::new();
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);
    for chunk in data.chunks(CHUNK) {
        stream.feed(chunk, &mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
    }
    stream.finish(&mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    let peak = PEAK.load(Ordering::Relaxed).saturating_sub(baseline);
    assert_eq!(out, format!("{records}\n").as_bytes());
    assert_eq!(stream.status(), 0);
    let mut metadata = Vec::new();
    stream.metadata(&mut metadata);
    let metadata: serde_json::Value = serde_json::from_slice(&metadata).unwrap();
    assert_eq!(metadata["searched"], data.len());
    assert_eq!(metadata["matches"], records);
    assert_eq!(metadata["matched_lines"], records);
    assert!(
        peak < CHUNK * 8,
        "unaligned records retained {peak} live bytes for {} input bytes",
        data.len(),
    );

    const RECORD: usize = 70_000;
    let data = [vec![b'a'; RECORD], b"\r\nx\r\n".to_vec()].concat();
    let mut stream = mirage_rs::open(
        "rg",
        br#"{"patterns":["\\r"],"multiline":true,"crlf":true,"count_only":true}"#,
    )
    .unwrap();
    stream.begin(b"{}").unwrap();
    let mut out = Vec::new();
    LARGEST_REALLOC.store(0, Ordering::Relaxed);
    stream.feed(&data, &mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    stream.finish(&mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    let largest = LARGEST_REALLOC.load(Ordering::Relaxed);
    assert_eq!(out, b"2\r\n");
    assert_eq!(stream.status(), 0);
    assert!(
        largest < RECORD,
        "CRLF record selection reallocated {largest} bytes for a {RECORD}-byte record",
    );
}

fn display_allocations() {
    let config = br#"{"tabs":[],"initial_only":false}"#;
    let tabs = vec![b'\t'; 16 * 1024];
    filter_memory("expand", config, b"", &tabs, 4 * 1024 * 1024);

    let chunk = vec![b'x'; 16 * 1024];
    let mut stream = mirage_rs::open("strings", br#"{"min_len":"4194305"}"#).unwrap();
    let baseline = LIVE.load(Ordering::Relaxed);
    let mut out = Vec::new();
    for _ in 0..256 {
        stream.feed(&chunk, &mut out).unwrap();
    }
    stream.feed(b"\0", &mut out).unwrap();
    let live = LIVE.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(out.is_empty());
    assert!(
        live < 512 * 1024,
        "strings kept {live} bytes after a short run"
    );

    let input: Vec<u8> = (0..=255).cycle().take(16 * 1024).collect();
    let config = br#"{"options":[["no_squeezing",true],["one_byte_char",true],["format","16/1 \"%3_u \""]],"operands":[],"stdin_name":"hexdump"}"#;
    let mut stream = mirage_rs::open("hexdump", config).unwrap();
    stream.request(&mut out).unwrap();
    stream.respond(b"{}", &input, &mut out).unwrap();
    ALLOCATION_CALLS.store(0, Ordering::Relaxed);
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    let calls = ALLOCATION_CALLS.load(Ordering::Relaxed);
    assert!(out.len() >= input.len() * 6);
    assert!(calls < 100, "hexdump made {calls} allocations for 16 KiB");
}

fn read_request_allocations() {
    let mut stream = mirage_rs::open("sed", br#"{"pieces":[{"text":"d"}]}"#).unwrap();
    let mut out = Vec::new();
    let mut payload = Vec::new();
    for _ in 0..128 {
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let before = ALLOCATION_CALLS.load(Ordering::Relaxed);
        let header = stream.request(&mut payload).unwrap();
        let calls = ALLOCATION_CALLS.load(Ordering::Relaxed) - before;
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&header).unwrap()["op"],
            "read"
        );
        assert!(calls <= 1, "read header used {calls} allocations");
        stream.respond(b"{}", b"x\n", &mut out).unwrap();
    }
}

fn whole_file_reply_is_not_copied() {
    let mut stream = mirage_rs::open("patch", b"{}").unwrap();
    let mut out = Vec::new();
    stream.drain(&mut out).unwrap();
    let header = stream.request(&mut out).unwrap();
    let read: serde_json::Value = serde_json::from_slice(&header).unwrap();
    assert_eq!(read["least"], u64::MAX);
    // A single invalid line requires no other file-sized allocations.
    let data = vec![b'x'; 1 << 20];
    ALLOCATED.store(0, Ordering::Relaxed);
    stream
        .respond_owned(br#"{"end":true}"#, data, &mut out)
        .unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    let allocated = ALLOCATED.load(Ordering::Relaxed);
    assert_eq!(stream.status(), 2);
    assert!(
        allocated < 64 * 1024,
        "whole read allocated {allocated} bytes"
    );
}

fn giant_record_growth() {
    let mut stream = mirage_rs::open("sed", br#"{"pieces":[{"text":"="}],"quiet":true}"#).unwrap();
    let mut out = Vec::new();
    let mut payload = Vec::new();
    let chunk = vec![b'x'; 16 * 1024];
    LARGEST_REALLOC.store(0, Ordering::Relaxed);
    for _ in 0..512 {
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        stream.request(&mut payload).unwrap();
        stream.respond(b"{}", &chunk, &mut out).unwrap();
    }
    let largest = LARGEST_REALLOC.load(Ordering::Relaxed);
    if cfg!(target_os = "macos") {
        assert!(largest <= 4 << 20, "record reallocated {largest} bytes");
    }
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    stream.request(&mut payload).unwrap();
    stream.respond(br#"{"end":true}"#, b"", &mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    stream.finish(&mut out).unwrap();
    assert_eq!(out, b"1\n");
    assert_eq!(stream.status(), 0);
}

fn giant_search_record_growth() {
    let chunk = vec![b'x'; 16 * 1024];
    for (kind, config, begin) in [
        (
            "grep",
            r#"{"patterns":["missing"],"syntax":"basic"}"#,
            r#"{"label":"f"}"#,
        ),
        (
            "rg",
            r#"{"patterns":["missing"]}"#,
            r#"{"name":"f","binary_mode":"quit"}"#,
        ),
    ] {
        let mut stream = mirage_rs::open(kind, config.as_bytes()).unwrap();
        stream.begin(begin.as_bytes()).unwrap();
        let mut out = Vec::new();
        LARGEST_REALLOC.store(0, Ordering::Relaxed);
        for _ in 0..512 {
            stream.feed(&chunk, &mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
        }
        if cfg!(target_os = "macos") {
            let largest = LARGEST_REALLOC.load(Ordering::Relaxed);
            assert!(largest <= 4 << 20, "{kind} reallocated {largest} bytes");
        }
        if kind == "grep" {
            ALLOCATED.store(0, Ordering::Relaxed);
            stream.feed(b"\n", &mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
            let bytes = ALLOCATED.load(Ordering::Relaxed);
            assert!(
                bytes < 1 << 20,
                "terminating the record allocated {bytes} bytes"
            );
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert!(out.is_empty());
        assert_eq!(stream.status(), 1);
    }
}

fn selection_and_sort_windows() {
    let chunk = b"abcdefg\n".repeat(2048);
    for mode in ["last", "except_last", "first", "skip"] {
        let config =
            format!(r#"{{"mode":"{mode}","unit":"records","terminator":10,"count":"10"}}"#);
        let allocated = filter_memory("select", config.as_bytes(), b"", &chunk, 8 << 20);
        assert!(allocated < 128 * 1024, "{mode} allocated {allocated} bytes");
    }

    // Merging 32768 records needs a copy of the left half at most.
    let rows = b"b\na\n".repeat(4096);
    let cfg = br#"{"mode":"sort","compare":{"keys":[],"field_sep":null,"reverse":false,"unique":false,"stable":false},"zero_terminated":false,"run_bytes":8388608}"#;
    filter_memory("sort", cfg, b"", &rows, 4 * rows.len());
    let peak = PEAK
        .load(Ordering::Relaxed)
        .saturating_sub(LIVE.load(Ordering::Relaxed));
    assert!(peak < 1024 * 1024, "sort used {peak} live bytes");
}

fn suppressed_records_stay_bounded() {
    let chunk = b"k x\n".repeat(4096);
    let mut out = Vec::new();
    let mut join = mirage_rs::open(
        "join",
        br#"{"options":[["v","1"]],"operands":["a","b"],"argv":["a","b"]}"#,
    )
    .unwrap();
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);
    let mut remaining = [8; 2];
    while let Some(side) = join.wants() {
        if remaining[side] == 0 {
            join.end_input(side, &mut out).unwrap();
        } else {
            remaining[side] -= 1;
            join.feed_input(side, &chunk, &mut out).unwrap();
        }
    }
    assert!(out.is_empty());
    assert_eq!(remaining, [0, 0]);
    assert!(PEAK.load(Ordering::Relaxed) < baseline + 512 * 1024);

    let gap = [b"x\n".repeat(40_000), b"hit\n".to_vec()].concat();
    for flag in [
        "quiet",
        "files_with_matches",
        "files_without_match",
        "count",
        "only_matching",
    ] {
        let config = serde_json::json!({
            "patterns": ["hit"], "syntax": "fixed", "before": 1000000, "max_count": 1, flag: true
        });
        let config = serde_json::to_vec(&config).unwrap();
        let bytes = filter_memory("grep", &config, br#"{"label":"in"}"#, &gap, gap.len());
        assert!(bytes < 512 * 1024, "grep {flag} allocated {bytes} bytes");
    }
}

fn scatter_memory(bytes: usize, record: usize, surplus: bool) {
    let config = format!(r#"{{"mode":"scatter","separator":10,"size":{bytes}}}"#);
    let mut stream = mirage_rs::open("shuf", config.as_bytes()).unwrap();
    let chunk = [b"x".repeat(record - 1), b"\n".to_vec()]
        .concat()
        .repeat(16 * 1024 / record);
    let mut out = Vec::new();
    let mut payload = Vec::new();
    let mut bucket = 0u64;
    let mut writes = 0;
    let mut written = 0;
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);
    loop {
        while stream.busy() {
            out.clear();
            stream.drain(&mut out).unwrap();
            assert!(out.is_empty());
        }
        payload.clear();
        let Some(request) = stream.request(&mut payload) else {
            break;
        };
        let request: serde_json::Value = serde_json::from_slice(&request).unwrap();
        let data = match request["op"].as_str().unwrap() {
            "read" => chunk.clone(),
            "words" => (0..if surplus {
                (2 * request["count"].as_u64().unwrap()).max(1024)
            } else {
                request["count"].as_u64().unwrap()
            })
                .flat_map(|_| {
                    let next = ((bucket as u32) << 27).to_le_bytes();
                    bucket = (bucket + 1) % 16;
                    next
                })
                .collect(),
            "write" => {
                assert!(payload.len() <= 16 * 1024);
                writes += 1;
                written += payload.len();
                Vec::new()
            }
            _ => unreachable!(),
        };
        stream.respond(b"{}", &data, &mut out).unwrap();
    }
    let peak = PEAK.load(Ordering::Relaxed).saturating_sub(baseline);
    assert_eq!(written, bytes);
    assert_eq!(writes, bytes / (16 * 1024));
    assert!(
        peak < 1024 * 1024,
        "shuf: {peak} live bytes for {bytes} bytes of input"
    );
}

fn shuffle_plan_memory() {
    let record = 17 * 1024 * 1024 + 1usize;
    let config = serde_json::json!({"mode":"records", "separator":10, "size":2*record, "available":2, "need":"1"}).to_string();
    let mut stream = mirage_rs::open("shuf", config.as_bytes()).unwrap();
    let mut spools = std::collections::HashMap::<u64, Vec<u8>>::from([(0, Vec::new())]);
    let mut out = Vec::new();
    let mut payload = Vec::new();
    let mut emitted = 0;
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);
    loop {
        while stream.busy() {
            stream.drain(&mut out).unwrap();
            assert!(out.len() <= 16384);
            emitted += out.len();
            out.clear();
        }
        payload.clear();
        let Some(header) = stream.request(&mut payload) else {
            break;
        };
        let request: serde_json::Value = serde_json::from_slice(&header).unwrap();
        let id = request["spool"].as_u64().unwrap_or(0);
        let response = match request["op"].as_str().unwrap() {
            "words" => vec![0; request["count"].as_u64().unwrap() as usize * 4],
            "write" => {
                let stored = spools.entry(id).or_default();
                if payload.iter().any(|byte| !matches!(*byte, b'x' | b'\n')) {
                    stored.extend_from_slice(&payload);
                }
                Vec::new()
            }
            "close" => {
                spools.remove(&id);
                Vec::new()
            }
            "read" | "gather" => {
                let windows = match request["windows"].as_array() {
                    Some(windows) => windows.iter().map(|w| (&w[0], &w[1])).collect(),
                    None => vec![(&request["offset"], &request["size"])],
                };
                let stored = spools.get(&id).unwrap();
                let mut data = Vec::new();
                for (offset, size) in windows {
                    let offset = offset.as_u64().unwrap() as usize;
                    let size = size.as_u64().unwrap() as usize;
                    if stored.is_empty() {
                        let start = data.len();
                        data.resize(start + size, b'x');
                        let first = record - 1 - offset % record;
                        for at in (first..size).step_by(record) {
                            data[start + at] = b'\n';
                        }
                    } else {
                        data.extend_from_slice(&stored[offset..offset + size]);
                    }
                }
                data
            }
            _ => unreachable!(),
        };
        stream.respond(b"{}", &response, &mut out).unwrap();
        assert!(out.len() <= 16384);
        emitted += out.len();
        out.clear();
    }
    assert_eq!(emitted, record);
    assert!(spools.is_empty());
    let peak = PEAK.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(
        peak < 1024 * 1024,
        "shuf plan: {peak} live bytes for two 17 MiB records"
    );
}

fn comparison_rows_stay_bounded() {
    let bytes = 34 * 1024 * 1024;
    let config = serde_json::json!({"names":["a","b"],"piped":[false,false],"skip":[0,0],"limit":null,"verbose":true,"sizes":[bytes,bytes]});
    let mut stream = mirage_rs::open("cmp", &serde_json::to_vec(&config).unwrap()).unwrap();
    let chunks = [vec![b'a'; 16 * 1024], vec![b'b'; 16 * 1024]];
    let mut read = [0; 2];
    let mut out = Vec::new();
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);
    let mut rows = 0;
    while let Some(side) = stream.wants() {
        out.clear();
        if read[side] < bytes {
            stream.feed_input(side, &chunks[side], &mut out).unwrap();
            read[side] += chunks[side].len();
        } else {
            stream.end_input(side, &mut out).unwrap();
        }
        rows += memchr::memchr_iter(b'\n', &out).count();
        while stream.busy() {
            out.clear();
            stream.drain(&mut out).unwrap();
            assert!(out.len() <= 64 * 1024 + 32);
            rows += memchr::memchr_iter(b'\n', &out).count();
        }
        if read.iter().all(|n| *n >= 16 * 1024) {
            assert!(rows > 0, "cmp must print before EOF");
        }
    }
    assert_eq!(rows, bytes);
    assert_eq!(stream.status(), 1);
    let peak = PEAK.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(peak < 1024 * 1024, "cmp retained {peak} bytes");
}

fn checksum_lists_stay_bounded() {
    let row = format!("{}  file\n", "a".repeat(64));
    let input = row.repeat(200).into_bytes();
    let mut stream =
        mirage_rs::open("digest", br#"{"algorithm":"sha256","check_lines":true}"#).unwrap();
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);
    let mut out = Vec::new();
    let mut records = 0;
    for _ in 0..2500 {
        out.clear();
        stream.feed(&input, &mut out).unwrap();
        records += memchr::memchr_iter(b'\n', &out).count();
        while stream.busy() {
            out.clear();
            stream.drain(&mut out).unwrap();
            records += memchr::memchr_iter(b'\n', &out).count();
        }
    }
    out.clear();
    stream.finish(&mut out).unwrap();
    records += memchr::memchr_iter(b'\n', &out).count();
    assert_eq!(records, 500_000);
    assert!(input.len() * 2500 > 32 * 1024 * 1024);
    let peak = PEAK.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(peak < 1024 * 1024, "checksum parser retained {peak} bytes");
}

fn giant_record_capacity_is_released() {
    let mut stream = mirage_rs::open("uniq", br#"{"count":false,"repeated":false,"unique":false,"ignore_case":false,"zero_terminated":false}"#).unwrap();
    let input = vec![b'x'; 16 * 1024];
    let baseline = LIVE.load(Ordering::Relaxed);
    let mut out = Vec::new();
    for _ in 0..256 {
        stream.feed(&input, &mut out).unwrap();
    }
    stream.feed(b"\na\nb\nc\n", &mut out).unwrap();
    while stream.busy() {
        out.clear();
        stream.drain(&mut out).unwrap();
    }
    drop(out);
    let retained = LIVE.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(
        retained < 512 * 1024,
        "uniq kept {retained} bytes after replacing its giant record"
    );
}

fn grep_context_capacity_is_released() {
    let data = [b"x\n".repeat(262144), b"hit\n".to_vec()].concat();
    filter_memory(
        "grep",
        br#"{"patterns":["hit"],"syntax":"fixed","before":262144}"#,
        br#"{"label":"in"}"#,
        &data,
        data.len(),
    );
    assert!(ALLOCATION_CALLS.load(Ordering::Relaxed) < 100);
    let mut stream = mirage_rs::open(
        "grep",
        br#"{"patterns":["hit"],"syntax":"basic","before":1}"#,
    )
    .unwrap();
    stream.begin(br#"{"label":"in"}"#).unwrap();
    let chunk = vec![b'x'; 16 * 1024];
    let mut out = Vec::new();
    let baseline = LIVE.load(Ordering::Relaxed);
    for _ in 0..256 {
        stream.feed(&chunk, &mut out).unwrap();
    }
    for text in
        std::iter::once(b"\n".as_slice()).chain(std::iter::repeat_n(b"small\n".as_slice(), 100))
    {
        stream.feed(text, &mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
    }
    let retained = LIVE.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(
        retained < 512 * 1024,
        "grep kept {retained} bytes after displacing its giant context line"
    );
    stream.finish(&mut out).unwrap();
    assert!(out.is_empty());
    assert_eq!(stream.status(), 1);
}

fn diff_releases_finished_inputs() {
    let mut stream = mirage_rs::open("diff", br#"{"brief":true}"#).unwrap();
    let chunk = vec![b'x'; 16 * 1024];
    let baseline = LIVE.load(Ordering::Relaxed);
    let mut out = Vec::new();
    for side in 0..2 {
        for _ in 0..2176 {
            stream.feed_input(side, &chunk, &mut out).unwrap();
        }
        stream.end_input(side, &mut out).unwrap();
    }
    stream.finish(&mut out).unwrap();
    while stream.busy() {
        stream.drain(&mut out).unwrap();
    }
    assert_eq!(stream.status(), 0);
    let retained = LIVE.load(Ordering::Relaxed).saturating_sub(baseline);
    assert!(
        retained < 1024 * 1024,
        "diff kept {retained} bytes after completion"
    );
}
