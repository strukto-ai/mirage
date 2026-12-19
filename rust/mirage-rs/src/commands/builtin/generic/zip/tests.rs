use serde_json::{Value as Json, json};

use super::format::wildcard;
use crate::host::Host;

fn run(host: &mut Host, kind: &str, mut config: Json) -> (i32, String, String) {
    if kind == "zip" {
        host.plan(&mut config, "found");
    }
    let mut stream = crate::open(kind, config.to_string().as_bytes()).expect("opens");
    let status = host.drive(stream.as_mut());
    let out = String::from_utf8_lossy(&std::mem::take(&mut host.out)).into_owned();
    let err = String::from_utf8_lossy(&std::mem::take(&mut host.err)).into_owned();
    (status, out, err)
}

fn zip(host: &mut Host, archive: &str, found: Json) -> (i32, String, String) {
    let config = json!({"archive": archive, "output": archive, "found": found});
    run(host, "zip", config)
}

fn unzip(host: &mut Host, archive: &str, options: Json) -> (i32, String, String) {
    let mut config = json!({"archive": archive, "base": ""});
    for (key, value) in options.as_object().expect("options") {
        config[key] = value.clone();
    }
    run(host, "unzip", config)
}

fn file(spelled: &str, operand: usize) -> Json {
    json!({"spelled": spelled, "kind": "file", "path": spelled, "operand": operand})
}

fn sample() -> Host {
    let body = "alpha beta gamma\n".repeat(5000);
    let mut host = Host::with(&[("a.txt", "hello\n"), ("d/b.txt", &body)], "");
    let found = json!([file("a.txt", 2), {"spelled": "d", "kind": "dir"}, file("d/b.txt", 3)]);
    let (status, out, err) = zip(&mut host, "z.zip", found);
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(
        out,
        "  adding: a.txt (stored 0%)\n  adding: d/ (stored 0%)\n  adding: d/b.txt (deflated 99%)\n"
    );
    host
}

#[test]
fn a_new_archive_lists_and_pipes_back() {
    let mut host = sample();
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"Z": true, "1": true}));
    assert_eq!((status, out.as_str()), (0, "a.txt\nd/\nd/b.txt\n"));
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"p": true, "members": ["d/*"]}));
    assert_eq!((status, out.len()), (0, 85000));
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"c": true, "members": ["a.txt"]}));
    assert_eq!(status, 0);
    assert_eq!(
        out,
        "Archive:  z.zip\n extracting: a.txt                   \nhello\n\n"
    );
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"l": true}));
    assert_eq!(status, 0);
    assert_eq!(
        out,
        "Archive:  z.zip\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n        6  1980-01-01 00:00   a.txt\n        0  1980-01-01 00:00   d/\n    85000  1980-01-01 00:00   d/b.txt\n---------                     -------\n    85006                     3 files\n"
    );
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"t": true}));
    assert_eq!(status, 0);
    assert!(
        out.ends_with("No errors detected in compressed data of z.zip.\n"),
        "{out}"
    );
}

fn names(host: &Host) -> Vec<&str> {
    let mut names: Vec<&str> = host.files.keys().map(String::as_str).collect();
    names.sort_unstable();
    names
}

#[test]
fn a_new_archive_is_written_beside_itself_and_moved_into_place() {
    let host = sample();
    assert_eq!(names(&host), ["a.txt", "d/b.txt", "z.zip"]);
}

#[test]
fn a_temporary_name_comes_from_the_seed_and_a_taken_one_is_drawn_again() {
    let first = |seed: u64| {
        let mut state = seed;
        String::from_utf8(super::create::temp_name(b"", &mut state)).expect("ascii")
    };
    assert_ne!(first(7 << 32 | 11), first(7 << 32 | 12));
    let taken = first(7 << 32 | 11);
    let mut host = Host::with(&[("a.txt", "hello\n"), (taken.as_str(), "kept\n")], "");
    let config = json!({
        "archive": "z.zip", "output": "z.zip", "found": [file("a.txt", 2)],
        "quiet": true, "seed": [7, 11],
    });
    assert_eq!(
        run(&mut host, "zip", config),
        (0, String::new(), String::new())
    );
    assert_eq!(host.files[&taken], b"kept\n");
    let mut expected = ["a.txt", taken.as_str(), "z.zip"];
    expected.sort_unstable();
    assert_eq!(names(&host), expected);
}

#[test]
fn a_new_archive_past_one_batch_holds_every_member() {
    let body = "x".repeat(600_000);
    let mut host = Host::with(&[("a", &body), ("b", &body), ("c", &body)], "");
    host.chunk = Some(64 * 1024);
    let found = json!([file("a", 2), file("b", 3), file("c", 4)]);
    let config =
        json!({"archive": "z.zip", "output": "z.zip", "found": found, "level": 0, "quiet": true});
    assert_eq!(
        run(&mut host, "zip", config),
        (0, String::new(), String::new())
    );
    assert_eq!(names(&host), ["a", "b", "c", "z.zip"]);
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"t": true}));
    assert_eq!(status, 0);
    assert!(
        out.ends_with("No errors detected in compressed data of z.zip.\n"),
        "{out}"
    );
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"p": true, "members": ["c"]}));
    assert_eq!((status, out.len()), (0, 600_000));
}

