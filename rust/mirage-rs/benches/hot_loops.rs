use serde_json::json;
use std::hash::{DefaultHasher, Hasher};
use std::time::Instant;

const PLAIN: &str = "1234567,theta,3.14159,four words in row\n";
const TABBED: &str = "1234567\ttheta\t3.14159\tfour words in row\n";
const ACCENTED: &str = "1234567,th\u{e9}ta,3.14159,quatre mots \u{e0} lire\n";
const WIDE: &str = "1234567,\u{6570}\u{636e}\u{8868},3.14159,\u{56db}\u{4e2a}\u{8bcd}\n";

/// Run `input` through one stream as a host does, handing each piece of
/// output to `take`.
fn stream(
    kind: &str,
    begin: Option<&str>,
    config: &str,
    input: &[u8],
    mut take: impl FnMut(&[u8]),
) {
    let mut s = mirage_rs::open(kind, config.as_bytes()).unwrap();
    let mut out = Vec::new();
    if let Some(begin) = begin {
        s.begin(begin.as_bytes()).unwrap();
    }
    if kind != "seq" {
        for chunk in input.chunks(16384) {
            s.feed(chunk, &mut out).unwrap();
            take(&out);
            out.clear();
            while s.busy() {
                s.drain(&mut out).unwrap();
                take(&out);
                out.clear();
            }
        }
    }
    s.finish(&mut out).unwrap();
    take(&out);
    out.clear();
    while s.busy() {
        s.drain(&mut out).unwrap();
        take(&out);
        out.clear();
    }
}

fn main() {
    let length =
        json!({"lines":false,"words":false,"bytes":false,"chars":false,"max_line_length":true});
    let cases = [
        (
            "wc-w",
            "wc",
            json!({"lines":false,"words":true,"bytes":false,"chars":false,"max_line_length":false}),
        ),
        ("wc-L", "wc", length.clone()),
        ("wc-L-tabs", "wc", length.clone()),
        ("wc-L-accents", "wc", length.clone()),
        ("wc-L-wide", "wc", length),
        (
            "cut-f",
            "cut",
            json!({"options": [["fields", "2"], ["delimiter", ","]]}),
        ),
        ("cut-c", "cut", json!({"options": [["characters", "1-10"]]})),
        (
            "fold",
            "fold",
            json!({"width":20,"spaces":false,"count":"columns"}),
        ),
        (
            "grep-c",
            "grep",
            json!({"patterns":["theta"],"syntax":"basic","utf8":true,"count":true}),
        ),
        (
            "rg-c",
            "rg",
            json!({"patterns":["theta"],"count_only":true}),
        ),
        ("rg-print", "rg", json!({"patterns":["theta"]})),
        ("rg-print-mapped", "rg", json!({"patterns":["theta"]})),
        (
            "rg-print-numbered",
            "rg",
            json!({"patterns":["theta"],"line_numbers":true}),
        ),
        (
            "rg-regex-c",
            "rg",
            json!({"patterns":["[0-9]+,theta,.* in row"],"count_only":true}),
        ),
        (
            "rg-regex",
            "rg",
            json!({"patterns":["[0-9]+,theta,.* in row"]}),
        ),
        (
            "uniq",
            "uniq",
            json!({"count":false,"repeated":false,"unique":false,"typed":[],"ignore_case":false,"all_repeated":null,"group":null,"zero_terminated":false}),
        ),
        (
            "seq",
            "seq",
            json!({"operands":["1000000"],"separator":"\n"}),
        ),
    ];
    for (name, kind, config) in cases {
        if std::env::args()
            .skip(1)
            .find(|arg| !arg.starts_with("--"))
            .is_some_and(|filter| !name.contains(&filter))
        {
            continue;
        }
        let line = match name {
            "wc-L-tabs" => TABBED,
            "wc-L-accents" => ACCENTED,
            "wc-L-wide" => WIDE,
            _ => PLAIN,
        };
        let input = line.repeat(1_000_000).into_bytes();
        let config = config.to_string();
        let begin = match (kind, name) {
            ("rg", "rg-print-numbered") => {
                Some(r#"{"name":"bench","label":"src/bench.txt","binary_mode":"text"}"#)
            }
            // As a line that names one file searches it.
            ("rg", "rg-print-mapped") => {
                Some(r#"{"name":"bench","binary_mode":"convert","origin":"mapped"}"#)
            }
            ("rg", _) => Some(r#"{"name":"bench","binary_mode":"text"}"#),
            ("grep", _) => Some(r#"{"label":"bench"}"#),
            _ => None,
        };
        let mut output = Vec::new();
        stream(kind, begin, &config, &input, |piece| {
            output.extend_from_slice(piece)
        });
        let mut hash = DefaultHasher::new();
        hash.write(&output);
        let mut best = f64::INFINITY;
        for _ in 0..3 {
            let mut total = 0;
            let start = Instant::now();
            stream(kind, begin, &config, &input, |piece| total += piece.len());
            best = best.min(start.elapsed().as_secs_f64() * 1000.);
            assert_eq!(total, output.len());
        }
        println!(
            "{name}: {best:.2} ms, {} bytes, hash {:016x}",
            output.len(),
            hash.finish()
        );
    }
}
