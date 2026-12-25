use super::check::{self, Grammar, Line, State};
use crate::run;

fn digest(config: serde_json::Value, chunks: &[&[u8]]) -> Vec<u8> {
    run("digest", &config.to_string(), chunks).0
}

#[test]
fn hashes_known_vectors() {
    let cases = [
        ("md5", "900150983cd24fb0d6963f7d28e17f72"),
        ("sha1", "a9993e364706816aba3e25717850c26c9cd0d89d"),
        (
            "sha224",
            "23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7",
        ),
        (
            "sha256",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        ),
        (
            "sm3",
            "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0",
        ),
    ];
    for (algorithm, expected) in cases {
        let config = serde_json::json!({ "algorithm": algorithm });
        assert_eq!(digest(config, &[b"a", b"bc"]), expected.as_bytes());
    }
}

#[test]
fn sm3_pads_into_a_second_block_and_carries_a_partial_one() {
    let sixteen = b"abcd".repeat(16);
    let config = serde_json::json!({ "algorithm": "sm3" });
    assert_eq!(
        digest(config.clone(), &[&sixteen[..5], &sixteen[5..]]),
        b"debe9ff92275b8a138604889c18e5a4d6fdb70e5387e5765293dcba39c0c5732"
    );
    assert_eq!(
        digest(config, &[b""]),
        b"1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b"
    );
}

/// The sums and CRCs as coreutils 9.7 prints them in debian:stable-slim:
/// `abc`, `hello\n`, nothing, 100000 NULs and `seq 1 20000`.
#[test]
fn sums_and_crcs_match_the_pinned_runs() {
    let zeros = vec![0u8; 100_000];
    let numbers: String = (1..=20000).map(|n| format!("{n}\n")).collect();
    let inputs: [&[u8]; 5] = [b"abc", b"hello\n", b"", &zeros, numbers.as_bytes()];
    let expected = [
        (
            "crc",
            [
                "1219131554 3",
                "3015617425 6",
                "4294967295 0",
                "1260869142 100000",
                "3231941463 108894",
            ],
        ),
        (
            "crc32b",
            [
                "891568578 3",
                "909783072 6",
                "0 0",
                "3557922173 100000",
                "1170430103 108894",
            ],
        ),
        (
            "bsd",
            [
                "16556     1",
                "36979     1",
                "00000     0",
                "00000    98",
                "01918   107",
            ],
        ),
        ("sysv", ["294 1", "542 1", "0 0", "0 196", "52859 213"]),
    ];
    for (algorithm, rows) in expected {
        for (input, row) in inputs.iter().zip(rows) {
            let config = serde_json::json!({ "algorithm": algorithm });
            let half = input.len() / 2;
            let got = digest(config, &[&input[..half], &input[half..]]);
            assert_eq!(String::from_utf8_lossy(&got), row, "{algorithm}");
        }
    }
}

#[test]
fn a_bytes_past_127_counts_as_unsigned() {
    let bytes: Vec<u8> = (0..200u8).map(|n| 255 - n).collect();
    let rows = [
        ("crc", "1205154938 200"),
        ("bsd", "65119     1"),
        ("sysv", "31100 1"),
        ("crc32b", "1341896731 200"),
    ];
    for (algorithm, row) in rows {
        let config = serde_json::json!({ "algorithm": algorithm });
        assert_eq!(digest(config, &[&bytes]), row.as_bytes(), "{algorithm}");
    }
}

#[test]
fn a_digest_writes_hex_base64_or_its_bytes_and_a_sum_its_number() {
    let cases: [(&str, &str, &[u8]); 7] = [
        ("md5", "base64", b"kAFQmDzST7DWlj99KOF/cg=="),
        (
            "md5",
            "raw",
            b"\x90\x01\x50\x98\x3c\xd2\x4f\xb0\xd6\x96\x3f\x7d\x28\xe1\x7f\x72",
        ),
        ("crc", "raw", b"\x48\xaa\x78\xa2"),
        ("crc", "base64", b"1219131554 3"),
        ("crc32b", "raw", b"\x35\x24\x41\xc2"),
        ("bsd", "raw", b"\x40\xac"),
        ("sysv", "raw", b"\x01\x26"),
    ];
    for (algorithm, encoding, expected) in cases {
        let config = serde_json::json!({ "algorithm": algorithm, "encoding": encoding });
        assert_eq!(
            digest(config, &[b"abc"]),
            expected,
            "{algorithm} {encoding}"
        );
    }
    let config = serde_json::json!({"algorithm": "blake2b", "length": "8", "encoding": "base64"});
    assert_eq!(digest(config, &[b"abc"]), b"aw==");
}