#[test]
fn a_store_that_moves_nothing_gets_the_archive_copied_into_place() {
    let mut host = Host::with(&[("a.txt", "hello\n")], "");
    let (status, _, err) = zip(&mut host, "/fixed/z.zip", json!([file("a.txt", 2)]));
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(names(&host), ["/fixed/z.zip", "a.txt"]);
    let (status, out, _) = unzip(&mut host, "/fixed/z.zip", json!({"Z": true, "1": true}));
    assert_eq!((status, out.as_str()), (0, "a.txt\n"));
}

#[test]
fn a_read_that_breaks_leaves_neither_archive_nor_temporary_file() {
    let body = "alpha beta gamma\n".repeat(5000);
    let mut host = Host::with(&[("a.txt", "hello\n"), ("d/b.txt", &body)], "");
    let broken = crate::host::Fault {
        after: 6,
        errno: "EIO",
        text: "Input/output error",
    };
    host.faults.insert("d/b.txt".into(), broken);
    let found = json!([file("a.txt", 2), file("d/b.txt", 3)]);
    let (status, _, err) = zip(&mut host, "z.zip", found);
    assert_eq!(
        (status, err.as_str()),
        (1, "zip: d/b.txt: Input/output error\n")
    );
    assert_eq!(names(&host), ["a.txt", "d/b.txt"]);
}

#[test]
fn an_update_replaces_in_place_and_appends() {
    let mut host = sample();
    host.files.insert("a.txt".into(), b"changed\n".to_vec());
    host.files.insert("c.txt".into(), b"new\n".to_vec());
    let (status, out, _) = zip(
        &mut host,
        "z.zip",
        json!([file("c.txt", 2), file("a.txt", 3)]),
    );
    assert_eq!(
        (status, out.as_str()),
        (
            0,
            "updating: a.txt (stored 0%)\n  adding: c.txt (stored 0%)\n"
        )
    );
    let (_, names, _) = unzip(&mut host, "z.zip", json!({"Z": true, "1": true}));
    assert_eq!(names, "a.txt\nd/\nd/b.txt\nc.txt\n");
    let (_, out, _) = unzip(
        &mut host,
        "z.zip",
        json!({"p": true, "members": ["a.txt", "c.txt"]}),
    );
    assert_eq!(out, "changed\nnew\n");
}

#[test]
fn zip_strips_leading_slashes_then_dot_slashes() {
    let mut host = Host::with(&[("x", "x")], "");
    let read = |spelled| json!({"spelled": spelled, "kind": "file", "path": "x", "operand": 2});
    assert_eq!(
        zip(&mut host, "s.zip", json!([read("/./x"), read(".//x")])).0,
        0
    );
    let (_, names, _) = unzip(&mut host, "s.zip", json!({"Z": true, "1": true}));
    assert_eq!(names, "x\n/x\n");
}

#[test]
fn zip_refuses_names_two_paths_share() {
    let mut host = Host::with(&[("a.txt", "1"), ("s/a.txt", "2")], "");
    let config = json!({"archive": "j.zip", "output": "j.zip", "junk": true,
        "found": [file("s/a.txt", 2), file("a.txt", 3)]});
    let (status, _, err) = run(&mut host, "zip", config);
    assert_eq!(status, 16);
    assert!(err.ends_with("this may be a result of using -j\n\nzip error: Invalid command arguments (cannot repeat names in zip file)\n"), "{err}");
    assert!(!host.files.contains_key("j.zip"));
}

#[test]
fn a_repeated_name_is_refused_before_an_archive_that_cannot_be_made() {
    let mut host = Host::with(&[("a/x", "1"), ("b/x", "2")], "");
    let config = json!({"archive": "/missing/j.zip", "output": "/missing/j.zip", "junk": true,
        "found": [file("a/x", 2), file("b/x", 3)]});
    let (status, _, err) = run(&mut host, "zip", config);
    assert_eq!(status, 16, "{err}");
    assert!(
        err.ends_with("(cannot repeat names in zip file)\n"),
        "{err}"
    );
}

#[test]
fn a_repeated_name_is_refused_before_any_member_is_read() {
    let mut host = Host::with(&[("a/x", "1"), ("b/x", "2")], "");
    let config = json!({"archive": "j.zip", "output": "j.zip", "junk": true,
        "found": [file("a/x", 2), file("b/x", 3)]});
    assert_eq!(run(&mut host, "zip", config).0, 16);
    assert_eq!(host.sent, 0);
    assert!(!host.files.keys().any(|name| name.contains("zi")));
}

#[test]
fn a_member_the_host_cannot_describe_fails_the_run() {
    let mut host = Host::with(&[("a", "1"), ("b", "2"), ("c", "3")], "");
    let mut bad = file("c", 4);
    bad["size"] = json!(-1);
    let (status, _, err) = zip(&mut host, "z.zip", json!([file("a", 2), file("b", 3), bad]));
    assert_eq!(status, 1);
    assert!(err.starts_with("zip: bad planned member: "), "{err}");
    assert!(!host.files.keys().any(|name| name.contains("zi")));
}

