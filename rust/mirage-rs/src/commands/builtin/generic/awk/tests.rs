use std::collections::HashMap;

use serde_json::json;

use crate::host::Host;

struct Run {
    out: String,
    err: String,
    /// Both, as one place shows them written.
    merged: String,
    status: i32,
    files: HashMap<String, Vec<u8>>,
}

fn run_with(program: &str, operands: &[&str], stdin: &str, files: &[(&str, &str)]) -> Run {
    run_config(
        json!({"program": program, "operands": operands}),
        stdin,
        files,
    )
}

fn run_config(config: serde_json::Value, stdin: &str, files: &[(&str, &str)]) -> Run {
    let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
    let mut host = Host::with(files, stdin);
    let status = host.drive(stream.as_mut());
    host.commit(None);
    Run {
        out: String::from_utf8_lossy(&host.out).into_owned(),
        err: String::from_utf8_lossy(&host.err).into_owned(),
        merged: String::from_utf8_lossy(&host.merged).into_owned(),
        status,
        files: host.files,
    }
}

fn run(program: &str, stdin: &str) -> String {
    let run = run_with(program, &[], stdin, &[]);
    assert_eq!(run.err, "", "{program}");
    run.out
}

#[test]
fn fields_records_and_arithmetic() {
    assert_eq!(run("{print $2}", "a b c\nd e f\n"), "b\ne\n");
    assert_eq!(run("{s+=$1} END{print s}", "1\n2\n3.5\n"), "6.5\n");
    assert_eq!(run("{print NF, $NF}", "  a   b \n\n"), "2 b\n0 \n");
    assert_eq!(
        run(
            "BEGIN{print 7/2, 7%3, 2^10, 2**3, -2^2, 1e3, 0.1+0.2, 1/3, 100000*100000, 2^53+1}",
            ""
        ),
        "3.5 1 1024 8 -4 1000 0.3 0.333333 10000000000 9007199254740992\n"
    );
    assert_eq!(
        run("BEGIN{i=5; print i++, i, ++i, i--, --i}", ""),
        "5 6 7 7 5\n"
    );
    assert_eq!(
        run(
            "BEGIN{s=1; s += (s=5); print s; t=1; t += t++; print t; $0=\"1 2\"; $1 += ($1=5); print $1; a[1]=1; a[1] += (a[1]=5); print a[1]; NR=1; NR += (NR=5); print NR}",
            ""
        ),
        "10\n3\n10\n10\n10\n"
    );
    assert_eq!(
        run("{$1 += ($1=5); x=2; x *= (x+=1); print $0, x}", "1 2\n"),
        "10 2 9\n"
    );
    assert_eq!(
        run("BEGIN{i=1; a[i++] += 5; print i, a[1], a[2]}", ""),
        "2 5 \n"
    );
    assert_eq!(
        run("{i=1; $(i++) += 2; print i, $0}", "a b c\n"),
        "2 2 b c\n"
    );
    assert_eq!(
        run(
            "BEGIN{a[1] += (1 in a); b[\"k\"]=\"01\"; b[\"k\"] += length(b[\"k\"]); c[1] += length(c); print a[1], b[\"k\"], c[1]}",
            ""
        ),
        "1 3 1\n"
    );
    assert_eq!(run("{$4 += NF; print NF; print}", "a b\n"), "4\na b  2\n");
    assert_eq!(run("{$2=\"X\"; print}", "a b c\n"), "a X c\n");
    assert_eq!(run("{NF=2; print}", "a b c\n"), "a b\n");
    assert_eq!(run("BEGIN{OFS=\"-\"} {$1=$1; print}", "a b\n"), "a-b\n");
    assert_eq!(
        run("{print $(NF-1), $NF-1, $(1), $NR}", "5 6 7\n1 2 3\n"),
        "6 6 5 5\n2 2 1 2\n"
    );
}

#[test]
fn values_compare_as_posix_says() {
    assert_eq!(
        run(
            "{print ($1==10), ($1<9), ($1==\"10\"), ($2<$1)}",
            "10 9\n10.0 abc\n+10 1e1\n"
        ),
        "1 0 1 1\n1 0 0 0\n1 0 0 0\n"
    );
    assert_eq!(
        run(
            "BEGIN{print x+0, \"[\" x \"]\", length(x), (x==0), (x==\"\"); if(!x)print \"falsy\"}",
            ""
        ),
        "0 [] 0 1 1\nfalsy\n"
    );
    assert_eq!(
        run(
            "{print $1+0}",
            "12abc\n.5\n1e3\n0x1A\n-7.\n+3\n  42  \n1e\n"
        ),
        "12\n0.5\n1000\n0\n-7\n3\n42\n1\n"
    );
}

#[test]
fn formats_numbers_and_printf() {
    assert_eq!(
        run(
            "BEGIN{x=3.14159265; print x; OFMT=\"%.2f\"; print x, x\"\"; CONVFMT=\"%.3f\"; print x\"\"; a[x]=1; for(k in a)print k; print 17, 17.0, 1e6, 1e16, 123456789012}",
            ""
        ),
        "3.14159\n3.14 3.14159\n3.142\n3.142\n17 17 1000000 10000000000000000 123456789012\n"
    );
    assert_eq!(
        run(
            "BEGIN{printf \"%d|%5d|%-5d|%05d|%+d|% d\\n\", 42,42,42,42,42,42; printf \"%s|%10s|%-10s|%.2s\\n\",\"hi\",\"hi\",\"hi\",\"hello\"; printf \"%f|%.2f|%10.3f|%e|%.3e|%g|%G\\n\",3.14159,3.14159,3.14159,31415.9,31415.9,0.00001234,1e20; printf \"%x|%X|%o|%#x|%#o|%c|%c|%%\\n\",255,255,8,255,8,65,\"hello\"; printf \"%i|%5.1f|%-8.3e|\\n\", 3.99, 2.25, 12345.6789; printf \"%*d|%-*d|%.*f\\n\", 5, 42, 5, 42, 2, 3.14159; x=sprintf(\"%03d-%s\", 7, \"a\"); print x}",
            ""
        ),
        "42|   42|42   |00042|+42| 42\nhi|        hi|hi        |he\n3.141590|3.14|     3.142|3.141590e+04|3.142e+04|1.234e-05|1E+20\nff|FF|10|0xff|010|A|h|%\n3|  2.2|1.235e+04|\n   42|42   |3.14\n007-a\n"
    );
    assert_eq!(
        run(
            "BEGIN{printf \"%d %x\\n\", -1, -1; printf \"%5\"; print \"\"; printf \"%z\\n\"}",
            ""
        ),
        "-1 ffffffffffffffff\n%\n%z\n"
    );
    assert_eq!(
        run("BEGIN{print log(-1), -log(0), int(-3.9)}", ""),
        "nan inf -3\n"
    );
}

#[test]
fn strings_and_regexes() {
    assert_eq!(
        run(
            "BEGIN{s=\"hello world\"; print substr(s,1,5); print substr(s,7); print substr(s,0,3); print substr(s,-1,3); print substr(s,5,100); print \"[\" substr(s,20) \"]\"; print substr(s,2.7,2.5)}",
            ""
        ),
        "hello\nworld\nhel\nhel\no world\n[]\nel\n"
    );
    assert_eq!(
        run(
            "BEGIN{print index(\"hello\",\"ll\"), index(\"hello\",\"z\"); print match(\"foobar\",/o+/), RSTART, RLENGTH; print match(\"x\",/y/), RSTART, RLENGTH}",
            ""
        ),
        "3 0\n2 2 2\n0 0 -1\n"
    );
    assert_eq!(
        run(
            "BEGIN{n=split(\"a:b:c\",p,\":\"); print n,p[1],p[3]; n=split(\"  a  b \",q); print n,q[1],q[2]; n=split(\"a1b22c\",r,/[0-9]+/); print n,r[3]; n=split(\"\",e); print n; n=split(\"abc\",ch,\"\"); print n,ch[2]}",
            ""
        ),
        "3 a c\n2 a b\n3 c\n0\n3 b\n"
    );
    assert_eq!(
        run(
            "{n=gsub(/o/,\"0\"); print n, $0} END{s=\"aaa\"; sub(/a/,\"[&]\",s); print s; t=\"a.b.c\"; gsub(/\\./,\"\\\\&\",t); print t; u=\"hello\"; gsub(/l*/,\"-\",u); print u}",
            "foo boo\nbar\n"
        ),
        "4 f00 b00\n0 bar\n[a]aa\na&b&c\n-h-e-o-\n"
    );
    assert_eq!(
        run("{print toupper($1), tolower(\"ABC\")}", "alice x\n"),
        "ALICE abc\n"
    );
    assert_eq!(run("$0 ~ /a{2}/", "aa\na\n"), "aa\n");
    assert_eq!(run("{gsub(/\\302\\240/, \" \")}1", "A\u{a0}B\n"), "A B\n");
    assert_eq!(run("{gsub(/^a.*z|b|z/, \"_\")}1", "baXz\n"), "_aX_\n");
    assert_eq!(
        run("{print match($0, /ab|abcd/), RLENGTH}", "xabcd\n"),
        "2 4\n"
    );
    assert_eq!(
        run("BEGIN{print \"ab\\\ncd\"} /x\\\n/{print \"hit\"}", "x\n"),
        "abcd\nhit\n"
    );
}

