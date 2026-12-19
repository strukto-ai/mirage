//! What the integ corpus does not pin on both hosts: the request
//! protocol round trip, numeric fields GNU tolerates, and the run's own
//! accounting for members that shrink or do not open.

use serde_json::{Value as Json, json};

use super::escaped;
use super::header::{self, BLOCK, Kind, RECORD};
use crate::host::{Fault, Host};

fn run(host: &mut Host, mut config: Json) -> (i32, String, String) {
    host.plan(&mut config, "members");
    let mut stream = crate::open("tar", config.to_string().as_bytes()).expect("opens");
    let status = host.drive(stream.as_mut());
    let out = String::from_utf8_lossy(&std::mem::take(&mut host.out)).into_owned();
    let err = String::from_utf8_lossy(&std::mem::take(&mut host.err)).into_owned();
    (status, out, err)
}

fn read(host: &mut Host, archive: &[u8], options: Json) -> (i32, String, String) {
    host.files.insert("a.tar".into(), archive.to_vec());
    let mut config = json!({"mode": "list", "archive": "a.tar", "base": "/out"});
    for (key, value) in options.as_object().expect("options") {
        config[key] = value.clone();
    }
    run(host, config)
}

fn file(name: &str, operand: usize, size: Option<u64>) -> Json {
    json!({"name": name, "kind": "file", "path": name, "operand": operand, "size": size})
}