#[test]
fn a_delete_refuses_the_names_a_refresh_would_repeat() {
    let mut host = Host::with(&[("a/x", "1"), ("b/x", "2")], "");
    assert_eq!(
        zip(&mut host, "z.zip", json!([file("a/x", 2), file("b/x", 3)])).0,
        0
    );
    for refresh in ["update", "freshen"] {
        let config = json!({"archive": "z.zip", "output": "z.zip", refresh: true,
            "delete": true, "junk": true, "refresh_all": true});
        let (status, _, err) = run(&mut host, "zip", config);
        assert_eq!(status, 16, "{refresh}: {err}");
        assert!(
            err.ends_with("(cannot repeat names in zip file)\n"),
            "{err}"
        );
    }
}

#[test]
fn extraction_asks_before_it_replaces() {
    let mut host = sample();
    host.stdin = b"n\n".to_vec();
    host.directories.push("/o".into());
    host.files.insert("/o/a.txt".into(), b"old\n".to_vec());
    let (status, out, err) = unzip(&mut host, "z.zip", json!({"base": "/o"}));
    assert_eq!(status, 0, "{err}");
    assert_eq!(
        out,
        "Archive:  z.zip\n   creating: d/\n  inflating: d/b.txt                 \n"
    );
    assert_eq!(err, "replace a.txt? [y]es, [n]o, [A]ll, [N]one, [r]ename: ");
    assert_eq!(host.files["/o/a.txt"], b"old\n");
    assert_eq!(host.files["/o/d/b.txt"].len(), 85000);
}

#[test]
fn a_bad_crc_is_reported_in_info_zips_words() {
    let mut host = sample();
    let archive = host.files.get_mut("z.zip").expect("written");
    // a.txt's stored CRC, in its local header and its central record.
    for at in [14, archive.len() - 22 - (3 * 46 + 14) + 16] {
        archive[at] ^= 1;
    }
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"t": true, "members": ["a.txt"]}));
    assert_eq!(status, 2);
    assert!(
        out.contains(
            "    testing: a.txt                    bad CRC 363a3020  (should be 363a3021)\n"
        ),
        "{out}"
    );
    let (status, out, err) = unzip(&mut host, "z.zip", json!({"p": true, "members": ["a.txt"]}));
    assert_eq!((status, out.as_str()), (2, "hello\n"));
    assert_eq!(
        err,
        "a.txt                   bad CRC 363a3020  (should be 363a3021)\n"
    );
}

#[test]
fn a_file_that_is_no_archive_is_refused() {
    let mut host = Host::with(&[("p.zip", "plain text")], "");
    let (status, _, err) = unzip(&mut host, "p.zip", json!({"p": true}));
    assert_eq!(status, 9);
    assert!(
        err.starts_with("[p.zip]\n  End-of-central-directory signature not found."),
        "{err}"
    );
    let (status, _, err) = unzip(&mut host, "nope.zip", json!({}));
    assert_eq!(
        (status, err.as_str()),
        (
            9,
            "unzip:  cannot find or open nope.zip, nope.zip.zip or nope.zip.ZIP.\n"
        )
    );
}

#[test]
fn a_name_that_will_not_open_is_said_and_the_next_is_tried() {
    let denied = || crate::host::Fault {
        after: 0,
        errno: "EACCES",
        text: "Permission denied",
    };
    let said = "error:  cannot open zipfile [ f ]\n        Permission denied\n";
    let missed = "unzip:  cannot find or open f, f.zip or f.ZIP.\n";
    let mut host = Host::with(&[("f", "x")], "");
    host.faults.insert("f".to_owned(), denied());
    let (status, out, err) = unzip(&mut host, "f", json!({}));
    assert_eq!(
        (status, out, err),
        (9, String::new(), format!("{said}{missed}"))
    );
    let (status, out, err) = unzip(&mut host, "f", json!({"t": true}));
    assert_eq!(
        (status, out, err),
        (9, format!("{said}{missed}"), String::new())
    );
    let (status, _, err) = unzip(&mut host, "f", json!({"p": true}));
    assert_eq!((status, err.as_str()), (9, said));
    let mut host = sample();
    let archive = host.files.remove("z.zip").expect("written");
    host.files.insert("z".to_owned(), b"x".to_vec());
    host.files.insert("z.zip".to_owned(), archive);
    host.faults.insert("z".to_owned(), denied());
    let (status, _, err) = unzip(&mut host, "z", json!({"l": true}));
    assert_eq!(
        (status, err.as_str()),
        (
            0,
            "error:  cannot open zipfile [ z ]\n        Permission denied\n"
        )
    );
}

#[test]
fn a_name_with_nothing_there_opens_with_zip_or_upper_zip() {
    let mut host = sample();
    let archive = host.files.remove("z.zip").expect("written");
    host.files.insert("up.ZIP".to_owned(), archive);
    host.directories.push("up".to_owned());
    let (status, out, _) = unzip(&mut host, "up", json!({"t": true, "q": 1}));
    assert_eq!(
        (status, out.as_str()),
        (0, "No errors detected in compressed data of up.ZIP.\n")
    );
}

#[test]
fn filespecs_match_byte_by_byte() {
    for (pattern, name, escapes, expected) in [
        ("*", "d/x", false, true),
        ("d/*", "d/", false, true),
        ("?.txt", "é.txt", false, false),
        ("??.txt", "é.txt", false, true),
        ("[!a]*", "b", false, true),
        ("[^a]*", "a", false, false),
        ("[]x]", "]", false, true),
        ("[a-c]", "b", false, true),
        ("[ab", "[ab", false, true),
        ("\\*", "*", true, true),
        ("\\*", "x", true, false),
        ("*.txt", "a.txt.gz", false, false),
    ] {
        assert_eq!(
            wildcard(pattern.as_bytes(), name.as_bytes(), escapes),
            expected,
            "{pattern} {name}"
        );
    }
}