#[test]
fn records_follow_rs() {
    assert_eq!(
        run("BEGIN{RS=\":\"} {print NR\": \"$0}", "a:b"),
        "1: a\n2: b\n"
    );
    assert_eq!(
        run(
            "BEGIN{RS=\"\"} {print NR\": \"NF\" \"$1\"-\"$NF}",
            "\n\na b\nc\n\n\nd e\n"
        ),
        "1: 3 a-c\n2: 2 d-e\n"
    );
    assert_eq!(
        run("BEGIN{RS=\"[0-9]+\"} {print NR\": \"$0}", "a12b345c"),
        "1: a\n2: b\n3: c\n"
    );
    assert_eq!(
        run("{print NR\": [\"$0\"]\"; RS=\"2\"}", "a\nb2c2d\n"),
        "1: [a]\n2: [b]\n3: [c]\n4: [d\n]\n"
    );
}

#[test]
fn control_flow_functions_and_arrays() {
    assert_eq!(
        run(
            "BEGIN{while(i<5){i++; if(i==2)continue; if(i==4)break; print i}}",
            ""
        ),
        "1\n3\n"
    );
    assert_eq!(run("BEGIN{do{print i++}while(i<3)}", ""), "0\n1\n2\n");
    assert_eq!(
        run(
            "function fact(n){return n<=1?1:n*fact(n-1)} function greet(who,  tmp){tmp=\"hi \"who; return tmp} BEGIN{print fact(10), greet(\"bob\"), tmp==\"\"}",
            ""
        ),
        "3628800 hi bob 1\n"
    );
    assert_eq!(
        run(
            "function fill(arr,n,  i){for(i=1;i<=n;i++)arr[i]=i*i} function sum(arr,  k,t){for(k in arr)t+=arr[k]; return t} BEGIN{fill(sq,4); print sum(sq), length(sq)}",
            ""
        ),
        "30 4\n"
    );
    assert_eq!(
        run(
            "BEGIN{a[1,2]=3; for(k in a){split(k,p,SUBSEP); print p[1], p[2], a[k]}; if((1,2) in a)print \"in\"}",
            ""
        ),
        "1 2 3\nin\n"
    );
    assert_eq!(run("!seen[$1]++", "a\nb\na\n"), "a\nb\n");
    assert_eq!(run("NR==2,NR==3 {print $1}", "a\nb\nc\nd\n"), "b\nc\n");
    let deep = run_with("function f(n){return f(n+1)} BEGIN{f(1)}", &[], "", &[]);
    assert_eq!(deep.err, "awk: function f nested deeper than 100 calls\n");
    assert_eq!(deep.status, 2);
}

#[test]
fn exit_and_errors() {
    let exited = run_with(
        "NR==2{exit 3} {print $1} END{print \"end\"}",
        &[],
        "a\nb\nc\n",
        &[],
    );
    assert_eq!((exited.out.as_str(), exited.status), ("a\nend\n", 3));
    let begin = run_with(
        "BEGIN{print \"b\"; exit 1} {print} END{print \"e\"}",
        &[],
        "x\n",
        &[],
    );
    assert_eq!((begin.out.as_str(), begin.status), ("b\ne\n", 1));
    let fatal = run_with(
        "BEGIN{print \"pre\"; print 1/0; print \"post\"}",
        &[],
        "",
        &[],
    );
    assert_eq!(
        (fatal.out.as_str(), fatal.err.as_str(), fatal.status),
        ("pre\n", "awk: division by zero\n", 2)
    );
    let syntax = run_with("{print $(}", &[], "a\n", &[]);
    assert_eq!(
        (syntax.err.as_str(), syntax.status),
        ("awk: syntax error at '}': expected an expression\n", 2)
    );
    // A bracket holds its own `/`, so `/[/` runs to the end of the line.
    let regex = run_with("/[/", &[], "a\n", &[]);
    assert_eq!(
        regex.err,
        "awk: line 1: runaway regular expression /[/ ...\n"
    );
    // mawk 1.3.4 names the line a string or expression opened on, and its
    // first ten bytes as typed.
    for (program, said) in [
        (
            "BEGIN{print \"abc}",
            "line 1: runaway string constant \"abc} ...",
        ),
        (
            "BEGIN{print \"12345678901}",
            "line 1: runaway string constant \"1234567890 ...",
        ),
        (
            "BEGIN{print \"ab\\\"c }",
            "line 1: runaway string constant \"ab\\\"c } ...",
        ),
        (
            "BEGIN{print \"abc\\",
            "line 1: runaway string constant \"abc ...",
        ),
        ("BEGIN{print \"", "line 1: runaway string constant \" ..."),
        (
            "BEGIN{x = 1\nprint \"abc\n}",
            "line 2: runaway string constant \"abc ...",
        ),
        ("/abc", "line 1: runaway regular expression /abc ..."),
        ("/ab\\/cd", "line 1: runaway regular expression /ab/cd ..."),
        (
            "/a\\/b\\/c\\/d\\/e\\/f",
            "line 1: runaway regular expression /a/b/c/d/e/ ...",
        ),
        ("/ab\\\ncd", "line 1: runaway regular expression /abcd ..."),
        ("/ab\\\\", "line 1: runaway regular expression /ab\\\\ ..."),
        ("/ab\\", "line 1: runaway regular expression /ab ..."),
        (
            "BEGIN{print \"ab\\\\",
            "line 1: runaway string constant \"ab\\\\ ...",
        ),
        (
            "BEGIN{print \"ab\\\\\\",
            "line 1: runaway string constant \"ab\\\\ ...",
        ),
        (
            "BEGIN{print \"ab\\\ncd\nx",
            "line 1: runaway string constant \"abcd ...",
        ),
        (
            "BEGIN{print \"\\/\\/\\/\\/\\/\\/x",
            "line 1: runaway string constant \"\\/\\/\\/\\/\\/ ...",
        ),
    ] {
        let ran = run_with(program, &[], "", &[]);
        assert_eq!(
            (ran.err.as_str(), ran.status),
            (format!("awk: {said}\n").as_str(), 2),
            "{program}"
        );
    }
    let short = run_with("BEGIN{printf \"%s %s\\n\", \"only\"}", &[], "", &[]);
    assert_eq!(
        short.err,
        "awk: not enough arguments to satisfy format string '%s %s\n'\n"
    );
    let next = run_with("BEGIN{next}", &[], "", &[]);
    assert_eq!(next.err, "awk: next used in a BEGIN action\n");
    for program in [
        "{$5000000=\"x\"}",
        "{NF=5000000}",
        "BEGIN{printf \"%2000000000d\", 1}",
    ] {
        let huge = run_with(program, &[], "a\n", &[]);
        assert_eq!(
            (huge.err.as_str(), huge.status),
            ("awk: out of memory\n", 2),
            "{program}"
        );
    }
    assert_eq!(
        run("BEGIN{printf \"%.2000000000s|\\n\", \"ab\"}", ""),
        "ab|\n"
    );
    let arity = run_with("BEGIN{print substr(\"abc\", 1, 1, 1)}", &[], "", &[]);
    assert_eq!(
        arity.err,
        "awk: too many arguments in call to substr: 4 (maximum 3)\n"
    );
}

#[test]
fn operands_argv_and_getline() {
    let files = [("/b", "1\n2\n"), ("/n", "10\n20\n")];
    let crossed = run_with(
        "FNR==1{getline; print FILENAME, $0, NR, FNR}",
        &["/b", "/n"],
        "",
        &files,
    );
    assert_eq!(crossed.out, "/b 2 2 2\n/n 20 4 2\n");
    let assigned = run_with(
        "{getline; print x, $0, FILENAME}",
        &["/b", "x=5", "/n"],
        "",
        &files,
    );
    assert_eq!(assigned.out, " 2 /b\n5 20 /n\n");
    let argv = run_with(
        "BEGIN{ARGV[1]=\"/n\"} {print FILENAME, $0}",
        &["/b"],
        "",
        &files,
    );
    assert_eq!(argv.out, "/n 10\n/n 20\n");
    let missing = run_with("{getline; print}", &["/b", "/nope"], "", &files);
    assert_eq!(
        (missing.out.as_str(), missing.err.as_str(), missing.status),
        (
            "2\n",
            "awk: cannot open \"/nope\" (No such file or directory)\n",
            2
        )
    );
    let file = run_with(
        "BEGIN{getline a < \"/b\"; getline b < \"/b\"; close(\"/b\"); getline c < \"/b\"; r = (getline d < \"/x\"); print a, b, c, r, close(\"/b\"), close(\"/x\")}",
        &[],
        "",
        &files,
    );
    assert_eq!(file.out, "1 2 1 -1 0 -1\n");
    assert_eq!(
        run(
            "NR==1{getline a < \"-\"; print \"a=\" a} {print}",
            "p\nq\nr\n"
        ),
        "a=\np\nq\nr\n"
    );
    assert_eq!(
        run(
            "BEGIN{getline; print \"B\", $0, NR} {print \"M\", $0, NR}",
            "a\nb\n"
        ),
        "B a 1\nM b 2\n"
    );
    assert_eq!(run("{r=getline; print r, $0, NR}", "a\n"), "0 a 1\n");
}

