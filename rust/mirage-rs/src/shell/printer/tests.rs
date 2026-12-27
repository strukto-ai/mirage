use super::{LiveMode, SlotWhitespace, job, live, stored_function};
use crate::shell::parse::parse;

fn aliases(values: &[(&[u8], &[u8])]) -> Vec<(Vec<u8>, Vec<u8>)> {
    values
        .iter()
        .map(|(name, value)| (name.to_vec(), value.to_vec()))
        .collect()
}

#[test]
fn aliases_inherit_guards_without_changing_substitution_context() {
    let source = b"f(){ a b; empty; echo $(a b); a c; }";
    let aliases = aliases(&[(b"a", b"b "), (b"b", b"a"), (b"c", b"end"), (b"empty", b"")]);
    let printed = stored_function(b"f", source, &aliases, SlotWhitespace::Python).unwrap();
    assert_eq!(
        printed,
        b"f () \n{ \n    a a;\n    ;\n    echo $(a b);\n    a end\n}"
    );
}

#[test]
fn renders_deferred_documents_from_an_alias_and_its_context() {
    let source = b"f(){ a <<EOF\none\\\ntwo\nEOF\n};";
    let aliases = aliases(&[(b"a", b"cat")]);
    assert_eq!(
        stored_function(b"f", source, &aliases, SlotWhitespace::Python).unwrap(),
        b"f () \n{ \n    cat <<EOF\nonetwo\nEOF\n\n}",
    );
}

#[test]
fn empty_and_async_aliases_keep_their_statement_separators() {
    let aliases = aliases(&[(b"empty", b""), (b"async", b"echo first & echo next")]);
    let source = b"f(){ empty & echo k; empty | cat; echo $(empty; a); async | cat; }";
    assert_eq!(
        stored_function(b"f", source, &aliases, SlotWhitespace::Python).unwrap(),
        b"f () \n{ \n     & echo k;\n     | cat;\n    echo $(empty; a);\n    echo first & echo next | cat\n}",
    );
}

#[test]
fn passes_through_raw_bytes_and_prints_ansi_c_as_shell_bytes() {
    let source =
        b"f(){ echo '\xff' $'x\\c\xc3\xa9z' $'\\c\xc3\x9f' $'\\x27' $'a\\x27b' $'\\uD800'; }";
    assert_eq!(
        stored_function(b"f", source, &[], SlotWhitespace::Python).unwrap(),
        b"f () \n{ \n    echo '\xff' 'x\x03\xa9z' '\x03\x9f' \\' 'a'\\''b' '\xed\xa0\x80'\n}",
    );
}

#[test]
fn a_live_mode_must_match_its_node() {
    let tree = parse(b"echo ok > out; for x; do :; done; case x in x) :;; esac");
    let nodes: Vec<_> = tree.named_children(0).collect();
    assert!(
        live(
            &tree,
            tree.nodes.len(),
            LiveMode::Command,
            SlotWhitespace::Python
        )
        .is_err()
    );
    assert!(live(&tree, nodes[0], LiveMode::LoopHead, SlotWhitespace::Python).is_err());
    assert_eq!(
        live(&tree, nodes[0], LiveMode::Command, SlotWhitespace::Python).unwrap(),
        b"echo ok > out"
    );
    assert_eq!(
        live(&tree, nodes[1], LiveMode::LoopHead, SlotWhitespace::Python).unwrap(),
        b"for x in \"$@\""
    );
    assert_eq!(
        live(&tree, nodes[2], LiveMode::CaseHead, SlotWhitespace::Python).unwrap(),
        b"case x in"
    );
}

#[test]
fn a_lone_ansi_c_apostrophe_uses_its_quoting_context() {
    let source =
        br#"f(){ echo pre$'\x27'post "${x:-$'\x27'}" ${x:-$'\x27'} "${x:-$(echo $'\x27')}"; }"#;
    assert_eq!(
        stored_function(b"f", source, &[], SlotWhitespace::Python).unwrap(),
        b"f () \n{ \n    echo pre\\'post \"${x:-'}\" ${x:-\\'} \"${x:-$(echo \\')}\"\n}",
    );
}

#[test]
fn long_lists_and_condition_trees_print_without_recursion() {
    let chain = "a && ".repeat(4096) + "a";
    let condition = "[[ ".to_owned() + &chain + " ]]";
    for statement in [&chain, &condition] {
        let tree = parse(statement.as_bytes());
        let node = tree.named_children(0).next().unwrap();
        let printed = live(&tree, node, LiveMode::Command, SlotWhitespace::Python).unwrap();
        let expected = if statement == &chain {
            chain.clone()
        } else {
            condition.replace("a", "-n a")
        };
        assert_eq!(printed, expected.as_bytes());
    }
}