#[test]
fn a_chain_that_cannot_be_made_skips_its_member_and_goes_on() {
    let mut host = Host::with(&[("denied/a.txt", "A"), ("ok.txt", "OK")], "");
    let found = json!([file("denied/a.txt", 2), file("ok.txt", 3)]);
    assert_eq!(zip(&mut host, "z.zip", found).0, 0);
    let (status, _, err) = unzip(&mut host, "z.zip", json!({"q": 1}));
    assert_eq!(status, 2);
    assert_eq!(
        err,
        "checkdir error:  cannot create denied\n                 Permission denied\n                 unable to process denied/a.txt.\n"
    );
    assert_eq!(host.files["/ok.txt"], b"OK");
}

#[test]
fn a_zip64_end_record_is_read() {
    let mut host = sample();
    let archive = host.files.remove("z.zip").expect("written");
    let end = archive.len() - 22;
    let (size, offset) = (&archive[end + 12..end + 16], &archive[end + 16..end + 20]);
    let [size, offset] =
        [size, offset].map(|b| u64::from(u32::from_le_bytes(b.try_into().expect("4 bytes"))));
    let mut saturated = [0xFF; 16];
    saturated[..4].fill(0);
    // Behind an ordinary record saturated, its longest comment putting the
    // locator before the tail searched, or one keeping the true values, as
    // Python's zipfile writes it.
    for (fields, comment) in [
        (saturated.as_slice(), 0xFFFF),
        (&archive[end + 4..end + 20], 0),
    ] {
        let mut wide = archive[..end].to_vec();
        let record = wide.len() as u64;
        wide.extend(0x0606_4b50u32.to_le_bytes());
        wide.extend(44u64.to_le_bytes());
        wide.extend([45, 0, 45, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        for value in [3, 3, size, offset] {
            wide.extend(u64::to_le_bytes(value));
        }
        wide.extend(0x0706_4b50u32.to_le_bytes());
        wide.extend(0u32.to_le_bytes());
        wide.extend(record.to_le_bytes());
        wide.extend(1u32.to_le_bytes());
        wide.extend(0x0605_4b50u32.to_le_bytes());
        wide.extend(fields);
        wide.extend(u16::to_le_bytes(comment));
        wide.extend(vec![b'c'; usize::from(comment)]);
        host.files.insert("z.zip".into(), wide);
        let (status, out, err) = unzip(&mut host, "z.zip", json!({"Z": true, "1": true}));
        assert_eq!(
            (status, out.as_str(), err.as_str()),
            (0, "a.txt\nd/\nd/b.txt\n", "")
        );
    }
    host.files.insert("a.txt".into(), b"new\n".to_vec());
    let (status, out, err) = zip(&mut host, "z.zip", json!([file("a.txt", 2)]));
    assert_eq!(
        (status, out.as_str(), err.as_str()),
        (0, "updating: a.txt (stored 0%)\n", "")
    );
    let (status, out, _) = unzip(&mut host, "z.zip", json!({"p": true}));
    let body = "alpha beta gamma\n".repeat(5000);
    assert_eq!((status, out), (0, format!("new\n{body}")));
}

#[test]
fn a_locator_in_a_member_comment_points_at_no_record() {
    let mut host = Host::with(&[("a.txt", "alpha\n"), ("b.txt", "beta\n")], "");
    zip(&mut host, "c.zip", json!([file("a.txt", 2)]));
    let archive = host.files.remove("c.zip").expect("written");
    let end = archive.len() - 22;
    let central = u32::from_le_bytes(archive[end + 16..end + 20].try_into().expect("4 bytes"));
    let mut faked = archive[..end].to_vec();
    faked[central as usize + 32] = 76;
    faked.extend(0x0606_4b50u32.to_le_bytes());
    faked.resize(faked.len() + 52, 0);
    faked.extend(0x0706_4b50u32.to_le_bytes());
    faked.resize(faked.len() + 16, 0);
    let mut ending = archive[end..].to_vec();
    ending[12] += 76;
    faked.extend(ending);
    host.files.insert("c.zip".into(), faked);
    let stray = "[c.zip]\nerror: End-of-centdir-64 signature not where expected (prepended bytes?)\n  (attempting to process anyway)\n";
    let (status, out, err) = unzip(&mut host, "c.zip", json!({"Z": true, "1": true}));
    assert_eq!((status, out.as_str(), err.as_str()), (0, "a.txt\n", stray));
    let (status, _, err) = zip(&mut host, "c.zip", json!([file("b.txt", 3)]));
    assert_eq!((status, err.as_str()), (0, ""));
    let (status, out, _) = unzip(&mut host, "c.zip", json!({"p": true}));
    assert_eq!((status, out.as_str()), (0, "alpha\nbeta\n"));
}

#[test]
fn an_update_replaces_every_record_of_its_name() {
    let mut host = Host::with(&[("a.txt", "one\n"), ("b.txt", "two\n")], "");
    zip(
        &mut host,
        "z.zip",
        json!([file("a.txt", 2), file("b.txt", 3)]),
    );
    let archive = host.files.get_mut("z.zip").expect("written");
    for at in 0..archive.len() - 4 {
        if &archive[at..at + 5] == b"b.txt" {
            archive[at] = b'a';
        }
    }
    host.files.insert("a.txt".into(), b"new\n".to_vec());
    assert_eq!(
        zip(&mut host, "z.zip", json!([file("a.txt", 2)])).1,
        "updating: a.txt (stored 0%)\n"
    );
    let (_, out, _) = unzip(&mut host, "z.zip", json!({"p": true}));
    assert_eq!(out, "new\nnew\n");
}

/// Clear every header's UTF-8 flag, as an archiver that never sets it.
fn unflag(host: &mut Host, archive: &str) {
    let archive = host.files.get_mut(archive).expect("written");
    for at in 0..archive.len() - 4 {
        let flags = match archive[at..at + 4] {
            [0x50, 0x4b, 3, 4] => at + 6,
            [0x50, 0x4b, 1, 2] => at + 8,
            _ => continue,
        };
        archive[flags + 1] &= !0x08;
    }
}

#[test]
fn an_unflagged_name_reads_as_code_page_437_unless_it_is_utf8() {
    let mut host = Host::with(&[("x", "x")], "");
    let read = |spelled| json!({"spelled": spelled, "kind": "file", "path": "x", "operand": 2});
    zip(
        &mut host,
        "n.zip",
        json!([read("caf\u{82}.txt"), read("\u{c3}\u{a9}.txt")]),
    );
    unflag(&mut host, "n.zip");
    let (_, names, _) = unzip(&mut host, "n.zip", json!({"Z": true, "1": true}));
    assert_eq!(names, "café.txt\né.txt\n");
}

#[test]
fn an_update_matches_names_as_stored() {
    let mut host = Host::with(&[("x", "old\n"), ("y", "cp437\n")], "");
    let read =
        |spelled, path| json!({"spelled": spelled, "kind": "file", "path": path, "operand": 2});
    let found = json!([read("\u{c3}\u{a9}.txt", "x"), read("\u{82}.txt", "y")]);
    zip(&mut host, "u.zip", found);
    unflag(&mut host, "u.zip");
    host.files.insert("x".into(), b"new\n".to_vec());
    let (_, out, _) = zip(&mut host, "u.zip", json!([read("\u{c3}\u{a9}.txt", "x")]));
    assert_eq!(out, "updating: \u{e9}.txt (stored 0%)\n");
    let (_, out, _) = unzip(&mut host, "u.zip", json!({"p": true}));
    assert_eq!(out, "new\ncp437\n");
}

#[test]
fn a_host_lists_names_whole_and_reads_picks_framed() {
    let mut host = Host::with(&[("x", "one\n"), ("y", "two\n")], "");
    let read =
        |spelled, path| json!({"spelled": spelled, "kind": "file", "path": path, "operand": 2});
    zip(
        &mut host,
        "g.zip",
        json!([read("a\nb.txt", "x"), read("c.txt", "y")]),
    );
    let (status, out, _) = unzip(&mut host, "g.zip", json!({"index": true}));
    assert_eq!((status, out.as_str()), (0, "\u{7}\0a\nb.txt\u{5}\0c.txt"));
    let (status, out, _) = unzip(&mut host, "g.zip", json!({"picks": [1, 2, 0]}));
    let frame = |tag: u8, data: &str| {
        let mut frame = vec![tag];
        frame.extend((data.len() as u32).to_le_bytes());
        String::from_utf8(frame).expect("ascii") + data
    };
    let frames = [(0, "two\n"), (1, ""), (2, ""), (0, "one\n"), (1, "")]
        .map(|(tag, data)| frame(tag, data))
        .concat();
    assert_eq!((status, out), (0, frames));
}

fn names_of(host: &mut Host, archive: &str) -> String {
    unzip(host, archive, json!({"Z": true, "1": true})).1
}

fn at(spelled: &str, mtime: i64) -> Json {
    let mut entry = file(spelled, 2);
    entry["mtime"] = json!(mtime);
    entry
}

const YEAR_2001: i64 = 1_000_000_000;

#[test]
fn a_member_keeps_its_utc_time_for_a_listing_or_an_unzip_in_another_zone() {
    let mut host = Host::with(&[("a.txt", "one\n")], "");
    let mut found = at("a.txt", YEAR_2001 + 9 * 3600);
    found["utc"] = json!(YEAR_2001);
    assert_eq!(zip(&mut host, "z.zip", json!([found])).0, 0);
    let listed = unzip(&mut host, "z.zip", json!({"l": true})).1;
    assert!(listed.contains("2001-09-09 01:46"), "{listed}");
    host.offset = 9 * 3600;
    let listed = unzip(&mut host, "z.zip", json!({"l": true})).1;
    assert!(listed.contains("2001-09-09 10:46"), "{listed}");
    let info = unzip(&mut host, "z.zip", json!({"Z": true, "s": true})).1;
    assert!(info.contains(" tx stor 01-Sep-09 10:46 a.txt"), "{info}");
    assert_eq!(unzip(&mut host, "z.zip", json!({"base": "/out"})).0, 0);
    assert_eq!(host.mtimes["/out/a.txt"], YEAR_2001);
}

#[test]
fn strip_extra_keeps_the_dos_time_in_both_headers() {
    let mut host = Host::with(&[("a", "x")], "");
    let mut entry = at("a", YEAR_2001);
    entry["utc"] = json!(YEAR_2001);
    let config = json!({
        "archive": "z.zip", "output": "z.zip", "found": [entry], "no_extra": true,
    });
    assert_eq!(run(&mut host, "zip", config).0, 0);
    let archive = &host.files["z.zip"];
    let central = 30 + 1 + 1;
    assert_eq!(&archive[28..30], &[0, 0]);
    assert_eq!(&archive[central + 30..central + 32], &[0, 0]);
    assert_eq!(&archive[10..14], &archive[central + 12..central + 16]);
    host.offset = 9 * 3600;
    let listed = unzip(&mut host, "z.zip", json!({"l": true})).1;
    assert!(listed.contains("2001-09-09 01:46"), "{listed}");
}

#[test]
fn a_delete_drops_the_members_its_patterns_match() {
    let mut host = sample();
    let config =
        json!({"archive": "z.zip", "output": "z.zip", "delete": true, "patterns": ["a.txt"]});
    let (status, _, err) = run(&mut host, "zip", config);
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(names_of(&mut host, "z.zip"), "d/\nd/b.txt\n");
}

#[test]
fn a_freshen_replaces_only_what_the_archive_holds_older() {
    let mut host = Host::with(&[("a.txt", "one\n"), ("b.txt", "two\n")], "");
    assert_eq!(
        zip(&mut host, "z.zip", json!([at("a.txt", YEAR_2001)])).0,
        0
    );
    let stored = host.files["z.zip"].clone();
    let config = |found: Json| json!({"archive": "z.zip", "output": "z.zip", "freshen": true, "found": found});
    let same = json!([at("a.txt", YEAR_2001), at("b.txt", YEAR_2001)]);
    assert_eq!(run(&mut host, "zip", config(same)).0, 12);
    assert_eq!(host.files["z.zip"], stored);
    host.files.insert("a.txt".into(), b"ONE\n".to_vec());
    let newer = json!([at("a.txt", YEAR_2001 + 100)]);
    assert_eq!(run(&mut host, "zip", config(newer)).0, 0);
    let piped = unzip(&mut host, "z.zip", json!({"p": true, "members": ["a.txt"]}));
    assert_eq!(piped.1, "ONE\n");
}

#[test]
fn line_ends_change_for_text_and_stay_for_binary() {
    let mut host = Host::with(&[("t.txt", "a\nb\n"), ("b.bin", "a\0\nb\n")], "");
    let config = json!({
        "archive": "z.zip",
        "output": "z.zip",
        "line_ends": "to_crlf",
        "found": [file("t.txt", 2), file("b.bin", 3)],
    });
    assert_eq!(run(&mut host, "zip", config).0, 0);
    let text = unzip(&mut host, "z.zip", json!({"p": true, "members": ["t.txt"]}));
    assert_eq!(text.1, "a\r\nb\r\n");
    let binary = unzip(&mut host, "z.zip", json!({"p": true, "members": ["b.bin"]}));
    assert_eq!(binary.1, "a\0\nb\n");
}

#[test]
fn text_extraction_normalizes_cr_even_at_window_and_member_boundaries() {
    let prefix = "x".repeat(super::format::WINDOW - 1);
    let body = format!("{prefix}\r\na\rb\r\rc\r");
    let mut host = Host::with(&[("t", &body)], "");
    let config = json!({
        "archive": "z.zip", "output": "z.zip", "level": 0, "found": [file("t", 2)],
    });
    assert_eq!(run(&mut host, "zip", config).0, 0);
    let (status, out, err) = unzip(&mut host, "z.zip", json!({"p": true, "a": 2}));
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(out.strip_prefix(&prefix), Some("\na\nb\n\nc\n"));
}

#[test]
fn an_extraction_can_junk_paths_and_lower_names() {
    let mut host = sample();
    assert_eq!(
        unzip(&mut host, "z.zip", json!({"j": true, "base": "/out"})).0,
        0
    );
    assert!(host.files.contains_key("/out/b.txt"));
    assert!(!host.files.contains_key("/out/d/b.txt"));
    let mut host = Host::with(&[("UP.TXT", "one\n")], "");
    assert_eq!(zip(&mut host, "z.zip", json!([file("UP.TXT", 2)])).0, 0);
    assert_eq!(
        unzip(&mut host, "z.zip", json!({"L": 2, "base": "/out"})).0,
        0
    );
    assert!(host.files.contains_key("/out/up.txt"));
}

#[test]
fn an_update_extraction_keeps_a_newer_file_and_freshen_makes_none() {
    let mut host = Host::with(&[("a.txt", "one\n"), ("b.txt", "two\n")], "");
    let found = json!([at("a.txt", YEAR_2001), at("b.txt", YEAR_2001)]);
    assert_eq!(zip(&mut host, "z.zip", found).0, 0);
    host.files.insert("/out/a.txt".into(), b"KEPT\n".to_vec());
    host.mtimes.insert("/out/a.txt".into(), YEAR_2001 + 100);
    assert_eq!(
        unzip(&mut host, "z.zip", json!({"u": true, "base": "/out"})).0,
        0
    );
    assert_eq!(host.files["/out/a.txt"], b"KEPT\n");
    assert_eq!(host.files["/out/b.txt"], b"two\n");
    host.files.remove("/out/b.txt");
    assert_eq!(
        unzip(&mut host, "z.zip", json!({"f": true, "base": "/out"})).0,
        0
    );
    assert!(!host.files.contains_key("/out/b.txt"));
}

#[test]
fn a_delete_spares_what_exclude_and_include_keep_out() {
    let mut host = sample();
    let config = json!({
        "archive": "z.zip",
        "output": "z.zip",
        "delete": true,
        "patterns": ["*"],
        "exclude": ["a.txt"],
    });
    assert_eq!(run(&mut host, "zip", config).0, 0);
    assert_eq!(names_of(&mut host, "z.zip"), "a.txt\n");
    let mut host = sample();
    let config = json!({
        "archive": "z.zip",
        "output": "z.zip",
        "delete": true,
        "patterns": ["*"],
        "include": ["a.txt"],
    });
    assert_eq!(run(&mut host, "zip", config).0, 0);
    assert_eq!(names_of(&mut host, "z.zip"), "d/\nd/b.txt\n");
}

#[test]
fn a_refresh_with_no_file_named_looks_at_what_the_archive_holds() {
    let mut host = Host::with(&[("a.txt", "one\n"), ("b.txt", "two\n")], "");
    let found = json!([at("a.txt", YEAR_2001), at("b.txt", YEAR_2001)]);
    assert_eq!(zip(&mut host, "z.zip", found).0, 0);
    let refresh =
        json!({"archive": "z.zip", "output": "z.zip", "update": true, "refresh_all": true});
    assert_eq!(run(&mut host, "zip", refresh.clone()).0, 12);
    host.files.insert("a.txt".into(), b"NEW\n".to_vec());
    host.mtimes.insert("a.txt".into(), YEAR_2001 + 100);
    host.mtimes.insert("b.txt".into(), YEAR_2001);
    assert_eq!(run(&mut host, "zip", refresh).0, 0);
    let piped = unzip(&mut host, "z.zip", json!({"p": true, "members": ["a.txt"]}));
    assert_eq!(piped.1, "NEW\n");
}

#[test]
fn a_refresh_with_no_file_named_takes_each_files_mode_now() {
    let mut host = Host::with(&[("e", "1\n")], "");
    let mut program = at("e", YEAR_2001);
    program["mode"] = json!(0o755);
    assert_eq!(zip(&mut host, "z.zip", json!([program])).0, 0);
    host.files.insert("e".into(), b"22\n".to_vec());
    host.mtimes.insert("e".into(), YEAR_2001 + 100);
    host.modes.insert("e".into(), 0o700);
    let refresh =
        json!({"archive": "z.zip", "output": "z.zip", "update": true, "refresh_all": true});
    assert_eq!(run(&mut host, "zip", refresh).0, 0);
    assert_eq!(unzip(&mut host, "z.zip", json!({"base": "/out"})).0, 0);
    assert_eq!(host.modes["/out/e"], 0o700);
}

#[test]
fn an_update_weighs_utc_times_when_the_archive_holds_them() {
    let mut host = Host::with(&[("g", "1\n")], "");
    let mut tokyo = at("g", YEAR_2001 + 9 * 3600);
    tokyo["utc"] = json!(YEAR_2001);
    assert_eq!(zip(&mut host, "z.zip", json!([tokyo])).0, 0);
    host.files.insert("g".into(), b"22\n".to_vec());
    let mut later = at("g", YEAR_2001 + 3600);
    later["utc"] = json!(YEAR_2001 + 3600);
    let update = |found: Json| json!({"archive": "z.zip", "output": "z.zip", "update": true, "found": [found]});
    assert_eq!(run(&mut host, "zip", update(later.clone())).0, 0);
    let piped = unzip(&mut host, "z.zip", json!({"p": true, "members": ["g"]}));
    assert_eq!(piped.1, "22\n");
    later["mtime"] = json!(YEAR_2001 + 10 * 3600);
    assert_eq!(run(&mut host, "zip", update(later)).0, 12);
}

#[test]
fn a_test_finds_damage_before_anything_changes() {
    let mut host = sample();
    let good = json!({"archive": "z.zip", "output": "z.zip", "test": true});
    let (status, out, _) = run(&mut host, "zip", good.clone());
    assert_eq!((status, out.as_str()), (0, "test of z.zip OK\n"));
    let damaged = host.files["z.zip"].len() / 3;
    host.files.get_mut("z.zip").expect("archive")[damaged] ^= 0xFF;
    let before = host.files["z.zip"].clone();
    let (status, out, err) = run(&mut host, "zip", good);
    assert_eq!(status, 8);
    assert!(out.ends_with("test of z.zip FAILED\n"), "{out}");
    assert!(err.contains("original files unmodified"), "{err}");
    assert_eq!(host.files["z.zip"], before);
}

#[test]
fn a_move_removes_the_name_found_and_says_what_it_could_not() {
    let mut host = Host::with(&[("link", "t\n"), ("target", "t\n")], "");
    let mut entry = file("link", 2);
    entry["path"] = json!("target");
    entry["source"] = json!("link");
    let config =
        json!({"archive": "z.zip", "output": "z.zip", "move_files": true, "found": [entry]});
    assert_eq!(run(&mut host, "zip", config).0, 0);
    assert!(!host.files.contains_key("link"));
    assert!(host.files.contains_key("target"));
    let mut entry = file("target", 2);
    entry["source"] = json!("gone");
    let config =
        json!({"archive": "y.zip", "output": "y.zip", "move_files": true, "found": [entry]});
    let (status, _, err) = run(&mut host, "zip", config);
    assert_eq!(
        (status, err.as_str()),
        (0, "\tzip warning: error deleting target\n")
    );
}

#[test]
fn a_comment_past_its_length_field_is_cut_to_fit() {
    let mut host = sample();
    let config = json!({
        "archive": "z.zip",
        "output": "z.zip",
        "comment_archive": true,
        "stdin_lines": ["x".repeat(70_000)],
    });
    assert_eq!(run(&mut host, "zip", config).0, 0);
    let shown = unzip(&mut host, "z.zip", json!({"z": true})).1;
    assert_eq!(
        shown.len()
            - "Archive:  z.zip
"
            .len(),
        0xFFFF + 1
    );
}

#[test]
fn a_freshen_makes_no_directories() {
    let mut host = sample();
    assert_eq!(
        unzip(&mut host, "z.zip", json!({"f": true, "base": "/out"})).0,
        0
    );
    assert!(!host.directories.iter().any(|dir| dir.starts_with("/out/d")));
    assert!(!host.files.contains_key("/out/d/b.txt"));
}

#[test]
fn a_nul_anywhere_marks_a_member_binary() {
    let body = format!("{}\0tail\n", "line\n".repeat(1000));
    let mut host = Host::with(&[("t", body.as_str())], "");
    assert_eq!(zip(&mut host, "z.zip", json!([file("t", 2)])).0, 0);
    let listing = unzip(&mut host, "z.zip", json!({"Z": true})).1;
    assert!(listing.contains(" b- "), "{listing}");
}

#[test]
fn a_refresh_under_y_leaves_a_link_the_rules_refuse() {
    let mut host = Host::with(&[("denied/link", "t\n")], "");
    host.links.insert("denied/link".into(), "target".into());
    let link =
        json!({"spelled": "denied/link", "kind": "link", "target": "old", "mtime": YEAR_2001});
    assert_eq!(zip(&mut host, "z.zip", json!([link])).0, 0);
    host.mtimes.insert("denied/link".into(), YEAR_2001 + 100);
    let refresh = json!({
        "archive": "z.zip",
        "output": "z.zip",
        "update": true,
        "refresh_all": true,
        "store_links": true,
    });
    assert_eq!(run(&mut host, "zip", refresh).0, 12);
}

#[test]
fn a_refresh_under_y_weighs_what_stands_at_the_name() {
    let mut host = Host::with(&[("target", "t\n"), ("other", "o\n")], "");
    host.links.insert("link".into(), "target".into());
    let link = json!({"spelled": "link", "kind": "link", "target": "target", "mtime": YEAR_2001});
    assert_eq!(zip(&mut host, "z.zip", json!([link])).0, 0);
    let refresh = json!({
        "archive": "z.zip",
        "output": "z.zip",
        "update": true,
        "refresh_all": true,
        "store_links": true,
    });
    host.mtimes.insert("link".into(), YEAR_2001);
    host.mtimes.insert("target".into(), YEAR_2001 + 100);
    assert_eq!(run(&mut host, "zip", refresh.clone()).0, 12);

    host.links.insert("link".into(), "other".into());
    host.mtimes.insert("link".into(), YEAR_2001 + 100);
    assert_eq!(run(&mut host, "zip", refresh.clone()).0, 0);
    let piped = unzip(&mut host, "z.zip", json!({"p": true, "members": ["link"]}));
    assert_eq!(piped.1, "other");

    host.links.remove("link");
    host.files.insert("link".into(), b"real\n".to_vec());
    host.mtimes.insert("link".into(), YEAR_2001 + 200);
    assert_eq!(run(&mut host, "zip", refresh).0, 0);
    let piped = unzip(&mut host, "z.zip", json!({"p": true, "members": ["link"]}));
    assert_eq!(piped.1, "real\n");
}

#[test]
fn an_extraction_takes_each_entrys_mode_and_time() {
    let mut host = Host::with(&[("a.txt", "a\n"), ("d/b.txt", "b\n")], "");
    let mut setuid = at("a.txt", YEAR_2001);
    setuid["mode"] = json!(0o4640);
    let found = json!([
        setuid,
        {"spelled": "d", "kind": "dir", "mtime": YEAR_2001 + 4, "mode": 0o700},
        at("d/b.txt", YEAR_2001 + 2),
    ]);
    assert_eq!(zip(&mut host, "z.zip", found).0, 0);
    assert_eq!(unzip(&mut host, "z.zip", json!({"base": "/out"})).0, 0);
    assert_eq!(host.modes["/out/a.txt"], 0o640);
    assert_eq!(host.modes["/out/d"], 0o700);
    assert_eq!(host.modes["/out/d/b.txt"], 0o644);
    assert_eq!(host.mtimes["/out/a.txt"], YEAR_2001);
    assert_eq!(host.mtimes["/out/d"], YEAR_2001 + 4);
    assert_eq!(host.mtimes["/out/d/b.txt"], YEAR_2001 + 2);
}