/// One member's blocks, `patch` laid over its header, whose checksum is
/// made again.
fn member(name: &str, patch: (usize, &[u8])) -> Vec<u8> {
    let mut out = header::encode(
        name.as_bytes(),
        Kind::File,
        6,
        b"",
        &header::Stamp::default(),
    );
    let (at, bytes) = patch;
    out[at..at + bytes.len()].copy_from_slice(bytes);
    out[148..156].copy_from_slice(b"        ");
    let sum: u32 = out.iter().map(|&b| u32::from(b)).sum();
    out[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    out.extend_from_slice(b"hello\n");
    out.resize(2 * BLOCK, 0);
    out
}

/// One member's blocks and the two zero blocks that end an archive.
fn archive(name: &str, patch: (usize, &[u8])) -> Vec<u8> {
    [member(name, patch), vec![0; 2 * BLOCK]].concat()
}

#[test]
fn an_archive_round_trips_through_the_host() {
    let body = "alpha beta gamma\n".repeat(5000);
    let mut host = Host::with(&[("a.txt", "hello\n"), ("d/b.txt", &body)], "");
    let members = json!([
        {"name": "d/", "kind": "dir"},
        file("d/b.txt", 2, Some(body.len() as u64)),
        file("a.txt", 3, None),
        {"name": "l", "kind": "link", "target": "a.txt"},
    ]);
    let config =
        json!({"archive": "a.tar", "output": "a.tar", "codec": "gzip", "members": members});
    assert_eq!(run(&mut host, config), (0, String::new(), String::new()));
    let tar = host.files["a.tar"].clone();
    let (status, out, _) = read(&mut host, &tar, json!({"mode": "extract", "verbose": true}));
    assert_eq!((status, out.as_str()), (0, "d/\nd/b.txt\na.txt\nl\n"));
    assert_eq!(host.links["/out/l"], "a.txt");
    assert_eq!(host.files["/out/d/b.txt"], body.as_bytes());
    assert_eq!(host.files["/out/a.txt"], b"hello\n");
    let mut plain = json!({"archive": "-", "members": [file("a.txt", 2, None)]});
    host.plan(&mut plain, "members");
    let mut stream = crate::open("tar", plain.to_string().as_bytes()).expect("opens");
    assert_eq!(host.drive(stream.as_mut()), 0);
    assert_eq!(host.out.len(), RECORD);
}

#[test]
fn an_extracted_entry_takes_its_members_time_unless_touched() {
    let mut host = Host::with(&[("d/f", "x\n")], "");
    let members = json!([
        {"name": "d/", "kind": "dir", "mtime": 1_755_079_200},
        dated("d/f", 1_755_079_201),
    ]);
    let config = json!({"archive": "a.tar", "output": "a.tar", "members": members});
    assert_eq!(run(&mut host, config), (0, String::new(), String::new()));
    let tar = host.files["a.tar"].clone();
    assert_eq!(read(&mut host, &tar, json!({"mode": "extract"})).0, 0);
    assert_eq!(host.mtimes["/out/d"], 1_755_079_200);
    assert_eq!(host.mtimes["/out/d/f"], 1_755_079_201);
    let mut touched = Host::default();
    let options = json!({"mode": "extract", "touch": true});
    assert_eq!(read(&mut touched, &tar, options).0, 0);
    assert!(touched.mtimes.is_empty());
}

#[test]
fn numeric_fields_are_read_as_gnu_reads_them() {
    let row = |patch| {
        read(
            &mut Host::default(),
            &archive("a", patch),
            json!({"verbose": true}),
        )
    };
    let stamp = |date: &str| format!("-rw-r--r-- 0/0               6 {date} a\n");
    assert_eq!(
        row((124, b"\x80\0\0\0\0\0\0\0\0\0\0\x06")).1,
        stamp("1970-01-01 00:00")
    );
    assert_eq!(row((124, b"        6  ")).1, stamp("1970-01-01 00:00"));
    assert_eq!(row((136, b"77777777777\0")).1, stamp("2242-03-16 12:56"));
    assert_eq!(row((136, &[0xff; 12])).1, stamp("1969-12-31 23:59"));
    let wide = "-rwsrwsrwt 0/0               6 1970-01-01 00:00 a\n";
    assert_eq!(row((100, b"7777777\0")).1, wide);
    let (status, _, err) = row((124, b"0000000000x\0"));
    let said = "tar: Archive contains '0000000000x' where numeric off_t value expected\n";
    assert!(status == 2 && err.starts_with(said), "{err}");
    // Checksum spellings GNU tar 1.35 accepts: any octal count after blanks,
    // ended by a NUL, a blank or the field's end.
    let sum = &archive("a", (0, b""))[148..154];
    let sum = u32::from_str_radix(std::str::from_utf8(sum).expect("octal"), 8).expect("octal");
    for text in [
        format!("{sum:07o}\0"),
        format!("   {sum:o}\0"),
        format!("{sum:08o}"),
        format!("{sum:06o}\n\0"),
        format!("{sum:06o}\0x"),
    ] {
        let mut tar = archive("a", (0, b""));
        tar[148..148 + text.len()].copy_from_slice(text.as_bytes());
        assert_eq!(read(&mut Host::default(), &tar, json!({})).0, 0, "{text:?}");
    }
}

#[test]
fn a_member_that_does_not_open_is_left_out_and_a_shrunk_one_padded() {
    let mut host = Host::with(&[("a.txt", "hello\n")], "");
    let members = json!([file("gone", 2, Some(3)), file("a.txt", 3, Some(10))]);
    let config = json!({"archive": "a.tar", "output": "a.tar", "members": members,
        "notices": ["tar: noted"], "status": 0});
    let (status, _, err) = run(&mut host, config);
    assert_eq!(status, 2);
    assert_eq!(
        err,
        "tar: noted\ntar: gone: Cannot open: No such file or directory\n\
         tar: a.txt: File shrank by 4 bytes; padding with zeros\n\
         tar: Exiting with failure status due to previous errors\n"
    );
    let tar = host.files["a.tar"].clone();
    let (_, out, _) = read(
        &mut host,
        &tar,
        json!({"mode": "extract", "to_stdout": true}),
    );
    assert_eq!(out.as_bytes(), b"hello\n\0\0\0\0");
}

#[test]
fn strip_components_counts_from_the_name_without_its_slashes() {
    let mut host = Host::default();
    let tar = [member("/x/y/z", (0, b"")), archive("./a/b", (0, b""))].concat();
    let (status, _, _) = read(
        &mut host,
        &tar,
        json!({"mode": "extract", "typed": [["extract", ""], ["strip_components", "1"]]}),
    );
    assert_eq!(status, 0);
    assert_eq!(host.files["/out/y/z"], b"hello\n");
    assert_eq!(host.files["/out/a/b"], b"hello\n");
}

#[test]
fn one_top_level_puts_members_under_one_folder() {
    // GNU tar 1.35 on debian:stable-slim: a member already under the
    // folder is not put under it twice.
    let tar = [member("web/x", (0, b"")), archive("other/o", (0, b""))].concat();
    let mut host = Host::default();
    let typed = json!([
        ["file", "logs.tar.gz"],
        ["extract", ""],
        ["one_top_level", "web"]
    ]);
    let (status, _, _) = read(&mut host, &tar, json!({"mode": "extract", "typed": typed}));
    assert_eq!(status, 0);
    assert_eq!(host.files["/out/web/x"], b"hello\n");
    assert_eq!(host.files["/out/web/other/o"], b"hello\n");
    let mut host = Host::default();
    let typed = json!([
        ["file", "d/logs.tar.gz"],
        ["extract", ""],
        ["one_top_level", ""]
    ]);
    let (status, _, _) = read(&mut host, &tar, json!({"mode": "extract", "typed": typed}));
    assert_eq!(status, 0);
    assert_eq!(host.files["/out/logs/web/x"], b"hello\n");
    let mut host = Host::default();
    let typed = json!([["extract", ""], ["one_top_level", "/abs"]]);
    let (status, _, _) = read(&mut host, &tar, json!({"mode": "extract", "typed": typed}));
    assert_eq!(status, 0);
    assert_eq!(host.files["/abs/web/x"], b"hello\n");
}

#[test]
fn one_top_level_takes_a_name_left_empty() {
    // GNU tar 1.35 on debian:stable-slim: `./`, or a name
    // --strip-components empties, is the folder itself.
    let mut host = Host::default();
    let members = json!([{"name": "./", "kind": "dir", "mtime": 978_307_200}]);
    let config = json!({"archive": "a.tar", "output": "a.tar", "members": members});
    assert_eq!(run(&mut host, config), (0, String::new(), String::new()));
    let tar = host.files["a.tar"].clone();
    let typed = json!([["extract", ""], ["one_top_level", "top"]]);
    let options = json!({"mode": "extract", "typed": typed});
    assert_eq!(read(&mut host, &tar, options).0, 0);
    assert_eq!(host.mtimes["/out/top"], 978_307_200);
    let mut host = Host::default();
    let typed = json!([
        ["extract", ""],
        ["one_top_level", "top"],
        ["strip_components", "2"]
    ]);
    let tar = archive("x/f", (0, b""));
    let options = json!({"mode": "extract", "typed": typed});
    assert_eq!(read(&mut host, &tar, options).0, 0);
    assert_eq!(host.files["/out/top"], b"hello\n");
}

#[test]
fn one_top_level_names_the_folder_after_the_archive() {
    // GNU tar 1.35 on debian:stable-slim, `tar -xf NAME --one-top-level`.
    for (name, top) in [
        ("a.tar", Some("a")),
        ("a.tar.gz", Some("a")),
        ("a.tgz", Some("a")),
        ("a.taZ", Some("a")),
        ("a.tar.lzma", Some("a")),
        ("a.gz", Some("a")),
        ("x.tar.tar", Some("x.tar")),
        ("dir.d/weird.name.tar", Some("weird.name")),
        ("noext", None),
        ("a.tz", None),
        ("a.tar.foo", None),
        ("A.TAR", None),
        (".tar", None),
        ("-", None),
    ] {
        assert_eq!(
            super::options::top_of(name.as_bytes()).as_deref(),
            top.map(str::as_bytes),
            "{name}"
        );
    }
}

#[test]
fn a_pax_record_longer_than_its_header_ends_the_records() {
    let mut pax = header::Pax::default();
    pax.read(b"6 a=b\n18446744073709551615 x=y\n");
    pax.read(b"6 a=b\n4294967295 x=y\n");
}

#[test]
fn the_escape_style_is_gnu_tars() {
    // GNU tar 1.35 on debian:stable-slim (LC_ALL=C.UTF-8), `tar -tf` of
    // members created under each name: a space stays bare.
    for (name, shown) in [
        (&b"a b"[..], "a b"),
        (b"back\\slash", "back\\\\slash"),
        (b"tab\tx", "tab\\tx"),
        (b"e\x1bx", "e\\033x"),
        (b"del\x7f", "del\\177"),
        (
            "c1\u{85} e\u{2028}".as_bytes(),
            "c1\\302\\205 e\\342\\200\\250",
        ),
        ("\u{e9}'\"".as_bytes(), "\u{e9}'\""),
        (b"a\xffb", "a\\377b"),
    ] {
        assert_eq!(escaped(name), shown.as_bytes(), "{shown}");
    }
}

#[test]
fn decoded_limits_cover_metadata_before_it_is_retained() {
    for flag in *b"LKxg" {
        let size = 128 * 1024;
        let mut tar = header::encode(
            b"././@LongLink",
            Kind::File,
            size as u64,
            b"",
            &header::Stamp::default(),
        );
        tar[156] = flag;
        tar[148..156].fill(b' ');
        let sum: u32 = tar.iter().map(|&b| u32::from(b)).sum();
        tar[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
        tar.resize(BLOCK + size, 0);
        if flag == b'L' {
            tar[BLOCK..BLOCK + 2].copy_from_slice(b"a\0");
        }
        tar.extend(archive("a", (0, b"")));
        assert_eq!(read(&mut Host::default(), &tar, json!({})).0, 0);
        let (status, _, err) = read(
            &mut Host::default(),
            &tar,
            json!({"max_decoded_bytes": 32_768}),
        );
        assert_eq!(status, 2);
        assert_eq!(err, "tar: decoded input exceeds size limit\n");
    }
}

#[test]
fn decoded_limit_accepts_its_exact_boundary() {
    let tar = archive("a", (0, b""));
    assert_eq!(
        read(
            &mut Host::default(),
            &tar,
            json!({"max_decoded_bytes": tar.len()})
        )
        .0,
        0
    );
    let (status, _, err) = read(
        &mut Host::default(),
        &tar,
        json!({"max_decoded_bytes": tar.len() - 1}),
    );
    assert_eq!(status, 2);
    assert_eq!(err, "tar: decoded input exceeds size limit\n");
}

/// A type-S sparse member holding `DATA` at the end of a `hole` of zeros.
fn sparse(name: &str, hole: u64) -> Vec<u8> {
    let mut out = header::encode(
        name.as_bytes(),
        Kind::File,
        4,
        b"",
        &header::Stamp::default(),
    );
    out[156] = b'S';
    out[386..398].copy_from_slice(format!("{hole:011o}\0").as_bytes());
    out[398..410].copy_from_slice(b"00000000004\0");
    out[483..495].copy_from_slice(format!("{:011o}\0", hole + 4).as_bytes());
    out[148..156].copy_from_slice(b"        ");
    let sum: u32 = out.iter().map(|&b| u32::from(b)).sum();
    out[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    out.extend_from_slice(b"DATA");
    out.resize(2 * BLOCK, 0);
    out
}

#[test]
fn holes_past_the_room_left_fail_their_member_and_the_run_reads_on() {
    let small = 600 * 1024;
    let tar = [
        sparse("s", small),
        sparse("t", small),
        archive("a", (0, b"")),
    ]
    .concat();
    let failed = "tar: t: Cannot write: File too large\n\
                  tar: Exiting with failure status due to previous errors\n";
    let mut host = Host::default();
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract"}));
    assert_eq!((status, err.as_str()), (2, failed));
    assert_eq!(host.files["/out/s"].len() as u64, small + 4);
    assert!(host.files["/out/s"].ends_with(b"\0DATA"));
    assert_eq!(host.files["/out/t"], b"");
    assert_eq!(host.files["/out/a"], b"hello\n");
    let (status, out, err) = read(
        &mut host,
        &tar,
        json!({"mode": "extract", "to_stdout": true}),
    );
    assert_eq!((status, err.as_str()), (2, failed));
    assert_eq!(out.len() as u64, small + 4 + 6);
    let (status, out, _) = read(&mut host, &tar, json!({}));
    assert_eq!((status, out.as_str()), (0, "s\nt\na\n"));
}

#[test]
fn a_meta_header_past_what_a_run_holds_is_memory_exhausted() {
    for flag in *b"LKxg" {
        let mut tar = header::encode(
            b"././@LongLink",
            Kind::File,
            super::read::MAX_META + 1,
            b"",
            &header::Stamp::default(),
        );
        tar[156] = flag;
        tar[148..156].fill(b' ');
        let sum: u32 = tar.iter().map(|&b| u32::from(b)).sum();
        tar[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
        tar.extend_from_slice(&[b'n'; BLOCK]);
        for mode in ["list", "extract"] {
            let (status, _, err) = read(&mut Host::default(), &tar, json!({"mode": mode}));
            assert_eq!(
                (status, err.as_str()),
                (
                    2,
                    "tar: memory exhausted\ntar: Error is not recoverable: exiting now\n"
                ),
                "{}",
                flag as char
            );
        }
    }
}

fn packed(host: &mut Host, members: Json) {
    let config = json!({"archive": "a.tar", "output": "a.tar", "members": members});
    assert_eq!(run(host, config), (0, String::new(), String::new()));
}

fn names_in(host: &mut Host) -> String {
    let tar = host.files["a.tar"].clone();
    read(host, &tar, json!({})).1
}

fn dated(name: &str, mtime: i64) -> Json {
    let mut entry = file(name, 2, None);
    entry["mtime"] = json!(mtime);
    entry
}

fn changed(host: &mut Host, mode: &str, members: Json, selectors: Json) -> (i32, String, String) {
    let config = json!({
        "mode": mode,
        "archive": "a.tar",
        "output": "a.tar",
        "members": members,
        "selectors": selectors,
    });
    run(host, config)
}

fn two() -> Host {
    Host::with(&[("a.txt", "one\n"), ("b.txt", "two\n")], "")
}

#[test]
fn an_append_goes_where_the_end_marker_stood() {
    let mut host = two();
    packed(&mut host, json!([file("a.txt", 2, None)]));
    let more = json!([file("b.txt", 2, None)]);
    let (status, _, err) = changed(&mut host, "append", more, json!([]));
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(names_in(&mut host), "a.txt\nb.txt\n");
    assert_eq!(host.files["a.tar"].len() % RECORD, 0);
}

#[test]
fn an_update_adds_only_a_file_newer_than_its_member() {
    let mut host = two();
    packed(&mut host, json!([dated("a.txt", 100)]));
    let same = json!([dated("a.txt", 100), dated("b.txt", 5)]);
    assert_eq!(changed(&mut host, "update", same, json!([])).0, 0);
    assert_eq!(names_in(&mut host), "a.txt\nb.txt\n");
    let newer = json!([dated("a.txt", 200)]);
    assert_eq!(changed(&mut host, "update", newer, json!([])).0, 0);
    assert_eq!(names_in(&mut host), "a.txt\nb.txt\na.txt\n");
}

#[test]
fn a_delete_commits_what_it_found_despite_a_miss() {
    let mut host = two();
    let members = json!([file("a.txt", 2, None), file("b.txt", 3, None)]);
    packed(&mut host, members);
    let (status, _, err) = changed(&mut host, "delete", json!([]), json!(["a.txt", "nope"]));
    assert_eq!(status, 2);
    assert!(err.contains("tar: nope: Not found in archive\n"), "{err}");
    assert_eq!(names_in(&mut host), "b.txt\n");
}

#[test]
fn a_delete_from_no_archive_leaves_an_empty_one() {
    let mut host = two();
    changed(&mut host, "delete", json!([]), json!(["a.txt"]));
    assert!(host.files["a.tar"].is_empty());
}

#[test]
fn a_new_member_records_the_time_and_mode_it_is_given() {
    let mut host = two();
    let mut entry = dated("a.txt", 86_400);
    entry["mode"] = json!(0o640);
    packed(&mut host, json!([entry]));
    let tar = host.files["a.tar"].clone();
    let (_, out, _) = read(&mut host, &tar, json!({"verbose": true}));
    assert!(out.starts_with("-rw-r-----"), "{out}");
    assert!(out.contains("1970-01-02 00:00 a.txt"), "{out}");
    let config = json!({
        "archive": "a.tar",
        "output": "a.tar",
        "mtime": 3600,
        "members": [dated("a.txt", 86_400)],
    });
    assert_eq!(run(&mut host, config).0, 0);
    let tar = host.files["a.tar"].clone();
    let (_, out, _) = read(&mut host, &tar, json!({"verbose": true}));
    assert!(out.contains("1970-01-01 01:00 a.txt"), "{out}");
}

#[test]
fn a_transform_renames_what_it_matches_as_a_run_reads() {
    let mut host = two();
    packed(&mut host, json!([file("a.txt", 2, None)]));
    let tar = host.files["a.tar"].clone();
    let typed = json!([["extract", ""], ["transform", "s/a/z/"]]);
    let options = json!({"mode": "extract", "typed": typed});
    assert_eq!(
        read(&mut host, &tar, options),
        (0, String::new(), String::new())
    );
    assert_eq!(host.files["/out/z.txt"], b"one\n");
}

#[test]
fn a_rename_that_reaches_a_parent_stays_below_the_root() {
    let mut host = Host::with(&[], "");
    let tar = archive("bundle-../x", (0, b""));
    let typed = json!([["extract", ""], ["transform", "s/^bundle-//"]]);
    let options = json!({"mode": "extract", "typed": typed, "base": "/out/sub"});
    let (status, _, err) = read(&mut host, &tar, options);
    assert_eq!(status, 0);
    assert_eq!(err, "tar: Removing leading `../' from member names\n");
    assert_eq!(host.files["/out/sub/x"], b"hello\n");
    assert!(!host.files.contains_key("/out/x"));
}

#[test]
fn a_renamed_member_loses_its_parents_before_its_strip() {
    let mut host = Host::with(&[], "");
    let tar = [
        member("bundle-../x", (0, b"")),
        member("bundle-../d/e/y", (0, b"")),
        vec![0; 2 * BLOCK],
    ]
    .concat();
    let typed = json!([
        ["extract", ""],
        ["transform", "s/^bundle-//"],
        ["strip_components", "1"]
    ]);
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract", "typed": typed}));
    assert_eq!(status, 0);
    assert_eq!(err, "tar: Removing leading `../' from member names\n");
    assert_eq!(host.files["/out/e/y"], b"hello\n");
    assert!(!host.files.contains_key("/out/x"));
}

#[test]
fn a_link_to_nothing_counts_as_an_old_file() {
    let mut host = Host::with(&[], "");
    host.links.insert("/out/x".into(), "/out/gone".into());
    let tar = archive("x", (0, b""));
    let keep = json!({"mode": "extract", "typed": [["extract", ""], ["keep_old_files", ""]]});
    let (status, _, err) = read(&mut host, &tar, keep);
    assert_eq!(status, 2);
    assert!(err.contains("tar: x: Cannot open: File exists"), "{err}");
    let skip = json!({"mode": "extract", "typed": [["extract", ""], ["skip_old_files", ""]]});
    assert_eq!(
        read(&mut host, &tar, skip),
        (0, String::new(), String::new())
    );
    assert!(!host.files.contains_key("/out/gone"));
}

#[test]
fn a_value_octal_cannot_hold_goes_in_base_256() {
    let mut host = two();
    let config = json!({
        "archive": "a.tar",
        "output": "a.tar",
        "mtime": -1,
        "members": [file("a.txt", 2, None)],
        "typed": [["create", ""], ["owner", ":3000000"]],
    });
    assert_eq!(run(&mut host, config).0, 0);
    let block = &host.files["a.tar"][..BLOCK];
    assert_eq!(block[108..116], [0x80, 0, 0, 0, 0, 0x2d, 0xc6, 0xc0]);
    assert_eq!(block[136..148], [0xFF; 12]);
}

#[test]
fn an_exclusion_takes_a_name_any_of_its_directories_or_any_tail() {
    let mut host = two();
    let members = json!([file("a.txt", 2, None), file("b.txt", 3, None)]);
    packed(&mut host, members);
    let tar = host.files["a.tar"].clone();
    let rule = |pattern: &str, anchored: bool| json!({"exclusions": [{"pattern": pattern, "anchored": anchored, "wildcards": true}]});
    assert_eq!(read(&mut host, &tar, rule("a.*", false)).1, "b.txt\n");
    assert_eq!(read(&mut host, &tar, rule("*", true)).1, "");
    let selected = {
        let mut options = rule("a.txt", false);
        options["selectors"] = json!(["a.txt"]);
        options
    };
    assert_eq!(
        read(&mut host, &tar, selected),
        (0, String::new(), String::new())
    );
}

#[test]
fn a_selector_typed_after_no_recursion_names_a_member_alone() {
    let mut host = two();
    let mut tar = member("d/a", (0, b""));
    tar.extend(archive("d/b", (0, b"")));
    let under = json!({"selectors": ["d"]});
    assert_eq!(read(&mut host, &tar, under).1, "d/a\nd/b\n");
    let alone = json!({"selectors": ["d", "d/b"], "exact": [true, true]});
    let (status, out, err) = read(&mut host, &tar, alone);
    assert_eq!((status, out.as_str()), (2, "d/b\n"));
    assert!(err.starts_with("tar: d: Not found in archive\n"), "{err}");
    let mixed = json!({"selectors": ["d", "d/b"], "exact": [false, true]});
    assert_eq!(read(&mut host, &tar, mixed).1, "d/a\nd/b\n");
}

#[test]
fn an_abandoned_update_leaves_the_archive_alone() {
    let mut host = two();
    packed(&mut host, json!([file("a.txt", 2, None)]));
    let before = host.files["a.tar"].clone();
    let config = json!({
        "mode": "append",
        "archive": "a.tar",
        "output": "a.tar",
        "abandon": true,
        "status": 2,
        "notices": ["tar: nope: No such file or directory"],
        "members": [file("b.txt", 2, None)],
    });
    let (status, _, err) = run(&mut host, config);
    assert_eq!(
        (status, err.as_str()),
        (2, "tar: nope: No such file or directory\n")
    );
    assert_eq!(host.files["a.tar"], before);
}

#[test]
fn a_failed_read_leaves_the_archive_alone() {
    let mut host = two();
    let members = json!([file("a.txt", 2, None), file("b.txt", 3, None)]);
    packed(&mut host, members);
    let before = host.files["a.tar"].clone();
    let fault = Fault {
        after: BLOCK * 2,
        errno: "EIO",
        text: "Input/output error",
    };
    host.faults.insert("a.tar".into(), fault);
    let (status, ..) = changed(&mut host, "delete", json!([]), json!(["a.txt"]));
    assert_eq!(status, 2);
    assert_eq!(host.files["a.tar"], before);
}

#[test]
fn a_member_the_host_cannot_describe_fails_the_run() {
    let mut host = two();
    let mut bad = file("b.txt", 3, None);
    bad["size"] = json!(-1);
    let config = json!({"archive": "a.tar", "output": "a.tar",
        "members": [file("a.txt", 2, None), file("a.txt", 2, None), bad]});
    let (status, _, err) = run(&mut host, config);
    assert_eq!(status, 2);
    assert!(err.starts_with("tar: bad planned member: "), "{err}");
}

#[test]
fn absolute_names_still_lose_stripped_components() {
    let mut host = two();
    packed(&mut host, json!([file("a.txt", 2, None)]));
    let member = header::encode(b"/x/y/a.txt", Kind::File, 0, b"", &header::Stamp::default());
    let mut tar = member;
    tar.resize(RECORD, 0);
    let typed = json!([["extract", ""], ["strip_components", "2"]]);
    let options = json!({"mode": "extract", "absolute": true, "typed": typed});
    assert_eq!(read(&mut host, &tar, options).0, 0);
    assert!(host.files.contains_key("/out/a.txt"));
}

#[test]
fn a_delete_of_no_names_changes_nothing() {
    let mut host = two();
    packed(&mut host, json!([file("a.txt", 2, None)]));
    assert_eq!(changed(&mut host, "delete", json!([]), json!([])).0, 0);
    assert_eq!(names_in(&mut host), "a.txt\n");
}

#[test]
fn a_read_only_directory_takes_its_mode_after_what_goes_in_it() {
    let mut host = Host::with(&[("ro/f.txt", "in\n")], "");
    let mut dir = json!({"name": "ro/", "kind": "dir"});
    dir["mode"] = json!(0o555);
    packed(&mut host, json!([dir, file("ro/f.txt", 2, None)]));
    let tar = host.files["a.tar"].clone();
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract", "umask": 0o022}));
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(host.files["/out/ro/f.txt"], b"in\n");
    assert_eq!(host.modes.get("/out/ro"), Some(&0o555));
}

#[test]
fn a_later_member_of_a_name_sets_back_the_mode_an_earlier_one_gave() {
    let mut host = two();
    let mut first = file("a.txt", 2, None);
    first["mode"] = json!(0o755);
    let mut second = file("a.txt", 2, None);
    second["mode"] = json!(0o644);
    packed(&mut host, json!([first, second]));
    let tar = host.files["a.tar"].clone();
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract", "umask": 0o022}));
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(host.modes.get("/out/a.txt"), Some(&0o644));
}

#[test]
fn a_child_directory_takes_its_mode_before_its_parent() {
    let mut host = Host::default();
    let mut child = json!({"name": "p/c/", "kind": "dir"});
    child["mode"] = json!(0o700);
    let mut parent = json!({"name": "p/", "kind": "dir"});
    parent["mode"] = json!(0o600);
    packed(&mut host, json!([child, parent]));
    let tar = host.files["a.tar"].clone();
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract", "umask": 0o022}));
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(
        (host.modes.get("/out/p"), host.modes.get("/out/p/c")),
        (Some(&0o600), Some(&0o700))
    );
}

/// `a.tar` holding `a.txt` and `b.txt`, each with a time and a mode, and
/// the same two standing where `-d` looks for them.
fn standing() -> Host {
    let mut host = two();
    let mut members = Vec::new();
    for (operand, name) in [(2, "a.txt"), (3, "b.txt")] {
        let mut entry = file(name, operand, None);
        entry["mtime"] = json!(100);
        entry["mode"] = json!(0o644);
        members.push(entry);
    }
    packed(&mut host, json!(members));
    for (name, text) in [("/out/a.txt", "one\n"), ("/out/b.txt", "two\n")] {
        host.files.insert(name.into(), text.into());
        host.mtimes.insert(name.into(), 100);
        host.modes.insert(name.into(), 0o644);
    }
    host
}

fn compared(host: &mut Host, options: Json) -> (i32, String, String) {
    let tar = host.files["a.tar"].clone();
    let mut config = json!({"mode": "diff"});
    for (key, value) in options.as_object().expect("options") {
        config[key] = value.clone();
    }
    read(host, &tar, config)
}

#[test]
fn a_member_that_matches_its_file_says_nothing() {
    let quiet = (0, String::new(), String::new());
    let mut host = standing();
    assert_eq!(compared(&mut host, json!({})), quiet);
    host.sized = true;
    assert_eq!(compared(&mut host, json!({})), quiet);
    let (status, out, err) = compared(&mut host, json!({"verbose": true}));
    assert_eq!(
        (status, out.as_str(), err.as_str()),
        (0, "a.txt\nb.txt\n", "")
    );
}

#[test]
fn each_way_a_file_differs_from_its_member_is_a_line() {
    for sized in [false, true] {
        for (text, mode, mtime, expected) in [
            ("ONE\n", 0o644, 100, "a.txt: Contents differ\n"),
            ("longer\n", 0o644, 100, "a.txt: Size differs\n"),
            ("x", 0o644, 100, "a.txt: Size differs\n"),
            ("", 0o644, 100, "a.txt: Size differs\n"),
            ("one\n", 0o600, 100, "a.txt: Mode differs\n"),
            ("one\n", 0o644, 101, "a.txt: Mod time differs\n"),
            (
                "ONE\n",
                0o600,
                100,
                "a.txt: Mode differs\na.txt: Contents differ\n",
            ),
            (
                "longer\n",
                0o600,
                101,
                "a.txt: Mode differs\na.txt: Mod time differs\na.txt: Size differs\n",
            ),
        ] {
            let mut host = standing();
            host.sized = sized;
            host.files.insert("/out/a.txt".into(), text.into());
            host.modes.insert("/out/a.txt".into(), mode);
            host.mtimes.insert("/out/a.txt".into(), mtime);
            let said = compared(&mut host, json!({}));
            assert_eq!(
                said,
                (1, expected.to_owned(), String::new()),
                "{text:?} {mode:o} {mtime} sized {sized}"
            );
        }
    }
}

#[test]
fn a_long_file_is_read_beside_its_member_a_chunk_at_a_time() {
    let body = "alpha beta gamma\n".repeat(5000);
    let mut host = Host::with(&[("a.txt", &body)], "");
    packed(&mut host, json!([file("a.txt", 2, None)]));
    host.chunk = Some(1000);
    host.files.insert("/out/a.txt".into(), body.clone().into());
    assert_eq!(compared(&mut host, json!({})).0, 0);
    let mut other = body.into_bytes();
    let last = other.len() - 1;
    other[last] = b'!';
    host.files.insert("/out/a.txt".into(), other);
    assert_eq!(
        compared(&mut host, json!({})),
        (1, "a.txt: Contents differ\n".to_owned(), String::new())
    );
}

#[test]
fn what_is_not_there_is_a_warning_and_another_type_a_difference() {
    let mut host = standing();
    host.files.remove("/out/a.txt");
    assert_eq!(
        compared(&mut host, json!({})),
        (
            1,
            String::new(),
            "tar: a.txt: Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
    host.directories.push("/out/a.txt".into());
    assert_eq!(
        compared(&mut host, json!({})),
        (1, "a.txt: File type differs\n".to_owned(), String::new())
    );
    let mut linked = standing();
    linked.links.insert("/out/b.txt".into(), "a.txt".into());
    assert_eq!(
        compared(&mut linked, json!({})),
        (1, "b.txt: File type differs\n".to_owned(), String::new())
    );
    let mut selected = standing();
    selected.files.insert("/out/b.txt".into(), "TWO\n".into());
    assert_eq!(
        compared(&mut selected, json!({"selectors": ["a.txt"]})).0,
        0
    );
    let (status, out, err) = compared(&mut selected, json!({"to_stdout": true}));
    assert_eq!(
        (status, out.as_str(), err.as_str()),
        (1, "", "b.txt: Contents differ\n")
    );
}

// Lines from tar 1.35 (debian:stable-slim).
#[test]
fn compare_calls_a_member_what_the_archive_calls_it() {
    let mut host = two();
    let mut entry = file("a.txt", 2, None);
    entry["name"] = json!("./a.txt");
    entry["mtime"] = json!(100);
    entry["mode"] = json!(0o644);
    let root = json!({"name": "./", "kind": "dir", "mode": 0o755, "mtime": 100});
    packed(&mut host, json!([root, entry]));
    host.directories.push("/out".into());
    host.modes.insert("/out".into(), 0o755);
    host.files.insert("/out/a.txt".into(), "one\n".into());
    host.mtimes.insert("/out/a.txt".into(), 100);
    host.modes.insert("/out/a.txt".into(), 0o644);
    assert_eq!(
        compared(&mut host, json!({})),
        (0, String::new(), String::new())
    );
    host.modes.insert("/out".into(), 0o700);
    host.files.insert("/out/a.txt".into(), "ONE\n".into());
    assert_eq!(
        compared(&mut host, json!({})),
        (
            1,
            ".: Mode differs\n./a.txt: Contents differ\n".to_owned(),
            String::new()
        )
    );
    host.files.remove("/out/a.txt");
    assert_eq!(
        compared(&mut host, json!({})),
        (
            1,
            ".: Mode differs\n".to_owned(),
            "tar: ./a.txt: Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
    host.files.insert("/out/a.txt".into(), "ONE\n".into());
    assert_eq!(
        compared(
            &mut host,
            json!({"typed": [["diff", ""], ["strip_components", "1"]]})
        ),
        (
            1,
            "a.txt: Contents differ\n".to_owned(),
            "tar: : Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
}

#[test]
fn a_directory_is_held_to_its_type_and_mode_and_a_link_to_what_it_holds() {
    let mut host = Host::default();
    let members = json!([
        {"name": "d/", "kind": "dir", "mode": 0o755, "mtime": 100},
        {"name": "l", "kind": "link", "target": "a.txt"},
    ]);
    packed(&mut host, members);
    host.directories.push("/out/d".into());
    host.modes.insert("/out/d".into(), 0o755);
    host.mtimes.insert("/out/d".into(), 999);
    host.links.insert("/out/l".into(), "a.txt".into());
    assert_eq!(
        compared(&mut host, json!({})),
        (0, String::new(), String::new())
    );
    host.modes.insert("/out/d".into(), 0o700);
    host.links.insert("/out/l".into(), "b.txt".into());
    assert_eq!(
        compared(&mut host, json!({})),
        (
            1,
            "d: Mode differs\nl: Symlink differs\n".to_owned(),
            String::new()
        )
    );
    host.links.clear();
    host.directories.clear();
    assert_eq!(
        compared(&mut host, json!({})),
        (
            1,
            String::new(),
            "tar: d: Warning: Cannot stat: No such file or directory\n\
             tar: l: Warning: Cannot readlink: No such file or directory\n"
                .to_owned()
        )
    );
    host.files.insert("/out/l".into(), "x".into());
    host.files.insert("/out/d".into(), "x".into());
    assert_eq!(
        compared(&mut host, json!({})),
        (
            2,
            "d: File type differs\n".to_owned(),
            "tar: l: Cannot readlink: Invalid argument\n\
             tar: Exiting with failure status due to previous errors\n"
                .to_owned()
        )
    );
}

/// `a.tar` holding the file `f` and `h`, a hard link member whose target
/// is `target`, with `f` standing where `-d` looks for it.
fn hard_linked(target: &str) -> Host {
    let mut tar = header::encode(b"f", Kind::File, 2, b"", &header::Stamp::default());
    tar.extend_from_slice(b"x\n");
    tar.resize(2 * BLOCK, 0);
    let mut hard = header::encode(
        b"h",
        Kind::File,
        0,
        target.as_bytes(),
        &header::Stamp::default(),
    );
    hard[156] = b'1';
    hard[148..156].copy_from_slice(b"        ");
    let sum: u32 = hard.iter().map(|&b| u32::from(b)).sum();
    hard[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    tar.extend(hard);
    tar.extend(vec![0; 2 * BLOCK]);
    let mut host = Host::default();
    host.files.insert("a.tar".into(), tar);
    host.files.insert("/out/f".into(), "x\n".into());
    host
}

// Lines from tar 1.35 (debian:stable-slim).
#[test]
fn a_hard_link_is_held_to_both_its_names_leading_to_one_file() {
    let said = |host: &mut Host, options: Json| {
        let (status, out, err) = compared(host, options);
        (status, out, err.replace("tar: ", "| "))
    };
    let mut host = hard_linked("f");
    assert_eq!(
        said(&mut host, json!({"verbose": true})),
        (
            1,
            "f\nh\n".to_owned(),
            "| h: Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
    host.files.insert("/out/h".into(), "x\n".into());
    assert_eq!(
        said(&mut host, json!({})),
        (1, "h: Not linked to f\n".to_owned(), String::new())
    );
    assert_eq!(
        said(&mut host, json!({"to_stdout": true})),
        (1, String::new(), "h: Not linked to f\n".to_owned())
    );
    host.files.remove("/out/h");
    host.links.insert("/out/h".into(), "f".into());
    assert_eq!(
        said(&mut host, json!({})),
        (1, "h: Not linked to f\n".to_owned(), String::new())
    );
    assert_eq!(said(&mut host, json!({"dereference": true})).0, 0);
    host.links.insert("/out/h".into(), "nope".into());
    assert_eq!(
        said(&mut host, json!({})),
        (1, "h: Not linked to f\n".to_owned(), String::new())
    );
    assert_eq!(
        said(&mut host, json!({"dereference": true})),
        (
            1,
            String::new(),
            "| h: Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
    host.links.insert("/out/h".into(), "f".into());
    host.files.remove("/out/f");
    host.files.insert("/out/d/f".into(), "x\n".into());
    host.links.insert("/out/f".into(), "d/f".into());
    host.links.insert("/out/h".into(), "/out/d/f".into());
    assert_eq!(said(&mut host, json!({"dereference": true})).0, 0);
    host.links.clear();
    host.files.insert("/out/h".into(), "x\n".into());
    assert_eq!(
        said(&mut host, json!({"selectors": ["h"]})),
        (
            1,
            String::new(),
            "| f: Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
}

#[test]
fn a_stat_that_fails_but_for_a_missing_name_is_an_error() {
    let stamp = header::Stamp::default();
    let mut tar = header::encode(b"denied/f", Kind::File, 2, b"", &stamp);
    tar.extend_from_slice(b"x\n");
    tar.resize(2 * BLOCK, 0);
    tar.extend(header::encode(b"denied/l", Kind::Link, 0, b"x", &stamp));
    let mut hard = header::encode(b"denied/h", Kind::File, 0, b"denied/f", &stamp);
    hard[156] = b'1';
    hard[148..156].copy_from_slice(b"        ");
    let sum: u32 = hard.iter().map(|&b| u32::from(b)).sum();
    hard[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    tar.extend(hard);
    tar.extend(vec![0; 2 * BLOCK]);
    let mut host = Host::default();
    host.files.insert("a.tar".into(), tar);
    assert_eq!(
        compared(&mut host, json!({})),
        (
            2,
            String::new(),
            "tar: denied/f: Cannot stat: Permission denied\n\
             tar: denied/l: Cannot readlink: Permission denied\n\
             tar: denied/h: Cannot stat: Permission denied\n\
             tar: Exiting with failure status due to previous errors\n"
                .to_owned()
        )
    );
}

#[test]
fn a_hard_links_target_lands_where_a_name_would() {
    let mut host = hard_linked("/f");
    host.links.insert("/out/h".into(), "f".into());
    assert_eq!(
        compared(&mut host, json!({"dereference": true})),
        (
            0,
            String::new(),
            "tar: Removing leading `/' from hard link targets\n".to_owned()
        )
    );
    assert_eq!(
        compared(&mut host, json!({"dereference": true, "absolute": true})),
        (
            1,
            String::new(),
            "tar: /f: Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
    let mut host = hard_linked("f");
    host.files.insert("/out/q/f".into(), "x\n".into());
    host.files.insert("/out/q/h".into(), "x\n".into());
    host.links.insert("/out/h".into(), "q/f".into());
    for (expression, expected) in [
        ("s,^,q/,", "q/h: Not linked to q/f\n"),
        ("s,^,q/,R", "h: Not linked to q/f\n"),
    ] {
        let typed = json!([["diff", ""], ["transform", expression]]);
        assert_eq!(
            compared(&mut host, json!({"typed": typed})),
            (1, expected.to_owned(), String::new()),
            "{expression}"
        );
    }
    let typed = json!([["diff", ""], ["transform", "s,^,q/,H"]]);
    host.links.insert("/out/q/h".into(), "../f".into());
    host.files.remove("/out/q/h");
    assert_eq!(
        compared(&mut host, json!({"typed": typed, "dereference": true})).0,
        0
    );
}

#[test]
fn under_dereference_a_link_in_a_members_place_stands_for_what_it_leads_to() {
    let mut host = standing();
    host.files.remove("/out/b.txt");
    host.links.insert("/out/b.txt".into(), "a.txt".into());
    host.files.insert("/out/a.txt".into(), "two\n".into());
    assert_eq!(
        compared(&mut host, json!({"selectors": ["b.txt"]})),
        (1, "b.txt: File type differs\n".to_owned(), String::new())
    );
    assert_eq!(
        compared(
            &mut host,
            json!({"selectors": ["b.txt"], "dereference": true})
        ),
        (0, String::new(), String::new())
    );
    host.modes.insert("/out/a.txt".into(), 0o600);
    assert_eq!(
        compared(
            &mut host,
            json!({"selectors": ["b.txt"], "dereference": true})
        ),
        (1, "b.txt: Mode differs\n".to_owned(), String::new())
    );
    host.links.insert("/out/b.txt".into(), "nope".into());
    assert_eq!(
        compared(&mut host, json!({"selectors": ["b.txt"]})),
        (1, "b.txt: File type differs\n".to_owned(), String::new())
    );
    assert_eq!(
        compared(
            &mut host,
            json!({"selectors": ["b.txt"], "dereference": true})
        ),
        (
            1,
            String::new(),
            "tar: b.txt: Warning: Cannot stat: No such file or directory\n".to_owned()
        )
    );
}

/// `a.tar` holding `a.txt` and `b.tar` holding `b.txt`.
fn pair() -> Host {
    let mut host = two();
    packed(&mut host, json!([file("a.txt", 2, None)]));
    let other = json!({"archive": "b.tar", "output": "b.tar", "members": [file("b.txt", 2, None)]});
    assert_eq!(run(&mut host, other).0, 0);
    host
}

fn joined(host: &mut Host, archives: &[&str]) -> (i32, String, String) {
    let config = json!({
        "mode": "catenate",
        "archive": "a.tar",
        "output": "a.tar",
        "archives": archives,
        "places": archives,
    });
    run(host, config)
}

#[test]
fn catenate_adds_each_archives_blocks_where_the_end_marker_stood() {
    let mut host = pair();
    assert_eq!(
        joined(&mut host, &["b.tar"]),
        (0, String::new(), String::new())
    );
    assert_eq!(names_in(&mut host), "a.txt\nb.txt\n");
    assert_eq!(host.files["a.tar"].len(), 2 * RECORD);
    let mut twice = pair();
    assert_eq!(joined(&mut twice, &["a.tar"]).0, 0);
    assert_eq!(names_in(&mut twice), "a.txt\na.txt\n");
    assert_eq!(twice.files["a.tar"].len(), 2 * RECORD);
    let mut none = pair();
    let before = none.files["a.tar"].clone();
    assert_eq!(joined(&mut none, &[]).0, 0);
    assert_eq!(none.files["a.tar"], before);
    let mut fresh = pair();
    fresh.files.remove("a.tar");
    assert_eq!(joined(&mut fresh, &["b.tar"]).0, 0);
    assert_eq!(names_in(&mut fresh), "b.txt\n");
    assert_eq!(fresh.files["a.tar"].len(), 2 * RECORD);
}

#[test]
fn an_operand_that_fails_partway_leaves_the_archive_alone() {
    let mut host = pair();
    let before = host.files["a.tar"].clone();
    let fault = Fault {
        after: BLOCK,
        errno: "EIO",
        text: "Input/output error",
    };
    host.faults.insert("b.tar".into(), fault);
    let (status, _, err) = joined(&mut host, &["b.tar"]);
    assert_eq!(
        (status, err.as_str()),
        (
            2,
            "tar: b.tar: Cannot read: Input/output error\n\
             tar: Error is not recoverable: exiting now\n"
        )
    );
    assert_eq!(host.files["a.tar"], before);
}

#[test]
fn what_the_lists_said_goes_first_and_fails_a_run_that_plans_no_member() {
    const SAID: &str = "tar: list:1: unrecognized option";
    const END: &str = "tar: Exiting with failure status due to previous errors";
    let heard = json!({"notices": [SAID], "status": 2});
    let both = format!("{SAID}\n{END}\n");
    let mut host = pair();
    let mut config = json!({
        "mode": "catenate",
        "archive": "a.tar",
        "output": "a.tar",
        "archives": ["b.tar"],
        "places": ["b.tar"],
    });
    config["notices"] = heard["notices"].clone();
    config["status"] = heard["status"].clone();
    assert_eq!(run(&mut host, config), (2, String::new(), both.clone()));
    let tar = host.files["a.tar"].clone();
    assert_eq!(
        read(&mut host, &tar, heard.clone()),
        (2, "a.txt\nb.txt\n".into(), both.clone())
    );
    let mut config = json!({
        "mode": "delete",
        "archive": "a.tar",
        "output": "a.tar",
        "selectors": ["a.txt"],
    });
    config["notices"] = heard["notices"].clone();
    config["status"] = heard["status"].clone();
    assert_eq!(run(&mut host, config), (2, String::new(), both));
    assert_eq!(names_in(&mut host), "b.txt\n");
    let missing = json!({"mode": "list", "archive": "none.tar", "notices": [SAID], "status": 2});
    let (status, _, err) = run(&mut host, missing);
    assert_eq!(status, 2);
    assert!(
        err.starts_with(&format!("{SAID}\ntar: none.tar: Cannot open")),
        "{err}"
    );
}

#[test]
fn an_archive_added_whole_keeps_its_end_marker() {
    let mut host = pair();
    let third = json!({"archive": "c.tar", "output": "c.tar", "members": [file("a.txt", 2, None)]});
    assert_eq!(run(&mut host, third).0, 0);
    assert_eq!(joined(&mut host, &["b.tar", "c.tar"]).0, 0);
    assert_eq!(names_in(&mut host), "a.txt\nb.txt\n");
    assert_eq!(host.files["a.tar"].len(), 3 * RECORD);
}

#[test]
fn a_short_last_block_is_not_added_and_a_missing_archive_is_said() {
    let mut host = pair();
    host.files.insert("short".into(), vec![b'x'; 600]);
    host.files.insert("tiny".into(), b"x\n".to_vec());
    assert_eq!(joined(&mut host, &["tiny"]).0, 0);
    assert_eq!(names_in(&mut host), "a.txt\n");
    assert_eq!(joined(&mut host, &["short"]).0, 0);
    let tar = &host.files["a.tar"];
    assert_eq!(tar.len(), RECORD);
    assert_eq!(tar[2 * BLOCK..3 * BLOCK], [b'x'; BLOCK]);
    assert!(tar[3 * BLOCK..].iter().all(|&byte| byte == 0));
    let mut missing = pair();
    let (status, _, err) = joined(&mut missing, &["missing.tar", "b.tar"]);
    assert_eq!(
        (status, err.as_str()),
        (
            2,
            "tar: missing.tar: Cannot open: No such file or directory\n\
             tar: Exiting with failure status due to previous errors\n"
        )
    );
    assert_eq!(names_in(&mut missing), "a.txt\nb.txt\n");
    let mut folder = pair();
    folder.directories.push("d".into());
    let before = folder.files["a.tar"].clone();
    let (status, _, err) = joined(&mut folder, &["d", "b.tar"]);
    assert_eq!(
        (status, err.as_str()),
        (
            2,
            "tar: d: Cannot read: Is a directory\ntar: Error is not recoverable: exiting now\n"
        )
    );
    assert_eq!(folder.files["a.tar"], before);
}

/// A link's header: `flag` is `2` for a symbolic one and `1` for a hard one.
fn link(name: &str, target: &str, flag: u8) -> Vec<u8> {
    let stamp = header::Stamp::default();
    let mut out = header::encode(name.as_bytes(), Kind::Link, 0, target.as_bytes(), &stamp);
    out[156] = flag;
    out[148..156].fill(b' ');
    let sum: u32 = out.iter().map(|&b| u32::from(b)).sum();
    out[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    out
}

#[test]
fn a_link_member_is_extracted_as_tar_extracts_it() {
    // GNU tar 1.34: a link that leaves the folder is made last, and nothing
    // is written through it.
    let tar = [
        member("a", (0, b"")),
        link("rel", "a", b'2'),
        link("out", "/etc/x", b'2'),
        member("out/in", (0, b"")),
        link("hard", "a", b'1'),
        link("none", "gone", b'1'),
        vec![0; 2 * BLOCK],
    ]
    .concat();
    let mut host = Host::default();
    host.files.insert("/out/rel".into(), b"old".to_vec());
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract"}));
    assert_eq!(status, 2);
    assert_eq!(
        err,
        "tar: out/in: Cannot open: Not a directory\n\
         tar: none: Cannot hard link to 'gone': No such file or directory\n\
         tar: Exiting with failure status due to previous errors\n"
    );
    assert_eq!(
        (&host.links["/out/rel"][..], &host.links["/out/out"][..]),
        ("a", "/etc/x")
    );
    assert_eq!(host.files["/out/hard"], b"hello\n");
    assert!(!host.files.contains_key("/out/rel"));
}

#[test]
fn a_kept_file_refuses_a_link() {
    let mut host = Host::default();
    host.files.insert("/out/rel".into(), b"old".to_vec());
    let tar = [link("rel", "a", b'2'), vec![0; 2 * BLOCK]].concat();
    let typed = json!([["extract", ""], ["keep_old_files", ""]]);
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract", "typed": typed}));
    assert_eq!(status, 2);
    assert!(
        err.starts_with("tar: rel: Cannot create symlink to 'a': File exists\n"),
        "{err}"
    );
    assert_eq!(host.files["/out/rel"], b"old");
}

/// An extraction of these members into a host, with `-k` or not.
fn extracted(host: &mut Host, members: &[Vec<u8>], keep: bool) -> (i32, String) {
    let tar = [members.concat(), vec![0; 2 * BLOCK]].concat();
    let typed = if keep {
        json!([["extract", ""], ["keep_old_files", ""]])
    } else {
        json!([["extract", ""]])
    };
    let (status, _, err) = read(host, &tar, json!({"mode": "extract", "typed": typed}));
    let end = "tar: Exiting with failure status due to previous errors\n";
    (status, err.replace(end, ""))
}

// Each answer below is GNU tar 1.35's.
#[test]
fn a_link_and_a_later_member_of_its_name_land_as_tar_lands_them() {
    let exists = |line: &str| (2, format!("tar: x: Cannot {line}: File exists\n"));
    let quiet = (0, String::new());
    let text = || member("x", (0, b""));
    let to = |target: &str| link("x", target, b'2');
    let refused = "create symlink to 'second'";
    let cases = [
        // A link that can lead out of the root keeps its place.
        (to("/first"), to("second"), "/first", exists(refused)),
        (to("/first"), to("/third"), "/first", quiet.clone()),
        (to("/first"), text(), "/first", exists("open")),
        // Any other gives it up.
        (to("first"), to("second"), "second", exists(refused)),
        (to("first"), to("/third"), "/third", exists("open")),
        (to("first"), text(), "", exists("open")),
    ];
    for (first, later, holds, kept) in cases {
        let first_holds = host_link(&first);
        let members = [first, later];
        let mut host = Host::default();
        assert_eq!(extracted(&mut host, &members, false), quiet);
        let held = host.links.get("/out/x").map_or("", |target| &target[..]);
        assert_eq!(held, holds);
        assert_eq!(host.files.contains_key("/out/x"), holds.is_empty());
        let mut host = Host::default();
        assert_eq!(extracted(&mut host, &members, true), kept);
        assert_eq!(host.links["/out/x"], first_holds);
    }
    let mut host = Host::default();
    host.files.insert("/out/x".into(), b"old".to_vec());
    assert_eq!(extracted(&mut host, &[to("/first")], true), exists("open"));
    assert_eq!(host.files["/out/x"], b"old");
}

/// What a link member's header says it holds.
fn host_link(header: &[u8]) -> String {
    let target = header[157..257].split(|&b| b == 0).next();
    String::from_utf8_lossy(target.unwrap_or_default()).into_owned()
}

#[test]
fn a_hard_link_to_a_link_is_that_link() {
    let mut host = Host::default();
    let members = [link("x", "a", b'2'), link("y", "x", b'1')];
    assert_eq!(extracted(&mut host, &members, false), (0, String::new()));
    assert_eq!(
        (&host.links["/out/x"][..], &host.links["/out/y"][..]),
        ("a", "a")
    );
}

// GNU tar 1.35 finds the member a hard link names as it places members,
// `.` and empty components left out.
#[test]
fn a_hard_link_finds_a_member_named_with_dots_and_doubled_slashes() {
    let mut host = Host::default();
    let members = [
        member("./a", (0, b"")),
        link("./s", "a", b'2'),
        link("./h", "./s", b'1'),
        link("./g", ".//a", b'1'),
    ];
    assert_eq!(extracted(&mut host, &members, false), (0, String::new()));
    assert_eq!(
        (&host.links["/out/h"][..], &host.files["/out/g"][..]),
        ("a", &b"hello\n"[..])
    );
}

// Making a link changes its directory's time on a disk, an empty directory's
// place taken or not; GNU tar 1.35 leaves the directory the archive's time.
#[test]
fn a_link_leaves_its_directory_the_time_the_archive_gave_it() {
    let dir = |name: &str| {
        let stamp = header::Stamp {
            mtime: 1_577_836_800,
            ..Default::default()
        };
        header::encode(name.as_bytes(), Kind::Dir, 0, b"", &stamp)
    };
    for target in ["target", "/victim"] {
        for over in [false, true] {
            let mut host = Host::default();
            host.directories.push("/victim".into());
            let mut members = vec![dir("p/")];
            if over {
                members.push(dir("p/x/"));
            }
            members.push(link("p/x", target, b'2'));
            assert_eq!(extracted(&mut host, &members, false), (0, String::new()));
            assert_eq!(
                (&host.links["/out/p/x"][..], host.mtimes["/out/p"]),
                (target, 1_577_836_800)
            );
        }
    }
}

#[test]
fn a_link_takes_an_empty_directory_s_place_and_changes_nothing_it_leads_to() {
    let dir = |name: &str| {
        let stamp = header::Stamp {
            mode: Some(0o700),
            ..Default::default()
        };
        header::encode(name.as_bytes(), Kind::Dir, 0, b"", &stamp)
    };
    for target in ["/victim", "other"] {
        let mut host = Host::default();
        host.directories.push("/victim".into());
        host.directories.push("/out/other".into());
        let members = [dir("d/"), link("d", target, b'2')];
        assert_eq!(extracted(&mut host, &members, false), (0, String::new()));
        assert_eq!(host.links["/out/d"], target);
        assert!(
            host.modes
                .keys()
                .chain(host.mtimes.keys())
                .all(|path| path == "/out/d")
        );
    }
    let mut host = Host::default();
    let members = [
        dir("d/"),
        member("d/in", (0, b"")),
        link("d", "/victim", b'2'),
    ];
    let (status, err) = extracted(&mut host, &members, false);
    assert_eq!(
        (status, &err[..]),
        (
            2,
            "tar: d: Cannot create symlink to '/victim': File exists\n"
        )
    );
    assert!(host.links.is_empty());
}

#[test]
fn a_hard_link_is_renamed_by_its_own_rules_and_read_from_the_root() {
    let tar = [member("a", (0, b"")), link("hard", "a", b'1')];
    let tar = [tar.concat(), vec![0; 2 * BLOCK]].concat();
    let mut host = Host::default();
    let typed = json!([["extract", ""], ["transform", "s/^a$/b/RS"]]);
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract", "typed": typed}));
    assert_eq!(status, 2);
    assert!(
        err.starts_with("tar: hard: Cannot hard link to 'b': No such file or directory\n"),
        "{err}"
    );
    let mut host = Host::default();
    host.files.insert("/out/a".into(), b"standing".to_vec());
    let typed = json!([["extract", ""], ["one_top_level", "top"]]);
    let (status, _, _) = read(&mut host, &tar, json!({"mode": "extract", "typed": typed}));
    assert_eq!(status, 0);
    assert_eq!(host.files["/out/top/hard"], b"standing");
}

/// One member's header and its data, padded to a whole block.
fn entry(name: &str, data: &[u8]) -> Vec<u8> {
    let stamp = header::Stamp::default();
    let mut out = header::encode(name.as_bytes(), Kind::File, data.len() as u64, b"", &stamp);
    out.extend_from_slice(data);
    out.resize(out.len().div_ceil(BLOCK) * BLOCK, 0);
    out
}

#[test]
fn a_listing_opens_the_archive_past_a_large_member() {
    // A host that knows the archive's length opens it again past a member's
    // data, as GNU's tar seeks a regular file, so the listing reads the
    // headers and not the data between them.
    let big = vec![b'x'; 600 * 1024];
    let tar = [
        entry("a.txt", b"one\n"),
        entry("big.bin", &big),
        entry("c.txt", b"three\n"),
        vec![0; 2 * BLOCK],
    ]
    .concat();
    let mut host = Host::with(&[], "");
    let (status, out, err) = read(&mut host, &tar, json!({}));
    assert_eq!(
        (status, out.as_str(), err.as_str()),
        (0, "a.txt\nbig.bin\nc.txt\n", "")
    );
    assert!(
        host.sent < 300 * 1024,
        "sent {} of {}",
        host.sent,
        tar.len()
    );
    host.sent = 0;
    let (status, _, err) = read(&mut host, &tar, json!({"mode": "extract"}));
    assert_eq!((status, err.as_str()), (0, ""));
    assert_eq!(host.files["/out/big.bin"], big);
    assert_eq!(host.files["/out/c.txt"], b"three\n");
}

#[test]
fn a_skip_past_the_archives_end_reads_through_to_it() {
    // A member whose data runs past the archive's end is read through, so
    // the end it meets is the one a read meets.
    let big = vec![b'x'; 600 * 1024];
    let whole = [entry("a.txt", b"one\n"), entry("big.bin", &big)].concat();
    let cut = &whole[..whole.len() - 100 * 1024];
    let mut host = Host::with(&[], "");
    let (status, out, err) = read(&mut host, cut, json!({}));
    assert_eq!(status, 2);
    assert_eq!(out, "a.txt\nbig.bin\n");
    assert!(err.contains("Unexpected EOF in archive"), "{err}");
}