#[test]
fn blake2b_takes_its_length_in_bits() {
    let cases = [
        (
            512,
            "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
        ),
        (
            256,
            "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319",
        ),
        (8, "6b"),
    ];
    for (length, expected) in cases {
        let config = serde_json::json!({"algorithm": "blake2b", "length": length.to_string()});
        let chunks: [&[u8]; 3] = [b"a", &[b'b'; 0], b"bc"];
        assert_eq!(digest(config, &chunks), expected.as_bytes());
    }
}

fn opened(config: serde_json::Value) -> Result<String, (String, i32)> {
    crate::open("digest", config.to_string().as_bytes())
        .map(|stream| {
            let mut out = Vec::new();
            stream.metadata(&mut out);
            String::from_utf8(out).expect("json")
        })
        .map_err(|error| (error.message, error.status))
}

#[test]
fn the_length_reads_as_the_option_loop_reads_it() {
    let open = |length: &str| opened(serde_json::json!({"algorithm": "blake2b", "length": length}));
    for (typed, bits) in [
        (" +256", 256),
        ("0", 512),
        ("1024", 512),
        ("99999999999999999999999", 512),
    ] {
        assert_eq!(open(typed), Ok(format!(r#"{{"bits":{bits}}}"#)), "{typed}");
    }
    let refused = |message: &str| Err((message.to_owned(), 1));
    assert_eq!(open("x"), refused("b2sum: invalid length: 'x'"));
    assert_eq!(open("-8"), refused("b2sum: invalid length: '-8'"));
    assert_eq!(
        open("12"),
        refused("b2sum: invalid length: '12'\nb2sum: length is not a multiple of 8")
    );
    let cksum = |length: &str, number_only: bool| {
        opened(serde_json::json!({
            "algorithm": "blake2b",
            "length": length,
            "command": "cksum",
            "number_only": number_only,
        }))
    };
    assert_eq!(
        cksum("12", false),
        refused("cksum: invalid length: '12'\ncksum: length is not a multiple of 8")
    );
    assert!(cksum("12", true).is_ok());
    assert_eq!(cksum("x", true), refused("cksum: invalid length: 'x'"));
}

fn grammar(algorithm: Option<&str>, cksum: bool) -> Grammar {
    Grammar {
        algorithm: algorithm.map(str::to_owned),
        cksum,
    }
}

fn fresh() -> State {
    State {
        reversed: None,
        tag: "CRC".to_owned(),
    }
}

/// What a line reads as: the name it checks, the digest it computes, or
/// "-" for malformed and "" for skipped.
fn verdict(line: &str, grammar: &Grammar, state: &mut State) -> String {
    match check::read(line, grammar, state) {
        Line::Skip => String::new(),
        Line::Malformed => "-".to_owned(),
        Line::Parsed(parsed) => format!("{}|{}|{}", parsed.name, parsed.algorithm, parsed.digest),
    }
}

const MD5: &str = "900150983cd24fb0d6963f7d28e17f72";
const MD5_B64: &str = "kAFQmDzST7DWlj99KOF/cg==";

/// One line at a time in a fresh list, read by md5sum -c, cksum -c and
/// cksum -a md5 -c, against coreutils 9.7: `a` names the file, `-` is an
/// improperly formatted line.
#[test]
fn a_line_reads_as_the_pinned_lists_do() {
    let rows: &[(String, [&str; 3])] = &[
        (format!("MD5(a)= {MD5}"), ["a", "a", "a"]),
        (format!("MD5 (a)={MD5}"), ["a", "a", "a"]),
        (format!("MD5 (a) ={MD5}"), ["a", "a", "a"]),
        (format!("MD5  (a) = {MD5}"), ["-", "a", "a"]),
        (format!("MD5 (a)  = {MD5}"), ["a", "a", "a"]),
        (format!(" MD5 (a) = {MD5}"), ["a", "a", "a"]),
        (format!("MD5 (a) = {MD5} "), ["-", "-", "-"]),
        (format!("MD5 (a) =  {MD5}"), ["a", "a", "a"]),
        (format!("MD5\t(a) = {MD5}"), ["-", "a", "a"]),
        (format!("MD5 (a)\t= {MD5}"), ["a", "a", "a"]),
        (format!("MD5 (a) =\t{MD5}"), ["a", "a", "a"]),
        (format!("MD5(a)={MD5}"), ["a", "a", "a"]),
        (format!("\tMD5 (a) = {MD5}"), ["a", "a", "a"]),
        (format!("MD5 (a) = {MD5_B64}"), ["-", "a", "a"]),
        (format!("MD5 (a) = {}", &MD5_B64[..23]), ["-", "-", "-"]),
        (format!("MD5 (a) = {}", &MD5[..31]), ["-", "-", "-"]),
        (format!("MD5 (a) = {MD5}0"), ["-", "-", "-"]),
        (format!("{MD5} *a"), ["a", "-", "a"]),
        (format!("{MD5}  a"), ["a", "-", "a"]),
        (format!("{MD5} a"), ["a", "-", "a"]),
        (format!("{MD5}\ta"), ["a", "-", "a"]),
        (format!("{MD5}\t a"), ["a", "-", "a"]),
        (format!("{MD5}   a"), [" a", "-", " a"]),
        (format!(" {MD5}  a"), ["a", "-", "a"]),
        (format!("\t{MD5}  a"), ["a", "-", "a"]),
        (format!("{MD5}*a"), ["-", "-", "-"]),
        (format!("{MD5}  a "), ["a ", "-", "a "]),
        (format!("{MD5_B64}  a"), ["-", "-", "a"]),
        (format!("{MD5_B64} a"), ["-", "-", "a"]),
        (format!("{}  a", MD5.to_uppercase()), ["a", "-", "a"]),
        (format!("{}g  a", &MD5[..31]), ["-", "-", "-"]),
        (format!("\\{MD5}  a"), ["a", "-", "a"]),
        (format!("\\{MD5}  a\\\\b"), ["a\\b", "-", "a\\b"]),
        (format!("\\MD5 (a\\\\b) = {MD5}"), ["a\\b", "a\\b", "a\\b"]),
        (format!("\\MD5 (a) = {MD5}"), ["a", "a", "a"]),
        (
            format!("MD5 (a\\\\b) = {MD5}"),
            ["a\\\\b", "a\\\\b", "a\\\\b"],
        ),
        (format!("\\{MD5}  a\\rb"), ["a\rb", "-", "a\rb"]),
        (format!("\\{MD5}  a\\"), ["-", "-", "-"]),
        (format!("\\{MD5}  e\\qf"), ["-", "-", "-"]),
        (
            format!("MD5 (a) = x) = {MD5}"),
            ["a) = x", "a) = x", "a) = x"],
        ),
        (format!("MD5 () = {MD5}"), ["", "", ""]),
        (format!("{MD5}  "), [" ", "-", " "]),
        (format!("MD5 (a) = {MD5}\r"), ["a", "a", "a"]),
        ("  ".to_owned(), ["-", "-", "-"]),
        ("#comment".to_owned(), ["", "", ""]),
        (" #comment".to_owned(), ["-", "-", "-"]),
        ("\\#comment".to_owned(), ["-", "-", "-"]),
        (format!("SHA1 (a) = {MD5}"), ["-", "-", "-"]),
        (format!("CRC (a) = {MD5}"), ["-", "-", "-"]),
        (format!("md5 (a) = {MD5}"), ["-", "-", "-"]),
    ];
    let grammars = [
        grammar(Some("md5"), false),
        grammar(None, true),
        grammar(Some("md5"), true),
    ];
    for (line, want) in rows {
        for (grammar, want) in grammars.iter().zip(want) {
            let got = verdict(line, grammar, &mut fresh());
            let name = got.split('|').next().unwrap_or_default();
            let skipped = line.is_empty() || line.starts_with('#');
            let expected = if skipped { "" } else { want };
            assert_eq!(name, expected, "{line:?}");
        }
    }
}

/// Two untagged lines in one list: the first decides whether names follow
/// one blank (`digest name`) or a mark (`digest  name`, `digest *name`).
#[test]
fn the_first_untagged_line_settles_the_form_of_the_rest() {
    let rows = [
        ([format!("{MD5} a"), format!("{MD5}  a")], ["a", " a"]),
        ([format!("{MD5}  a"), format!("{MD5} a")], ["a", "-"]),
        ([format!("{MD5} *a"), format!("{MD5} a")], ["a", "-"]),
        ([format!("{MD5} a"), format!("MD5 (a) = {MD5}")], ["a", "a"]),
        ([format!("MD5 (a) = {MD5}"), format!("{MD5} a")], ["a", "a"]),
        ([format!("{MD5} a"), format!("{MD5} *a")], ["a", "*a"]),
    ];
    for grammar in [grammar(Some("md5"), false), grammar(Some("md5"), true)] {
        for (lines, want) in &rows {
            let mut state = fresh();
            for (line, want) in lines.iter().zip(want) {
                let got = verdict(line, &grammar, &mut state);
                assert_eq!(got.split('|').next(), Some(*want), "{lines:?}");
            }
        }
    }
}

/// Any tag reads under cksum -c: each names its own digest, BLAKE2b's
/// length rides on its tag, a base64 digest decodes, and a malformed line
/// is reported under the last tag met (CRC before any).
#[test]
fn cksum_takes_any_tag_and_reports_under_the_last() {
    let any = grammar(None, true);
    let mut state = fresh();
    let sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let blake256 = "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319";
    let rows = [
        ("junk".to_owned(), "-", "CRC"),
        (
            format!("SHA256 (a) = {sha256}"),
            &*format!("a|sha256|{sha256}"),
            "SHA256",
        ),
        ("SHA512 (a) = 00".to_owned(), "-", "SHA512"),
        (
            format!("BLAKE2b-256 (a) = {blake256}"),
            &*format!("a|blake2b-256|{blake256}"),
            "BLAKE2b",
        ),
        (
            "BLAKE2b-256 (a) = vd2BPGNCOXIxce8/7phXm5SWTjuxyz5CcmLIwGjVIxk=".to_owned(),
            &*format!("a|blake2b-256|{blake256}"),
            "BLAKE2b",
        ),
        (format!("BLAKE2b (a) = {blake256}"), "-", "BLAKE2b"),
        ("BLAKE2b-7 (a) = 00".to_owned(), "-", "BLAKE2b"),
        ("BLAKE2b-0 (a) = 00".to_owned(), "-", "BLAKE2b"),
        ("NOPE (a) = 00".to_owned(), "-", "BLAKE2b"),
        (format!("{MD5}  a"), "-", "BLAKE2b"),
    ];
    for (line, want, tag) in rows {
        assert_eq!(verdict(&line, &any, &mut state), want, "{line}");
        assert_eq!(state.tag, tag, "{line}");
    }
}

/// b2sum and cksum -a blake2b read an untagged digest's length from its
/// hex, and never a base64 one, whose length they cannot know.
#[test]
fn an_untagged_blake2b_line_takes_its_length_from_its_hex() {
    let blake256 = "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319";
    for cksum in [false, true] {
        let blake = grammar(Some("blake2b"), cksum);
        assert_eq!(
            verdict(&format!("{blake256}  a"), &blake, &mut fresh()),
            format!("a|blake2b-256|{blake256}")
        );
        let base64 = "vd2BPGNCOXIxce8/7phXm5SWTjuxyz5CcmLIwGjVIxk=  a";
        assert_eq!(verdict(base64, &blake, &mut fresh()), "-");
    }
}

#[test]
fn a_shown_name_escapes_what_a_line_cannot_hold() {
    assert_eq!(check::shown("a b"), "a b");
    assert_eq!(check::shown("c\\d"), "\\c\\\\d");
    assert_eq!(check::shown("e\nf"), "\\e\\nf");
    assert_eq!(check::shown("g\rh"), "\\g\\rh");
}

/// The records a list answers carry the form and tag it leaves, which the
/// next list on the command line starts from.
#[test]
fn a_list_starts_from_what_the_one_before_left() {
    let config = serde_json::json!({
        "algorithm": "md5",
        "check_lines": true,
        "reversed": true,
    });
    let line = format!("{MD5}  a\n");
    let (out, _) = run("digest", &config.to_string(), &[line.as_bytes()]);
    let record: serde_json::Value = serde_json::from_slice(&out).expect("record");
    assert_eq!(record["parsed"][1], " a");
    assert_eq!(record["reversed"], true);
    let config = serde_json::json!({"check_lines": true, "cksum": true, "tag": "SM3"});
    let (out, _) = run("digest", &config.to_string(), &[b"junk\n"]);
    let record: serde_json::Value = serde_json::from_slice(&out).expect("record");
    assert_eq!(record["parsed"], serde_json::Value::Null);
    assert_eq!(record["tag"], "SM3");
}

#[test]
fn a_listed_name_has_a_character_for_each_of_its_bytes() {
    let config = serde_json::json!({ "algorithm": "md5", "check_lines": true });
    let line = [&b"900150983cd24fb0d6963f7d28e17f72"[..], b"  g\xff\n"].concat();
    let record: serde_json::Value = serde_json::from_slice(&digest(config, &[&line])).unwrap();
    assert_eq!(record["parsed"][1], "g\u{ff}");
}