#[test]
fn commands_pipes_and_files() {
    assert_eq!(run("BEGIN{\"echo hi\" | getline x; print x}", ""), "hi\n");
    assert_eq!(
        run(
            "BEGIN{print \"b\" | \"sort\"; print \"a\" | \"sort\"; print \"x\"}",
            ""
        ),
        "a\nb\nx\n"
    );
    assert_eq!(
        run(
            "BEGIN{print \"1\" | \"cat\"; print \"0\"; close(\"cat\"); print \"2\"}",
            ""
        ),
        "1\n0\n2\n"
    );
    assert_eq!(
        run("BEGIN{print \"c\" | \"cat\"; print \"s\" | \"sort\"}", ""),
        "s\nc\n"
    );
    assert_eq!(
        run(
            "BEGIN{print \"to-cat\" | \"cat\"; system(\"echo sys\"); print \"end\"}",
            ""
        ),
        "sys\nto-cat\nend\n"
    );
    assert_eq!(
        run(
            "BEGIN{print \"a\"; r=system(\"exit 4\"); print \"c\", r}",
            ""
        ),
        "a\nc 4\n"
    );
    assert_eq!(
        run(
            "BEGIN{print \"1\" | \"cat\"; print \"0\"; system(\"\")}",
            ""
        ),
        "0\n1\n"
    );
    assert_eq!(
        run(
            "BEGIN{\"echo 1\" | getline a; r = (\"echo 1\" | getline b); print a, r, \"[\" b \"]\", close(\"echo 1\"), close(\"echo 1\")}",
            ""
        ),
        "1 0 [] 0 -1\n"
    );
    assert_eq!(
        run("{print | \"sort\"} END{print \"end\"}", "3\n1\n2\n"),
        "1\n2\n3\nend\n"
    );
    let wrote = run_with(
        "BEGIN{print \"x\" > \"/w\"; getline l < \"/w\"; print \"l=\" l; print \"y\" > \"/v\"; close(\"/v\"); getline m < \"/v\"; print \"m=\" m}",
        &[],
        "",
        &[],
    );
    assert_eq!(wrote.out, "l=\nm=y\n");
    assert_eq!(wrote.files["/w"], b"x\n");
    let modes = run_with(
        "BEGIN { print \"a\" >> \"/o\"; print \"b\" > \"/o\"; close(\"/o\"); print \"c\" >> \"/o\" }",
        &[],
        "",
        &[("/o", "old\n")],
    );
    assert_eq!(modes.files["/o"], b"old\na\nb\nc\n");
    let failed = run_with("BEGIN {print \"changed\" > \"/missing/out\"}", &[], "", &[]);
    assert_eq!(
        (failed.err.as_str(), failed.status),
        (
            "awk: cannot open \"/missing/out\" for output (No such file or directory)\n",
            2
        )
    );
    let kept = run_with(
        "BEGIN { print \"before\" > \"/o\"; print 1/0 }",
        &[],
        "",
        &[],
    );
    assert_eq!(kept.files["/o"], b"before\n");
    assert_eq!(kept.err, "awk: division by zero\n");
}

#[test]
fn a_long_run_yields_between_steps() {
    let config = json!({"program": "BEGIN{for(i=0;i<1000000;i++) s+=i; print s}"});
    let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
    let mut out = Vec::new();
    let mut calls = 0;
    while stream.busy() {
        stream.drain(&mut out).expect("drains");
        calls += 1;
    }
    assert!(calls > 10, "{calls}");
    assert_eq!(out, b"499999500000\n");
}

#[test]
fn long_chains_run_and_deep_nesting_is_refused() {
    let sum = format!("BEGIN {{ print 1{} }}", "+1".repeat(5000));
    assert_eq!(run(&sum, ""), "5001\n");
    let concat = format!(
        "BEGIN {{ x = \"a\"{}; print length(x) }}",
        " \"b\"".repeat(3000)
    );
    assert_eq!(run(&concat, ""), "3001\n");
    let shallow = format!("BEGIN {{ print {}1{} }}", "(".repeat(150), ")".repeat(150));
    assert_eq!(run(&shallow, ""), "1\n");
    let deep = format!("BEGIN {{ print {}1{} }}", "(".repeat(300), ")".repeat(300));
    let refused = run_with(&deep, &[], "", &[]);
    assert_eq!(
        (refused.err.as_str(), refused.status),
        ("awk: syntax error at '(': nested too deeply\n", 2)
    );
    for deep in [
        format!("BEGIN {{ print {}1 }}", "- ".repeat(3000)),
        format!("BEGIN {{ x = {}1 }}", "y = ".repeat(3000)),
        format!("BEGIN {{ print 2{} }}", "^1".repeat(3000)),
        format!(
            "BEGIN {{ {} print 1 {} }}",
            "{".repeat(3000),
            "}".repeat(3000)
        ),
    ] {
        let refused = run_with(&deep, &[], "", &[]);
        assert!(
            refused.err.ends_with("nested too deeply\n"),
            "{}",
            &deep[..20]
        );
    }
}

#[test]
fn anchors_hold_at_the_string_edges() {
    assert_eq!(
        run(
            "BEGIN { print match(\"a\\nb\", /a$./), match(\"a\\nb\", /.^b/), match(\"a\\nb\", /^b/) }",
            ""
        ),
        "0 0 0\n"
    );
}

#[test]
fn a_replacement_past_the_string_limit_is_refused() {
    let grown = run_with(
        "BEGIN { s = sprintf(\"%65536s\", \"\"); gsub(/ /, s, s) }",
        &[],
        "",
        &[],
    );
    assert_eq!(
        (grown.err.as_str(), grown.status),
        ("awk: out of memory\n", 2)
    );
}