#[test]
fn empty_arithmetic_slots_print_as_one() {
    let source = b"f(){ for ((;   ;)); { :; }; }";
    assert_eq!(
        stored_function(b"f", source, &[], SlotWhitespace::Python).unwrap(),
        b"f () \n{ \n    for ((1; 1; 1))\n    do\n        :;\n    done\n}",
    );
}

#[test]
fn a_long_alias_chain_ends_at_the_already_active_name() {
    let aliases: Vec<_> = (0..1024)
        .map(|at| {
            (
                format!("a{at}").into_bytes(),
                format!("a{}", (at + 1) % 1024).into_bytes(),
            )
        })
        .collect();
    assert_eq!(
        stored_function(b"f", b"f(){ a0; }", &aliases, SlotWhitespace::Python).unwrap(),
        b"f () \n{ \n    a0\n}",
    );
}

#[test]
fn arithmetic_slots_preserve_the_hosts_existing_whitespace_rules() {
    let source = "f(){ for ((\x1ci=0; \u{85}x; \u{feff}i++)); do :; done; }";
    let python = stored_function(b"f", source.as_bytes(), &[], SlotWhitespace::Python).unwrap();
    let javascript =
        stored_function(b"f", source.as_bytes(), &[], SlotWhitespace::JavaScript).unwrap();

    assert_eq!(
        python,
        "f () \n{ \n    for ((i=0; x; \u{feff}i++))\n    do\n        :;\n    done\n}".as_bytes()
    );
    assert_eq!(
        javascript,
        "f () \n{ \n    for ((\x1ci=0; \u{85}x; i++))\n    do\n        :;\n    done\n}".as_bytes()
    );
}

/// Every text is bash 5.2's own, for the job the line starts.
#[test]
fn a_job_is_named_as_the_shell_prints_each_of_its_stages() {
    for (line, stages) in [
        ("sleep 1 >/dev/null 2>&1", &["sleep 1 > /dev/null 2>&1"][..]),
        ("(sleep 1\necho x)", &["( sleep 1; echo x )"]),
        ("{ sleep 1&wait;}>f", &["{ sleep 1 & wait; } > f"]),
        (
            "if true;then { sleep 1;};fi",
            &["if true; then\n    { sleep 1; };\nfi"],
        ),
        (
            "while true& do { g(){ a;b;};g;};done",
            &[
                "while true & do\n    { function g () \n    { \n        a;\n        b\n    }; g; };\ndone",
            ],
        ),
        (
            "a $(b\nc) $( (d) ) <(e  f)",
            &["a $(b\nc) $( ( d )) <(e f)"],
        ),
        ("a $(<f;b)", &["a $(< f; b)"]),
        (
            "a>&$x 1>&$x 2>&$x >&2 <&- 4>&3-",
            &["a >&$x >&$x 2>&$x 1>&2 0>&- 4>&3-"],
        ),
        ("! a>f", &["a > f"]),
        ("! ! [ a ]", &["[ a ]"]),
        ("! { a;}>f", &["! { a; } > f"]),
        ("! a||b", &["! a || b"]),
        ("! { a;}<f|&b|c>g", &["{ a; } < f 2>&1", "b", "c > g"]),
        ("a&&b<f|c", &["a && b < f | c"]),
        ("a<<X|b\none\nX", &["a <<X\none\nX\n", "b"]),
        ("a<<X&&{ b;c;}\none\nX", &["a <<X && \none\nX\n { b; c; }"]),
        ("{ a<<X;b;}\none\nX", &["{ a <<X\none\nX\n b; }"]),
        ("{ a<<X& b;}\none\nX", &["{ a <<X &\none\nX\n  b; }"]),
        (
            "if a<<X;then b;fi\none\nX",
            &["if a <<X\none\nX\n then\n    b;\nfi"],
        ),
    ] {
        let tree = parse(line.as_bytes());
        let node = tree.named_children(0).next().unwrap();
        let printed = job(&tree, node, SlotWhitespace::Python).unwrap();
        let printed: Vec<_> = printed.into_iter().map(String::from_utf8).collect();
        let expected: Vec<_> = stages.iter().map(|text| Ok(text.to_string())).collect();
        assert_eq!(printed, expected, "{line}");
    }
    assert!(job(&parse(b"a"), 9, SlotWhitespace::Python).is_err());
}