#[test]
fn nested_match_and_record_searches_resume_within_the_vm_budget() {
    let drive = |config: serde_json::Value, input: &[u8]| {
        let mut stream = super::open(&serde_json::to_vec(&config).unwrap()).unwrap();
        let mut out = Vec::new();
        let mut turns = 0;
        let mut reads = 0;
        loop {
            while stream.busy() {
                stream.drain(&mut out).unwrap();
                turns += 1;
                assert!(turns < 10000);
            }
            let mut data = Vec::new();
            let Some(header) = stream.request(&mut data) else {
                break;
            };
            let request: serde_json::Value = serde_json::from_slice(&header).unwrap();
            if request["op"] == "read" {
                assert!(reads < 2);
                if reads == 0 {
                    stream.respond(b"{}", input, &mut out).unwrap();
                } else {
                    stream.respond(br#"{"end":true}"#, b"", &mut out).unwrap();
                }
                reads += 1;
            } else {
                stream.respond(b"{}", b"", &mut out).unwrap();
            }
        }
        let mut err = Vec::new();
        stream.take_stderr(&mut err);
        assert!(err.is_empty());
        assert_eq!(stream.status(), 0);
        (out, turns)
    };
    let long = "a".repeat(131073);
    let config = json!({"program":"BEGIN{print s ~ /x/; print match(s,/a+/), RSTART, RLENGTH}","assignments":[format!("s={long}")]});
    let (out, turns) = drive(config, b"");
    assert_eq!(out, b"0\n1 1 131073\n");
    assert!(turns > 10);
    for (program, expected) in [
        (
            "BEGIN{print split(s,a,\"\"),length(a[131073]); print split(s,a,/a+/),length(a[1]),length(a[2])}",
            "131073 1\n2 0 0\n".to_owned(),
        ),
        (
            "BEGIN{print split(s,a,/x+/),length(a[1])}",
            "1 131073\n".to_owned(),
        ),
        (
            "BEGIN{print gsub(/a+/,\"<&>\",s),length(s)}",
            "1 131075\n".to_owned(),
        ),
        (
            "BEGIN{print gsub(/x*/,\"-\",s),length(s)}",
            "131074 262147\n".to_owned(),
        ),
        (
            "BEGIN{print sub(/a+/,t,s),length(s)}",
            "1 131073\n".to_owned(),
        ),
        (
            "BEGIN{$0=s;FS=\"x+\"; print NF; $2=\"b\"; print NF,length($0);NF=0;print length($0)}",
            "1\n2 131075\n0\n".to_owned(),
        ),
    ] {
        let config =
            json!({"program":program,"assignments":[format!("s={long}"),format!("t={long}")]});
        let (out, turns) = drive(config, b"");
        assert_eq!(out, expected.as_bytes(), "{program}");
        assert!(
            turns >= long.len() / crate::constants::DRAIN_STEPS,
            "{program}"
        );
    }
    let config = json!({"program":"BEGIN{RS=\"a.*z|END\"} {print length($0)}"});
    let (out, turns) = drive(config, format!("{long}ENDtail").as_bytes());
    assert_eq!(out, b"131073\n4\n");
    assert!(turns > 10);
    let config = json!({"program":"BEGIN{RS=\"()\"} {print length($0)}"});
    let (out, turns) = drive(config, long.as_bytes());
    assert_eq!(out, b"131073\n");
    assert!(turns > 10);
    let config = json!({"program":"BEGIN{RS=\"\"} {print}"});
    let input = format!("{}a\n\n{}b\n", "\n".repeat(131073), "\n".repeat(131073));
    let (out, turns) = drive(config, input.as_bytes());
    assert_eq!(out, b"a\nb\n");
    assert!(turns > 10);
}

#[test]
fn formatted_output_yields_and_commits_each_argument_once() {
    let program =
        "BEGIN { i=1; s=sprintf(\"%131073s:%d\",\"x\",i++); printf \"%s:%d\\n\",s,i++; print i }";
    let mut stream = super::open(json!({"program":program}).to_string().as_bytes()).unwrap();
    let mut out = Vec::new();
    let mut turns = 0;
    while stream.busy() {
        let before = out.len();
        stream.drain(&mut out).unwrap();
        // Standard output goes a block at a time, so a drain hands on at
        // most one more block than its own bounded steps wrote.
        assert!(
            out.len() - before <= crate::stream::STDIO_BLOCK + crate::constants::DRAIN_STEPS + 16
        );
        turns += 1;
        assert!(turns < 1000);
    }
    let mut expected = vec![b' '; 131072];
    expected.extend_from_slice(b"x:1:2\n3\n");
    assert_eq!(out, expected);
    assert!(turns > 12);
    let failed = run_with(
        "BEGIN { print \"before\"; printf \"%131073s%s\",\"x\"; print \"after\" }",
        &[],
        "",
        &[],
    );
    assert_eq!(failed.out, "before\n");
    assert_eq!(failed.status, 2);
    assert!(failed.err.contains("not enough arguments"));
}

#[test]
fn field_views_keep_their_value_after_record_and_array_changes() {
    assert_eq!(
        run(
            "{ saved=$1; split($0,a); item=a[2]; $1=\"changed\"; NF=1; split(\"replacement\",a); print saved,item,$0; getline; print saved,item,$0 }",
            "left right\nnext record\n"
        ),
        "left right changed\nleft right next record\n"
    );
    assert_eq!(
        run(
            "BEGIN { s=\"abXcd\"; split(s,a,/X/); a[a[1]]=3; print a[\"ab\"],(\"ab\" in a); delete a[\"ab\"]; print (\"ab\" in a); s=\"other\"; print a[1],a[2] }",
            ""
        ),
        "3 1\n0\nab cd\n"
    );
}

#[test]
fn a_file_that_does_not_open_is_named_ahead_of_held_output() {
    // mawk 1.3.4 `awk '{print}' f missing f 2>&1`: standard output waits
    // for a whole block, so the error goes first; fflush lets it out.
    let files = [("/f", "a\n")];
    let err = "awk: cannot open \"/nope\" (No such file or directory)\n";
    for (program, merged) in [
        ("{print}", format!("{err}a\n")),
        ("{print; fflush()}", format!("a\n{err}")),
    ] {
        let run = run_with(program, &["/f", "/nope", "/f"], "", &files);
        assert_eq!((run.merged, run.status), (merged, 2), "{program}");
    }
}

#[test]
fn held_output_goes_out_before_a_descriptor_is_read_on() {
    let files = [("/a", "x\n"), ("/dev/fd/63", "x\n")];
    let getline = r#"BEGIN{while ((getline l < "-") > 0) print l}"#;
    for (program, operands, written) in [
        ("{print}", json!([]), "x\n"),
        ("{print}", json!(["/dev/fd/63"]), "x\n"),
        (getline, json!([]), "x\n"),
        ("{print}", json!(["/a"]), ""),
    ] {
        let config = json!({"program": program, "operands": operands});
        let mut host = Host::with(&files, "x\n");
        let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
        let found = host.written_by_second(stream.as_mut());
        assert_eq!(found, written, "{program} {operands}");
    }
}

#[test]
fn a_failed_read_of_standard_input_by_getline_ends_the_run() {
    // mawk 1.3.4 `awk '...' < dir`: standard input is open already, so a
    // `getline <` of it whose read fails is fatal, while a file that will
    // not read (here the same directory by another name) answers -1.
    for (program, out, err, status) in [
        (
            r#"BEGIN{print "a"; r = (getline l < "-"); print r} END{print "e"}"#,
            "a\n",
            "awk: read error (Is a directory)\n",
            2,
        ),
        (
            r#"BEGIN{r = (getline < "/dev/stdin"); print r}"#,
            "",
            "awk: read error (Is a directory)\n",
            2,
        ),
        (r#"BEGIN{r = (getline l < "/d"); print r}"#, "-1\n", "", 0),
    ] {
        let config = json!({"program": program, "operands": []});
        let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
        let mut host = Host::with(&[], "");
        host.directories
            .extend(["-", "/dev/stdin", "/d"].map(String::from));
        let ran = host.drive(stream.as_mut());
        let run = (
            String::from_utf8_lossy(&host.out).into_owned(),
            String::from_utf8_lossy(&host.err).into_owned(),
            ran,
        );
        assert_eq!(run, (out.into(), err.into(), status), "{program}");
    }
}

#[test]
fn cancellation_retires_arrays_and_pending_formats_without_more_effects() {
    // Each flushes "ready", as standard output otherwise waits for a whole
    // block, so the reader has it before cancelling.
    for config in [
        json!({"program": r#"BEGIN { for (i=0;i<100000;i++) a[i]=i; print "ready"; fflush(); while(1){} }"#}),
        json!({"program": r#"BEGIN { print "ready"; fflush(); s=sprintf(fmt); print "after" }"#, "assignments": [format!("fmt={}", "%z".repeat(100000))]}),
    ] {
        let mut stream = super::open(config.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        while out.is_empty() {
            assert!(stream.busy());
            stream.drain(&mut out).unwrap();
        }
        assert_eq!(out, b"ready\n");
        assert!(stream.cancel());
        let mut turns = 0;
        out.clear();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
            assert!(out.is_empty());
            assert!(stream.request(&mut out).is_none());
            assert!(stream.cancel());
            turns += 1;
            assert!(turns < 1000);
        }
        assert!(turns > 1);
        assert!(stream.cancel());
        assert!(!stream.busy());
        stream.finish(&mut out).unwrap();
        assert!(out.is_empty());
    }
}

#[test]
fn array_snapshots_and_scope_cleanup_preserve_order_across_small_budgets() {
    let program = br#"
        function f(n, local, k) {
            for (k=0;k<n;k++) local[k]=k
            for (k in local) return k ":" length(local)
        }
        BEGIN {
            for (i=0;i<65;i++) a[i]=i
            for (i=0;i<64;i++) delete a[i]
            a[1]=7; a[2]=8
            for (k in a) { print k; delete a; a[9]=9 }
            print length(a),f(65),f(3)
            for (i=0;i<65;i++) b[i]=i
            for (k in b) break
            delete b
            print length(b)
        }
    "#;
    for budget in [1, 7, 64, crate::constants::DRAIN_STEPS] {
        let code = super::compile::compile(&super::parser::parse(program).unwrap());
        let mut machine = super::vm::Machine::new(
            code,
            super::vm::Setup {
                memory: None,
                operands: Vec::new(),
                assignments: Vec::new(),
                fs: None,
                environ: Vec::new(),
            },
        );
        let mut out = Vec::new();
        let mut turns = 0;
        while !machine.done {
            machine.run(budget);
            out.append(&mut machine.io.out);
            assert!(machine.io.idle());
            turns += 1;
            assert!(turns < 100000);
        }
        assert!(machine.io.err.is_empty());
        assert_eq!(out, b"64\n1\n2\n1 0:65 0:3\n0\n");
        assert_eq!(machine.status, 0);
    }
    assert_eq!(
        run(
            r#"function skip(local,k){for(k=0;k<10000;k++)local[k]=k;for(k in local)next} {print NR;skip();print "after"} END{print "end"}"#,
            "one\ntwo\n",
        ),
        "1\n2\nend\n"
    );
    assert_eq!(
        run(
            r#"function stop(local,k){for(k=0;k<10000;k++)local[k]=k;for(k in local)exit 7} BEGIN{stop();print "after"} END{print "end"}"#,
            "",
        ),
        "end\n"
    );
}

#[test]
fn large_numeric_values_prepare_before_reads_updates_and_formatting() {
    let two = format!("{}2", "0".repeat(8193));
    let input = format!("{two} {two}\n");
    assert_eq!(
        run(
            r#"{n=$1;print n+0;n++;a[1]=$1;print ++a[1],$1++;print $1;i=$2;$(i)=7;print $2;NR=i;FNR=i;print NR,FNR;NF=i;print NF}"#,
            &input,
        ),
        "2\n3 2\n3\n7\n2 2\n2\n"
    );
    assert_eq!(
        run(
            r#"{print !!$0; s="" $0; print !!s; print s==substr(s,1); print s<(s "1"); $0++; print $0}"#,
            &format!("{}\n", "0".repeat(8193)),
        ),
        "0\n1\n1\n1\n1\n"
    );
    let program = r#"BEGIN { printf "%*.*f:%d\n",width,precision,1.25,n; print ++n; print n<4 }"#;
    for budget in [1, 7, crate::constants::DRAIN_STEPS] {
        let code = super::compile::compile(&super::parser::parse(program.as_bytes()).unwrap());
        let mut machine = super::vm::Machine::new(
            code,
            super::vm::Setup {
                memory: None,
                operands: Vec::new(),
                assignments: vec![
                    (
                        b"width".to_vec(),
                        format!("{}8", "0".repeat(8193)).into_bytes(),
                    ),
                    (b"precision".to_vec(), two.as_bytes().to_vec()),
                    (b"n".to_vec(), two.as_bytes().to_vec()),
                ],
                fs: None,
                environ: Vec::new(),
            },
        );
        let mut out = Vec::new();
        let mut turns = 0;
        while !machine.done {
            machine.run(budget);
            out.append(&mut machine.io.out);
            assert!(machine.io.idle());
            turns += 1;
            assert!(turns < 100000);
        }
        assert!(machine.io.err.is_empty());
        assert_eq!(out, b"    1.25:2\n3\n1\n");
    }
    assert_eq!(
        run_with(
            "{print}",
            &[&format!("ARGC={}", "0".repeat(8193))],
            "input\n",
            &[]
        )
        .out,
        "input\n"
    );
}

// A long ARGC set by an operand is scanned once, where it lives, and every
// later operand reads the number found: the run takes about one scan's
// worth of drains however many operands follow.
#[test]
fn a_long_argc_from_an_operand_is_scanned_once() {
    let scan = crate::constants::DRAIN_STEPS * 4;
    let argc = format!("ARGC={}9", "0".repeat(scan));
    let assignments: Vec<String> = (0..6).map(|i| format!("v{i}={i}")).collect();
    let mut operands = vec![argc.as_str()];
    operands.extend(assignments.iter().map(String::as_str));
    let config = json!({"program": "END{print v0 v5, ARGC+0}", "operands": operands});
    let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
    let mut host = Host::with(&[], "");
    assert_eq!(host.drive(stream.as_mut()), 0);
    assert_eq!(String::from_utf8_lossy(&host.out), "05 9\n");
    assert!(host.drains < 12, "{} drains", host.drains);
}

// A long number read again and again is scanned once, whether a
// variable, an element, two elements read together, the field itself, a
// function's argument or a string constant holds it: the scan's result
// goes back to each, so fifty reads take about one scan's worth of
// drains, not fifty.
#[test]
fn a_long_number_read_repeatedly_is_scanned_once() {
    let scan = crate::constants::DRAIN_STEPS * 4;
    let digits = format!("{}1", "0".repeat(scan));
    let input = format!("{digits} x\n");
    let programs = [
        "{n=$1; for(i=0;i<50;i++) s+=n} END{print s}".to_owned(),
        "{a[1]=$1; for(i=0;i<50;i++) s+=a[1]} END{print s}".to_owned(),
        "{a[1]=$1; a[2]=$1; for(i=0;i<25;i++) s+=a[1]+a[2]} END{print s}".to_owned(),
        "{for(i=0;i<50;i++) s+=$1} END{print s}".to_owned(),
        "function f(x) {return x+0} {n=$1; for(i=0;i<50;i++) s+=f(n)} END{print s}".to_owned(),
        "function g(x) {for(i=0;i<50;i++) s+=x} {g($1)} END{print s}".to_owned(),
        format!("END{{for(i=0;i<50;i++) s+=\"{digits}\"; print s}}"),
    ];
    for program in &programs {
        let name = &program[..program.len().min(60)];
        let config = json!({"program": program});
        let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
        let mut host = Host::with(&[], &input);
        host.chunk = Some(input.len());
        assert_eq!(host.drive(stream.as_mut()), 0, "{name}");
        assert_eq!(String::from_utf8_lossy(&host.out), "50\n", "{name}");
        assert!(host.drains < 40, "{} drains: {name}", host.drains);
    }
}

// A long number only copied, stored and printed is never scanned: the
// scan waits for a numeric read, so the copies cost no more drains than
// reading the record does, and one numeric read adds a scan's worth.
#[test]
fn a_long_number_only_copied_is_never_scanned() {
    let scan = crate::constants::DRAIN_STEPS * 40;
    let input = format!("{}1\n", "0".repeat(scan));
    let drains = |program: &str, expected: &str| {
        let config = json!({"program": program});
        let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
        let mut host = Host::with(&[], &input);
        host.chunk = Some(input.len());
        assert_eq!(host.drive(stream.as_mut()), 0, "{program}");
        assert_eq!(String::from_utf8_lossy(&host.out), expected, "{program}");
        host.drains
    };
    let copied = drains("{a[1]=$0; s=$0; t=s; u=a[1]; print \"ok\"}", "ok\n");
    let read = drains("{a[1]=$0; s=$0; t=s; u=a[1]; print \"ok\", t+0}", "ok 1\n");
    assert!(read > copied + 30, "copied {copied}, read {read}");
}

#[test]
fn control_formats_preserve_numeric_identity_and_assignment_results() {
    let program = br#"
        BEGIN {
            CONVFMT="%.8193f"; OFMT=CONVFMT; x=1.25; i=0
            s=sprintf("%s:%s",x+i++,x+i++)
            print length(s),i
            r=($1=x); print r==x,r<2,length($1)
            r=$1++; print r==x,($1+0)==2.25
            a[x,x+1]=9; print a[x,x+1],length(x)
            print x==1.25,x=="1.25"
            print sub(/z/,"Z",x),x==1.25
            a[1]=x; gsub(/z/,"Z",a[1]); print a[1]==1.25
            sub(/2/,"8",x); print x+0==1.85
            CONVFMT="%.1f"; print a[1] "",a[1]<2
            CONVFMT="%.2f"; printf a[1]; print ""; print sprintf(a[1])
        }
    "#;
    for budget in [1, 7, crate::constants::DRAIN_STEPS] {
        let code = super::compile::compile(&super::parser::parse(program).unwrap());
        let mut machine = super::vm::Machine::new(
            code,
            super::vm::Setup {
                memory: None,
                operands: Vec::new(),
                assignments: Vec::new(),
                fs: None,
                environ: Vec::new(),
            },
        );
        let mut out = Vec::new();
        let mut turns = 0;
        while !machine.done {
            machine.run(budget);
            out.append(&mut machine.io.out);
            assert!(machine.io.idle());
            turns += 1;
            assert!(turns < 2_000_000);
        }
        assert!(machine.io.err.is_empty());
        assert_eq!(
            out,
            b"16391 2\n1 1 8195\n1 1\n9 8195\n1 0\n0 1\n1\n1\n1.2 1\n1.25\n1.25\n"
        );
        assert_eq!(machine.status, 0);
    }
    let read = run_with(
        r#"BEGIN { CONVFMT="%.2f"; ARGV[1]=1.25; ARGC=2 } { print FILENAME,$0 }"#,
        &[],
        "",
        &[("1.25", "number file\n")],
    );
    assert_eq!(read.out, "1.25 number file\n");
    assert_eq!(read.status, 0);
}

#[test]
fn malformed_large_format_retires_plans_and_emits_diagnostic_in_windows() {
    let format = format!("{}%s", "%z".repeat(65537));
    let config = json!({
        "program": "BEGIN { print \"before\"; printf fmt; print \"after\" }",
        "assignments": [format!("fmt={format}")],
    });
    let mut stream = super::open(config.to_string().as_bytes()).unwrap();
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut turns = 0;
    while stream.busy() {
        stream.drain(&mut out).unwrap();
        let before = err.len();
        stream.take_stderr(&mut err);
        assert!(err.len() - before <= crate::constants::DRAIN_STEPS);
        turns += 1;
        assert!(turns < 1000);
    }
    // What standard output held goes once the run ends, after the error.
    stream.finish(&mut out).unwrap();
    assert_eq!(out, b"before\n");
    assert_eq!(stream.status(), 2);
    assert_eq!(
        err,
        format!("awk: not enough arguments to satisfy format string '{format}'\n").into_bytes()
    );
    assert!(turns > 50);
}

#[test]
fn missing_fields_update_from_zero_and_keep_string_comparison_rules() {
    assert_eq!(
        run(
            r#"BEGIN { print $1++; print NF,$1; print ++$3; print NF,$2,$3; NF=0; print --$2,$2,NF; print ($5==0),($5=="") }"#,
            ""
        ),
        "0\n1 1\n1\n3  1\n-1 -1 2\n0 1\n"
    );
}

// Each separator's fast path splits a record as reading it a byte at a time
// does, at every budget: blank runs, one byte, and one byte or a newline in
// paragraph mode, over every record of up to seven bytes from five.
#[test]
fn a_split_takes_the_same_fields_at_every_budget() {
    let split = |record: &[u8], fs: &[u8], paragraph: bool, budget: u64| {
        let mut scan = super::text::SplitScan::default();
        let mut regexes = super::text::Regexes::default();
        let mut fields = Vec::new();
        loop {
            let mut work = budget;
            match scan
                .next(record, fs, paragraph, &mut regexes, &mut work)
                .expect("splits")
            {
                crate::utils::regex::Step::Paused => assert_eq!(work, 0),
                crate::utils::regex::Step::Done(Some(range)) => fields.push(range),
                crate::utils::regex::Step::Done(None) => break fields,
            }
        }
    };
    let alphabet = b"a ,\n\t";
    for size in 0..=7u32 {
        for code in 0..5usize.pow(size) {
            let mut code = code;
            let record: Vec<u8> = (0..size)
                .map(|_| {
                    let byte = alphabet[code % 5];
                    code /= 5;
                    byte
                })
                .collect();
            let pieces = |separator: &dyn Fn(u8) -> bool| {
                let mut out = Vec::new();
                let mut start = 0;
                for (at, &byte) in record.iter().enumerate() {
                    if separator(byte) {
                        out.push((start, at));
                        start = at + 1;
                    }
                }
                if !record.is_empty() {
                    out.push((start, record.len()));
                }
                out
            };
            let blank = |byte: u8| matches!(byte, b' ' | b'\t' | b'\n');
            let runs: Vec<_> = pieces(&blank)
                .into_iter()
                .filter(|(from, to)| from < to)
                .collect();
            let comma = pieces(&|byte| byte == b',');
            let paragraph = pieces(&|byte| byte == b',' || byte == b'\n');
            for budget in [1, 2, 3, 7, u64::MAX] {
                assert_eq!(
                    split(&record, b" ", false, budget),
                    runs,
                    "{record:?} {budget}"
                );
                assert_eq!(
                    split(&record, b",", false, budget),
                    comma,
                    "{record:?} {budget}"
                );
                assert_eq!(
                    split(&record, b",", true, budget),
                    paragraph,
                    "{record:?} {budget}"
                );
            }
        }
    }
}

// A field read splits the record only as far as that field; NF, a field
// past the end, a field store and a new `$0` still see every field.
#[test]
fn a_field_read_splits_only_as_far_as_it_reads() {
    let cases = [
        ("{print $2; print NF}", "a b c\n", "b\n3\n"),
        ("{print $5; print NF}", "a b\n", "\n2\n"),
        ("{x = $1; print NF; print $3}", "a b c d\n", "4\nc\n"),
        (
            "{y = $1; $3 = \"z\"; print; print NF}",
            "a b c d\n",
            "a b z d\n4\n",
        ),
        ("{y = $2; $0 = \"x y z w\"; print $4, NF}", "a b\n", "w 4\n"),
        ("{$2++; print; print NF}", "1 2 3\n", "1 3 3\n3\n"),
        (
            "BEGIN{FS=\"[,;]+\"} {print $2; print $3; print NF}",
            "a,,b;c\n",
            "b\nc\n3\n",
        ),
        (
            "NR==1{print $1} NR==2{print NF, $2}",
            "a b c\nd e\n",
            "a\n2 e\n",
        ),
        ("{print $1; print $3; print $2}", "a b c\n", "a\nc\nb\n"),
    ];
    for (program, input, expected) in cases {
        assert_eq!(run(program, input), expected, "{program}");
    }
}

// Reading `$1` of a record of many fields stops at the first: it takes a
// small part of the drains reading NF does, which splits every field.
#[test]
fn reading_the_first_field_leaves_the_rest_unsplit() {
    let input = format!("{}\n", "a ".repeat(crate::constants::DRAIN_STEPS * 20));
    let drains = |program: &str, expected: &str| {
        let config = json!({"program": program});
        let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
        let mut host = Host::with(&[], &input);
        host.chunk = Some(input.len());
        assert_eq!(host.drive(stream.as_mut()), 0, "{program}");
        assert_eq!(String::from_utf8_lossy(&host.out), expected, "{program}");
        host.drains
    };
    let first = drains("{print $1}", "a\n");
    let count = drains(
        "{print NF}",
        &format!("{}\n", crate::constants::DRAIN_STEPS * 20),
    );
    assert!(first * 4 < count, "first {first}, count {count}");
}

fn run_in(program: &str, stdin: &str, memory: usize) -> Run {
    run_config(json!({"program": program, "memory": memory}), stdin, &[])
}

#[test]
fn what_arrays_hold_past_the_memory_room_runs_out_of_memory() {
    let lines = |count: usize, width: usize| format!("{}\n", "x".repeat(width)).repeat(count);
    for (program, stdin, memory) in [
        (
            "BEGIN{print \"kept\"; for(i=0;i<100000;i++) a[i]=i; print \"never\"}",
            String::new(),
            1_000_000,
        ),
        (
            "BEGIN{for(i=0;i<100000;i++) if (a[i]) n++; print \"never\"}",
            String::new(),
            1_000_000,
        ),
        (
            "BEGIN{for(i=0;i<100000;i++) a[i]++; print \"never\"}",
            String::new(),
            1_000_000,
        ),
        (
            "BEGIN{for(i=0;i<100000;i++) sub(/x/,\"y\",a[i]); print \"never\"}",
            String::new(),
            1_000_000,
        ),
        (
            "{a[NR]=$0} END{print \"never\"}",
            lines(20_000, 100),
            1_000_000,
        ),
        (
            "{a[NR]=$0} END{print \"never\"}",
            lines(5, 300_000),
            1_000_000,
        ),
        (
            "{split($0,a,\"\")} END{print \"never\"}",
            lines(1, 200_000),
            1_000_000,
        ),
        (
            "BEGIN{s=\"x\"; while(length(s)<200000) s=s s; print \"never\"}",
            String::new(),
            100_000,
        ),
    ] {
        let ran = run_in(program, &stdin, memory);
        assert_eq!(
            (
                ran.out.replace("kept\n", "").as_str(),
                ran.err.as_str(),
                ran.status
            ),
            ("", "awk: out of memory\n", 2),
            "{program}"
        );
    }
    let ran = run_in("BEGIN{print \"kept\"; for(;;) a[i++]=i}", "", 1_000_000);
    assert_eq!(ran.out, "kept\n");
}

#[test]
fn the_memory_room_counts_what_arrays_hold_now_not_what_they_held() {
    let words = "a b c\n".repeat(20_000);
    for (program, stdin, expected) in [
        (
            "{n+=split($0,x)} END{print n, length(x)}",
            words.as_str(),
            "60000 3\n",
        ),
        (
            "BEGIN{for(i=0;i<100000;i++) a[1]=sprintf(\"%1000s\",i); print length(a)}",
            "",
            "1\n",
        ),
        (
            "BEGIN{for(i=0;i<100000;i++){a[i]=i; delete a[i]}; print length(a)}",
            "",
            "0\n",
        ),
        (
            "BEGIN{for(j=0;j<50;j++){for(i=0;i<2000;i++) a[i]=i; delete a}; print length(a)}",
            "",
            "0\n",
        ),
        (
            "function f(i,  l){l[i]=i; return length(l)} BEGIN{for(i=0;i<100000;i++) n+=f(i); print n}",
            "",
            "100000\n",
        ),
        (
            "BEGIN{for(i=0;i<2000;i++){a[1]=sprintf(\"%1000s\",i); a[1]++}; print a[1]}",
            "",
            "2000\n",
        ),
        (
            "BEGIN{for(i=0;i<2000;i++){a[1]=sprintf(\"%1000s\",i); sub(/ /,\"\",a[1])}; print length(a[1])}",
            "",
            "999\n",
        ),
        (
            "BEGIN{for(i=0;i<2000;i++){x=sprintf(\"%1000s\",i); split(x,a,\"\"); delete a}; print length(a)}",
            "",
            "0\n",
        ),
    ] {
        let ran = run_in(program, stdin, 1_000_000);
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str(), ran.status),
            (expected, "", 0),
            "{program}"
        );
    }
}

/// An awk run over files, the host sending at most 64 bytes a read, with
/// the bytes it sent.
fn sent_run(program: &str, operands: &[&str], files: &[(&str, &str)]) -> (Run, usize) {
    let config = json!({"program": program, "operands": operands});
    let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
    let mut host = Host::with(files, "");
    host.chunk = Some(64);
    let status = host.drive(stream.as_mut());
    host.commit(None);
    let sent = host.sent;
    let run = Run {
        out: String::from_utf8_lossy(&host.out).into_owned(),
        err: String::from_utf8_lossy(&host.err).into_owned(),
        merged: String::from_utf8_lossy(&host.merged).into_owned(),
        status,
        files: host.files,
    };
    (run, sent)
}

/// A file of `count` numbered lines.
fn numbered(count: usize) -> String {
    (1..=count).map(|n| format!("line {n}\n")).collect()
}

#[test]
fn a_program_bounded_by_nr_stops_reading_its_last_file() {
    // awk reads on to the end, where no rule can act any more: the answer
    // is the same, and the rest of the file goes unread.
    let body = numbered(10_000);
    let files = [("f", body.as_str())];
    for (program, want) in [
        ("NR<=2", "line 1\nline 2\n"),
        ("NR==3", "line 3\n"),
        ("NR<3 {print $2}", "1\n2\n"),
        ("BEGIN{FS=\" \"} NR>=2 && NR<=3 {print $2}", "2\n3\n"),
        ("4>=NR && NR>2", "line 3\nline 4\n"),
        ("NR<=2 && $1 == \"line\"", "line 1\nline 2\n"),
        ("/line/ && length($0) > 0 && NR<=2", "line 1\nline 2\n"),
    ] {
        let (run, sent) = sent_run(program, &["f"], &files);
        assert_eq!(
            (run.out.as_str(), run.err.as_str(), run.status),
            (want, "", 0),
            "{program}"
        );
        assert!(sent < 1024, "{program}: sent {sent} of {}", body.len());
    }
}

#[test]
fn a_program_that_needs_the_rest_reads_it() {
    // END, getline, a moved NR and an unbounded rule each need what is
    // left, so the file is read through.
    let body = numbered(1_000);
    let files = [("f", body.as_str())];
    for (program, want) in [
        ("NR<=2; END{print NR}", "line 1\nline 2\n1000\n"),
        ("NR<=1{getline; print}", "line 2\n"),
        ("NR<=1{print; NR=0}", ""),
        ("NR<=2 || /line 999$/", "line 1\nline 2\nline 999\n"),
        ("NR==1{print ARGV[1]}", "f\n"),
    ] {
        let (run, sent) = sent_run(program, &["f"], &files);
        if !want.is_empty() {
            assert_eq!(run.out, want, "{program}");
        }
        assert!(
            sent >= body.len(),
            "{program}: sent {sent} of {}",
            body.len()
        );
    }
}

#[test]
fn a_bound_reads_on_where_what_runs_before_it_shows_something() {
    // `&&` runs its left side on every record, so where only its right
    // side bounds NR and the left side prints, fails or changes state,
    // awk's answer needs every record, and the file is read through.
    let body = numbered(1_000);
    let files = [("f", body.as_str())];
    let (run, sent) = sent_run(
        "function emit(){print \"seen\"; return 1} emit() && NR<=2 {}",
        &["f"],
        &files,
    );
    assert_eq!(
        (run.out, run.err.as_str(), run.status),
        ("seen\n".repeat(1_000), "", 0)
    );
    assert!(sent >= body.len(), "sent {sent} of {}", body.len());
    let (run, _) = sent_run("(1/(NR-3)) && NR<=2 {}", &["f"], &files);
    assert_eq!(
        (run.out.as_str(), run.err.as_str(), run.status),
        ("", "awk: division by zero\n", 2)
    );
    for program in ["n++ && NR<=2 {}", "a[$1] && NR<=2 {}"] {
        let (_, sent) = sent_run(program, &["f"], &files);
        assert!(
            sent >= body.len(),
            "{program}: sent {sent} of {}",
            body.len()
        );
    }
    // A bound after the step that shows something holds only where the
    // bound before that step does: the step still runs up to there.
    let (run, sent) = sent_run(
        "function emit(){print \"seen\"; return 1} NR<=5 && emit() && NR<=2 {}",
        &["f"],
        &files,
    );
    assert_eq!(
        (run.out, run.err.as_str(), run.status),
        ("seen\n".repeat(5), "", 0)
    );
    assert!(sent < 1024, "sent {sent} of {}", body.len());
}

#[test]
fn a_program_that_sets_fs_or_rs_past_begin_reads_on() {
    // FS and RS split and read the records after the one that sets them,
    // so a run that sets one past BEGIN reads on past its last print as
    // awk does, and a bad one fails the run where it is set; set in BEGIN
    // they bind every record alike.
    let body = numbered(1_000);
    let files = [("f", body.as_str())];
    for program in [
        "NR==2{FS=\"[a\"} $NF && NR<=2 {}",
        "NR==2{RS=\"[a\"} NR<=2 {}",
    ] {
        let (run, _) = sent_run(program, &["f"], &files);
        assert_eq!(
            (run.out.as_str(), run.err.as_str(), run.status),
            (
                "",
                "awk: run time error: regular expression compile failed \
                 (bad class -- [], [^] or [)\n[a\n\tFILENAME=\"f\" FNR=2 NR=2\n",
                2
            ),
            "{program}"
        );
    }
    let (run, sent) = sent_run("NR==2{FS=\",\"} NR<=2", &["f"], &files);
    assert_eq!(run.out, "line 1\nline 2\n");
    assert!(sent >= body.len(), "sent {sent} of {}", body.len());
    let (run, sent) = sent_run("BEGIN{FS=\",\"} NR<=2", &["f"], &files);
    assert_eq!(run.out, "line 1\nline 2\n");
    assert!(sent < 1024, "sent {sent} of {}", body.len());
}

#[test]
fn a_bound_reads_on_where_a_field_before_it_may_fail() {
    // A field or NF splits the record by FS: one read before the bound
    // runs on the records past it, so the run reads on to there. An FS an
    // operand sets to a bad regex fails the run as the operand is reached,
    // before a record is read, as mawk's does.
    let body = numbered(1_000);
    let files = [("f", body.as_str())];
    let (run, sent) = sent_run("(NR<=2 || $1) && NR<=2 {}", &["FS=[a", "f"], &files);
    assert_eq!(
        (run.out.as_str(), run.err.as_str(), run.status),
        (
            "",
            "awk: run time error: regular expression compile failed \
             (bad class -- [], [^] or [)\n[a\n\tFILENAME=\"\" FNR=0 NR=0\n",
            2
        )
    );
    assert_eq!(sent, 0);
    for program in ["$1 == \"line\" && NR<=2", "NF && NR<=2"] {
        let (run, sent) = sent_run(program, &["f"], &files);
        assert_eq!(run.out, "line 1\nline 2\n", "{program}");
        assert!(
            sent >= body.len(),
            "{program}: sent {sent} of {}",
            body.len()
        );
    }
}

/// mawk 1.3.4's refusal of an expression the run met, standing before
/// any record.
fn refused_at_start(bad: &str, why: &str) -> String {
    format!(
        "awk: run time error: regular expression compile failed ({why})\n{bad}\n\
         \tFILENAME=\"\" FNR=0 NR=0\n"
    )
}

const BAD_CLASS: &str = "bad class -- [], [^] or [";

#[test]
fn a_bad_separator_fails_as_it_is_set() {
    // mawk 1.3.4 compiles FS and RS as they are set, so a bad one ends the
    // run there, split by or not, and a later good one does not help; one
    // byte is literal (pinned on debian:stable-slim).
    for (program, operands, err) in [
        (
            "BEGIN{FS=\"[a\"; print \"x\"}",
            &[][..],
            refused_at_start("[a", BAD_CLASS),
        ),
        (
            "BEGIN{RS=\"(a\"; print \"x\"}",
            &[],
            refused_at_start("(a", "missing ')'"),
        ),
        (
            "BEGIN{FS=\"+a\"; FS=\",\"; print \"x\"}",
            &[],
            refused_at_start("+a", "missing operand"),
        ),
        (
            "BEGIN{FS=\"^*\"; print \"x\"}",
            &[],
            refused_at_start("^*", "syntax error ^* or ^+"),
        ),
        (
            "BEGIN{FS=\"a{2,1}\"; print \"x\"}",
            &[],
            refused_at_start("a{2,1}", "bad interval expression"),
        ),
        (
            "END{print NR}",
            &["FS=[a"],
            refused_at_start("[a", BAD_CLASS),
        ),
    ] {
        let run = run_with(program, operands, "", &[]);
        assert_eq!(
            (run.out.as_str(), run.err.as_str(), run.status),
            ("", err.as_str(), 2),
            "{program}"
        );
    }
    let read = run_with(
        "BEGIN{getline FS < \"sep\"; print \"after\"}",
        &[],
        "",
        &[("sep", "(a\n")],
    );
    assert_eq!(
        (read.out.as_str(), read.err.as_str(), read.status),
        ("", refused_at_start("(a", "missing ')'").as_str(), 2)
    );
    for (fs, want) in [("(", "a\n"), ("[", "a(b\n"), ("\\", "a(b\n")] {
        let run = run_with(
            &format!("BEGIN{{FS=\"{}\"}} {{print $1}}", fs.replace('\\', "\\\\")),
            &[],
            "a(b\n",
            &[],
        );
        assert_eq!(
            (run.out.as_str(), run.err.as_str(), run.status),
            (want, "", 0),
            "{fs}"
        );
    }
}

#[test]
fn a_bad_separator_on_the_command_line_is_refused_before_begin() {
    // `-F` and `-v` set FS and RS before the program runs, and mawk
    // refuses a bad one as at its line 0 (it crashes on a bad `-v RS`,
    // which this refuses alike).
    // Every `-F` is set in turn, so a bad one is refused wherever it
    // stands, and the last is FS.
    let want = format!("awk: line 0: regular expression compile failed ({BAD_CLASS})\n[a\n");
    for config in [
        json!({"program": "BEGIN{print \"begin\"}", "fs": ["[a"]}),
        json!({"program": "BEGIN{print \"begin\"}", "fs": ["[a", ","]}),
        json!({"program": "BEGIN{print \"begin\"}", "fs": [",", "[a"]}),
        json!({"program": "BEGIN{print \"begin\"}", "assignments": ["FS=[a"]}),
        json!({"program": "BEGIN{print \"begin\"}", "assignments": ["RS=[a"]}),
    ] {
        let run = run_config(config.clone(), "", &[]);
        assert_eq!(
            (run.out.as_str(), run.err.as_str(), run.status),
            ("", want.as_str(), 2),
            "{config}"
        );
    }
    // Each bad one is refused, the `-F`s first (mawk 1.3.4 20250131 says
    // them in the order typed).
    let missing = "awk: line 0: regular expression compile failed (missing ')')\n(a\n";
    for config in [
        json!({"program": "BEGIN{print 1}", "fs": ["[a"], "assignments": ["FS=(a"]}),
        json!({"program": "BEGIN{print 1}", "fs": ["[a", "(a"]}),
        json!({"program": "BEGIN{print 1}", "assignments": ["FS=[a", "RS=(a"]}),
    ] {
        let run = run_config(config.clone(), "", &[]);
        assert_eq!(
            (run.out.as_str(), run.err.as_str(), run.status),
            ("", format!("{want}{missing}").as_str(), 2),
            "{config}"
        );
    }
    let run = run_config(json!({"program": "{print $1}", "fs": ["("]}), "a(b\n", &[]);
    assert_eq!((run.out.as_str(), run.status), ("a\n", 0));
    let run = run_config(
        json!({"program": "{print $1}", "fs": ["x", ","]}),
        "axb,c\n",
        &[],
    );
    assert_eq!((run.out.as_str(), run.status), ("axb\n", 0));
}

#[test]
fn a_constant_regex_is_refused_before_the_program_runs() {
    // mawk compiles a regex literal, and a string constant where a regex
    // goes, as it reads the program, so a bad one is refused on the line
    // it is on before BEGIN runs (pinned on debian:stable-slim).
    let refused = |line: usize, bad: &str, why: &str| {
        format!("awk: line {line}: regular expression compile failed ({why})\n{bad}\n")
    };
    let missing = "missing ')'";
    for (program, err) in [
        (
            "BEGIN{print \"x\"}\n{if ($0 ~ \"(a\") print}",
            refused(2, "(a", missing),
        ),
        (
            "BEGIN{print \"x\"}\n{n = split($0, a, \"(a\")}",
            refused(2, "(a", missing),
        ),
        (
            "BEGIN{print \"x\"}\n{s = $0; sub(\"(a\", \"x\", s)}",
            refused(2, "(a", missing),
        ),
        (
            "BEGIN{print \"x\"}\n{print match($0,\n\"(a\")}",
            refused(3, "(a", missing),
        ),
        (
            "BEGIN{print \"x\"}\n{if ($0 ~ (\"(a\")) print}",
            refused(2, "(a", missing),
        ),
        ("BEGIN { print \"x\" }\n\n/(a/", refused(3, "(a", missing)),
        ("{if ($0 ~ \"[\") print}", refused(1, "[", BAD_CLASS)),
        ("{gsub(\"*\", \"x\")}", refused(1, "*", "missing operand")),
    ] {
        let run = run_with(program, &[], "q\n", &[]);
        assert_eq!(
            (run.out.as_str(), run.err.as_str(), run.status),
            ("", err.as_str(), 2),
            "{program}"
        );
    }
    // split's one-byte separator is literal, and neither a concatenation
    // nor a string left of `~` is a constant regex.
    for (program, want) in [
        ("BEGIN{print split(\"a(b\", parts, \"(\")}", "2\n"),
        ("BEGIN{print (\"(a\" ~ \"a\")}", "1\n"),
        ("BEGIN{exit} {if ($0 ~ \"(\" \"a\") print}", ""),
    ] {
        assert_eq!(run(program, "q\n"), want, "{program}");
    }
}

#[test]
fn a_bracket_holds_its_own_slash() {
    // mawk 1.3.4 reads a regex literal on past a `/` inside a bracket
    // expression, where `]` just after `[` or `[^` is a member and a class
    // holds its own `]`; a bracket left open runs to the end of the line.
    for (program, want) in [
        ("/[/]/", "/\n"),
        ("/[]/]/", "/\n]\n"),
        ("/[^]/]/", "x\n"),
        ("/[[:alpha:]/]/", "x\n/\n"),
        ("/[[:alpha:\\\n]/]/", "x\n/\n"),
        ("/[\\\n]/]/", "/\n]\n"),
    ] {
        assert_eq!(run(program, "x\n/\n]\n"), want, "{program}");
    }
    // `[.` and `[=` are members, of the literal and of its bracket alike:
    // a `.]` later on the line ends nothing.
    assert_eq!(
        run("/[[.a]/ { print \"x.]\" $0 }", "a\nb\n[\n.\n"),
        "x.]a\nx.][\nx.].\n"
    );
    assert_eq!(
        run("/[[=a]/ { print \"x=]\" $0 }", "a\nb\n[\n=\n"),
        "x=]a\nx=][\nx=]=\n"
    );
    assert_eq!(
        run("/[[.a.]]/ || /[[=b=]]/", "a\na]\n[]\n.]\nb\n=]\nb]\n"),
        "a]\n[]\n.]\n=]\nb]\n"
    );
    let run = run_with("/a[/\n/", &[], "x\n", &[]);
    assert_eq!(
        (run.err.as_str(), run.status),
        ("awk: line 1: runaway regular expression /a[/ ...\n", 2)
    );
    // A `[:` holds its class to the next `]` whatever comes before it, so
    // the bracket goes on past it, and runs away with no `]` left (mawk
    // 1.3.4 20250131).
    for (program, err) in [
        (
            "/[[:a]b/:]/",
            "awk: line 1: regular expression compile failed (bad class -- [], [^] or [)\n[[:a]b/:]\n",
        ),
        (
            "/[[:a]/ { print }",
            "awk: line 1: runaway regular expression /[[:a]/ { p ...\n",
        ),
    ] {
        let run = run_with(program, &[], "x\n", &[]);
        assert_eq!((run.err.as_str(), run.status), (err, 2), "{program}");
    }
    // An escape inside `[.coll.]` reads as anywhere in the literal.
    let run = run_with("/[[.\\/.]]/", &[], "x\n", &[]);
    assert_eq!(
        (run.out.as_str(), run.err.as_str(), run.status),
        ("", "", 0)
    );
}

#[test]
fn an_unmatched_close_and_a_trailing_backslash_are_text() {
    // mawk 1.3.4 20250131 reads both as themselves wherever a regex goes,
    // so setting FS to one and then another refuses nothing.
    assert_eq!(
        run("BEGIN{FS=\"a)\"; FS=\",\"; print \"ran\"}", ""),
        "ran\n"
    );
    assert_eq!(run("/a)/", "a)\nb\n"), "a)\n");
    assert_eq!(
        run("BEGIN{FS=\"a\\\\\"} {print $2}", "xa\\y\nab\n"),
        "y\n\n"
    );
    assert_eq!(
        run("{ if ($0 ~ \"a\\\\\") print \"m:\" $0 }", "xa\\y\nab\n"),
        "m:xa\\y\n"
    );
    let run = run_config(
        json!({"program": "{print $2}", "fs": ["a)"]}),
        "xa)y\n",
        &[],
    );
    assert_eq!(
        (run.out.as_str(), run.err.as_str(), run.status),
        ("y\n", "", 0)
    );
}

#[test]
fn a_bad_dynamic_regex_names_where_the_run_stood() {
    // A regex built at run time is compiled where it is used, and mawk's
    // refusal names the file and the records read so far.
    let run = run_with(
        "{x = \"(a\"; if ($0 ~ x) print}",
        &["f"],
        "",
        &[("f", "q\nr\n")],
    );
    assert_eq!(
        (run.out.as_str(), run.err.as_str(), run.status),
        (
            "",
            "awk: run time error: regular expression compile failed (missing ')')\n\
             (a\n\tFILENAME=\"f\" FNR=1 NR=1\n",
            2
        )
    );
}

#[test]
fn a_bound_where_nr_stops_growing_stops_nothing() {
    // NR counts in doubles: from 2^53 on a record adds nothing to it, so
    // a bound there holds for every record after it, and all print.
    let body = numbered(4);
    let (run, _) = sent_run(
        "NR<=9007199254740992",
        &["NR=9007199254740992", "f"],
        &[("f", body.as_str())],
    );
    assert_eq!((run.out.as_str(), run.status), (body.as_str(), 0));
}

#[test]
fn a_bounded_program_reads_no_record_past_its_bound_while_the_host_answers() {
    // The host's answer on the file comes before another record is read,
    // so a long record past the bound is never read.
    let body = format!("line 1\nline 2\n{}\nline 4\n", "x".repeat(100_000));
    let (run, sent) = sent_run("NR<=2", &["f"], &[("f", body.as_str())]);
    assert_eq!(run.out, "line 1\nline 2\n");
    assert!(sent < 1024, "sent {sent} of {}", body.len());
}

#[test]
fn a_bounded_program_reads_a_named_pipe_through() {
    // A named pipe a disk serves stats as a file of length zero: let go of
    // early, its writer would meet a closed reader where awk reads it to
    // its end, so awk reads it through.
    let body = numbered(1_000);
    let config = json!({"program": "NR<=2", "operands": ["p"]});
    let mut stream = super::open(config.to_string().as_bytes()).expect("opens");
    let mut host = Host::with(&[("p", body.as_str())], "");
    host.chunk = Some(64);
    host.pipes.push("p".to_string());
    let status = host.drive(stream.as_mut());
    host.commit(None);
    assert_eq!(
        (String::from_utf8_lossy(&host.out).as_ref(), status),
        ("line 1\nline 2\n", 0)
    );
    assert_eq!(host.sent, body.len());
}

#[test]
fn a_bounded_program_still_opens_the_operands_after_its_file() {
    // Only the last operand stops early: one after it is opened as awk
    // opens it, so a missing one is still named and fails the run.
    let body = numbered(100);
    let (run, _) = sent_run("NR<=1", &["f", "nosuch"], &[("f", body.as_str())]);
    assert_eq!(run.out, "line 1\n");
    assert!(run.err.contains("nosuch"), "{}", run.err);
    assert_eq!(run.status, 2);
}
