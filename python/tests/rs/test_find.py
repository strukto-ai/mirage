import time
from datetime import datetime, timezone

import pytest

from mirage.commands.builtin.types import (
    ExecAction,
    PrintfAction,
    PrintfDirective,
    PrintfLiteral,
    RowAction,
)
from mirage.commands.errors import UsageError
from mirage.core.generic.find_eval import evaluate
from mirage.core.generic.types import (
    Access,
    Action,
    And,
    Count,
    Effects,
    Empty,
    FindEntry,
    Ids,
    Lname,
    Mtime,
    Name,
    NoOwner,
    Not,
    Or,
    Owner,
    Path,
    Perm,
    PredNode,
    Prune,
    Quit,
    Regex,
    TrueNode,
    Type,
    XType,
)
from mirage.rs.find import (
    age_bounds,
    find_layout,
    mtime_bounds,
    next_midnight,
    parse_find,
    parse_find_expression,
    strictly_after,
)


def test_parse_not_name():
    expr = parse_find_expression(["-not", "-name", "*.txt"])
    assert expr.tree == Not(Name("*.txt"))


def test_parse_bang_name():
    expr = parse_find_expression(["!", "-name", "*.txt"])
    assert expr.tree == Not(Name("*.txt"))


def test_parse_or_names():
    expr = parse_find_expression(["-name", "a", "-o", "-name", "b"])
    assert expr.tree == Or([Name("a"), Name("b")])


def test_parse_implicit_and():
    expr = parse_find_expression(["-type", "d", "-name", "a"])
    assert expr.tree == And([Type("d"), Name("a")])


def test_parse_explicit_and():
    expr = parse_find_expression(["-type", "d", "-a", "-not", "-empty"])
    assert expr.tree == And([Type("d"), Not(Empty())])


def test_or_lower_precedence_than_and():
    expr = parse_find_expression(
        ["-name", "a", "-o", "-name", "b", "-name", "c"]
    )
    assert expr.tree == Or([Name("a"), And([Name("b"), Name("c")])])


def test_grouping():
    expr = parse_find_expression(
        ["(", "-name", "a", "-o", "-name", "b", ")", "-type", "f"]
    )
    assert expr.tree == And([Or([Name("a"), Name("b")]), Type("f")])


def test_iname_path_empty():
    assert parse_find_expression(["-iname", "*.TXT"]).tree == Name(
        "*.TXT", icase=True
    )
    assert parse_find_expression(["-path", "*/x/*"]).tree == Path("*/x/*")
    assert parse_find_expression(["-empty"]).tree == Empty()


def test_globals_extracted_as_truenode():
    expr = parse_find_expression(
        ["-maxdepth", "2", "-mindepth", "1", "-name", "x"]
    )
    assert expr.maxdepth == 2
    assert expr.mindepth == 1
    assert evaluate(expr.tree, _ent(name="x.foo"), Effects()) is False
    assert evaluate(expr.tree, _ent(name="x"), Effects()) is True


def test_depth_first_is_depth_or_delete():
    assert parse_find_expression(["-depth"]).depth_first is True
    assert parse_find_expression(["-delete"]).depth_first is True
    assert parse_find_expression(["-print"]).depth_first is False


def test_size_extracted_global():
    expr = parse_find_expression(["-size", "+50c"])
    assert expr.min_size == 51
    assert expr.max_size is None


def test_size_bounds_follow_gnu_strictness():
    expr = parse_find_expression(["-size", "+0c"])
    assert (expr.min_size, expr.max_size) == (1, None)
    expr = parse_find_expression(["-size", "-2c"])
    assert (expr.min_size, expr.max_size) == (None, 1)
    expr = parse_find_expression(["-size", "2c"])
    assert (expr.min_size, expr.max_size) == (2, 2)


def test_mtime_bounds_count_whole_days_like_gnu():
    # GNU drops the fraction of a day, so +N needs N+1 whole days.
    now = 1_000_000.0
    day = 86400
    assert mtime_bounds("+", 0, now) == (None, now - day)
    assert mtime_bounds("+", 7, now) == (None, now - 8 * day)
    assert mtime_bounds("=", 1, now) == (now - 2 * day, now - day)
    assert mtime_bounds("-", 1, now) == (now - day, None)


def test_only_top_level_time_tests_narrow_the_window():
    # A test under -o or ! need not hold for a match, so it
    # leaves the window alone and the tree decides it per entry.
    expr = parse_find_expression(["-mtime", "+0", "-o", "-mtime", "-1"])
    assert (expr.mtime_min, expr.mtime_max) == (None, None)
    expr = parse_find_expression(["-mtime", "-1"])
    assert expr.mtime_min is not None
    assert expr.mtime_max is None
    expr = parse_find_expression(["-mtime", "1", "-o", "-mtime", "3"])
    assert (expr.mtime_min, expr.mtime_max) == (None, None)
    expr = parse_find_expression(["-mtime", "+0", "-o", "-name", "x"])
    assert (expr.mtime_min, expr.mtime_max) == (None, None)
    alone = parse_find_expression(["-mtime", "+2"])
    expr = parse_find_expression(
        ["-mtime", "+2", "-a", "(", "-mtime", "1", "-o", "-name", "x", ")"]
    )
    assert expr.mtime_min is None
    assert expr.mtime_max == pytest.approx(alone.mtime_max, abs=2)


@pytest.mark.parametrize("unit,factor", [("c", 1), ("", 512), ("G", 1024**3)])
def test_size_takes_uintmax_in_any_unit(unit, factor):
    expr = parse_find_expression(["-size", f"{2**64 - 1}{unit}"])
    assert expr.max_size == (2**64 - 1) * factor


def test_size_rounds_up_to_unit():
    # GNU -size -1k keeps only empty files; 1k keeps 1..1024 bytes;
    # +1k excludes a file of exactly 1024 bytes.
    expr = parse_find_expression(["-size", "-1k"])
    assert (expr.min_size, expr.max_size) == (None, 0)
    expr = parse_find_expression(["-size", "1k"])
    assert (expr.min_size, expr.max_size) == (1, 1024)
    expr = parse_find_expression(["-size", "+1k"])
    assert (expr.min_size, expr.max_size) == (1025, None)


def test_size_bare_number_counts_512_byte_blocks():
    # GNU: a bare -size N is N 512-byte blocks, so -2 keeps a 4-byte
    # file and 1 keeps 1..512 bytes.
    expr = parse_find_expression(["-size", "-2"])
    assert (expr.min_size, expr.max_size) == (None, 512)
    expr = parse_find_expression(["-size", "1"])
    assert (expr.min_size, expr.max_size) == (1, 512)
    expr = parse_find_expression(["-size", "+1"])
    assert (expr.min_size, expr.max_size) == (513, None)
    expr = parse_find_expression(["-size", "0"])
    assert (expr.min_size, expr.max_size) == (-511, 0)


@pytest.mark.parametrize(
    "spec,bounds",
    [
        ("2b", (513, 1024)),
        ("-2b", (None, 512)),
        ("2w", (3, 4)),
        ("-3w", (None, 4)),
        ("+1w", (3, None)),
        ("++1", (513, None)),
        ("-+1", (None, 0)),
    ],
)
def test_size_block_and_word_units(spec, bounds):
    expr = parse_find_expression(["-size", spec])
    assert (expr.min_size, expr.max_size) == bounds


@pytest.mark.parametrize(
    "spec,message",
    [
        ("", "find: invalid null argument to -size"),
        ("+", "find: invalid -size type `+'"),
        ("5x", "find: invalid -size type `x'"),
        ("5K", "find: invalid -size type `K'"),
        ("5 ", "find: invalid -size type ` '"),
        ("k", "find: Invalid argument `k' to -size"),
        ("5kk", "find: Invalid argument `5kk' to -size"),
        ("1.5", "find: Invalid argument `1.5' to -size"),
        ("+-1", "find: Invalid argument `+-1' to -size"),
        ("12ab", "find: Invalid argument `12ab' to -size"),
        (
            "18446744073709551616c",
            "find: Invalid argument `18446744073709551616c' to -size",
        ),
        (
            "18446744073709551616G",
            "find: Invalid argument `18446744073709551616G' to -size",
        ),
        (
            "+18446744073709551616",
            "find: Invalid argument `+18446744073709551616' to -size",
        ),
        (
            " 18446744073709551616",
            "find: Invalid argument ` 18446744073709551616' to -size",
        ),
    ],
)
def test_size_refusals_use_gnu_wording(spec, message):
    with pytest.raises(UsageError) as exc:
        parse_find_expression(["-size", spec])
    assert str(exc.value) == message


def test_empty_expression_is_true():
    assert parse_find_expression([]).tree == TrueNode()


def test_unbalanced_paren_raises():
    with pytest.raises(UsageError):
        parse_find_expression(["(", "-name", "a"])


@pytest.mark.parametrize(
    "tokens",
    [
        ["-maxdepth", "abc"],
        ["-maxdepth", "12abc"],
        ["-mindepth", "x"],
        ["-mindepth", "2x"],
        ["-size", ""],
        ["-size", "abc"],
        ["-size", "12ab"],
        ["-mtime", ""],
        ["-mtime", "3x"],
    ],
)
def test_invalid_numeric_arg_raises_find_parse_error(tokens):
    with pytest.raises(UsageError):
        parse_find_expression(tokens)


def _ent(name="a", kind="f"):
    return FindEntry(key="/" + name, name=name, kind=kind, depth=1)


@pytest.mark.parametrize(
    "tokens",
    [
        ["-boguspredicate"],
        ["-nam", "*.txt"],
    ],
)
def test_unsupported_predicate_raises(tokens):
    with pytest.raises(UsageError, match="unknown predicate"):
        parse_find_expression(tokens)


def test_prune_is_a_tree_node_that_short_circuits_past_the_print():
    expr = parse_find_expression(
        ["-path", "./skip", "-prune", "-o", "-type", "f", "-print"]
    )
    assert expr.tree == Or(
        [And([Path("./skip"), Prune()]), And([Type("f"), Action("print")])]
    )
    assert expr.actions == [RowAction("print")]
    assert expr.depth_first is False


def test_time_tests_sit_in_the_tree_at_their_position():
    expr = parse_find_expression(["-newermt", "2010-01-01", "-prune"])
    assert isinstance(expr.tree, And)
    assert expr.tree.kids == [Mtime(expr.mtime_min, expr.mtime_max), Prune()]
    assert expr.mtime_min is not None and expr.mtime_max is None
    expr = parse_find_expression(["-prune", "-mtime", "+3650"])
    assert expr.tree.kids == [Prune(), Mtime(expr.mtime_min, expr.mtime_max)]
    assert expr.mtime_max is not None
    # -newer stays a plain true until the executor resolves it into
    # -newermt, since only the dispatcher can stat the reference.
    expr = parse_find_expression(["-newer", "ref", "-prune"])
    assert expr.tree.kids == [TrueNode(), Prune()]
    assert expr.newer == ["ref"]


def test_prune_is_inert_under_an_explicit_depth():
    expr = parse_find_expression(
        ["-depth", "-path", "./skip", "-prune", "-o", "-type", "f", "-print"]
    )
    assert expr.tree == Or(
        [
            And([TrueNode(), Path("./skip"), TrueNode()]),
            And([Type("f"), Action("print")]),
        ]
    )
    assert expr.depth_first is True


def test_prune_with_delete_is_gnus_refusal():
    # GNU findutils 4.10.0, pinned on debian:stable-slim.
    message = (
        "find: The -delete action automatically turns on -depth, but "
        "-prune does nothing when -depth is in effect.  If you want "
        "to carry on anyway, just explicitly use the -depth option."
    )
    with pytest.raises(UsageError) as exc:
        parse_find_expression(
            ["-path", "./skip", "-prune", "-o", "-name", "*.tmp", "-delete"]
        )
    assert str(exc.value) == message
    expr = parse_find_expression(
        [
            "-depth",
            "-path",
            "./skip",
            "-prune",
            "-o",
            "-name",
            "*.tmp",
            "-delete",
        ]
    )
    assert expr.actions == [RowAction("delete")]


@pytest.mark.parametrize("ftype", ["b", "c", "d", "p", "f", "l", "s"])
def test_valid_type_letters_accepted(ftype):
    assert parse_find_expression(["-type", ftype]).tree == Type(ftype)


@pytest.mark.parametrize("ftype", ["x", "z", "dir"])
def test_invalid_type_letter_raises(ftype):
    with pytest.raises(UsageError):
        parse_find_expression(["-type", ftype])


def test_deeply_nested_expression_raises_not_recursion_error():
    tokens = ["("] * 500 + ["-name", "x"] + [")"] * 500
    with pytest.raises(UsageError):
        parse_find_expression(tokens)


def test_deeply_nested_not_raises_not_recursion_error():
    tokens = ["-not"] * 500 + ["-name", "x"]
    with pytest.raises(UsageError):
        parse_find_expression(tokens)


@pytest.mark.parametrize(
    "tokens,op",
    [
        (["!"], "!"),
        (["-not"], "-not"),
        (["-name", "a", "!"], "!"),
        (["-name", "a", "-not"], "-not"),
        (["!", "!"], "!"),
        (["-name", "a", "-a"], "-a"),
        (["-name", "a", "-and"], "-and"),
        (["-name", "a", "-o"], "-o"),
        (["-name", "a", "-or"], "-or"),
    ],
)
def test_operator_with_nothing_after_it_names_the_operator(tokens, op):
    # GNU findutils 4.10.0, pinned on debian:stable-slim. Reachable only
    # since `!` became an expression token: a dangling `!` used to be a
    # start point, so find printed the whole tree and blamed a missing
    # path instead.
    with pytest.raises(
        UsageError, match=f"^find: expected an expression after '{op}'$"
    ):
        parse_find_expression(tokens)


@pytest.mark.parametrize(
    "tokens,op",
    [
        (["(", "!", ")"], "!"),
        (["(", "-not", ")"], "-not"),
        (["(", "-name", "a", "-a", ")"], "-a"),
        (["(", "-name", "a", "-and", ")"], "-and"),
        (["(", "-name", "a", "-o", ")"], "-o"),
        (["(", "-name", "a", "-or", ")"], "-or"),
    ],
)
def test_operator_closed_by_paren_names_both(tokens, op):
    with pytest.raises(
        UsageError,
        match=f"^find: expected an expression between '{op}' and '\\)'$",
    ):
        parse_find_expression(tokens)


def test_exec_per_match_and_batched():

    expr = parse_find_expression(
        ["-name", "*.txt", "-exec", "echo", "got", "{}", ";"]
    )
    assert expr.execs == [ExecAction(("echo", "got", "{}"), batch=False)]
    # The action is an Action node in the tree, as every action is.
    assert expr.tree == And([Name("*.txt"), Action("exec")])
    expr = parse_find_expression(["-exec", "echo", "{}", "+"])
    assert expr.execs == [ExecAction(("echo", "{}"), batch=True)]
    assert expr.tree == Action("exec", batch=True)


def test_batched_exec_is_true_whatever_the_command_exits():
    # GNU: `-exec ... {} +` always returns true, so the next arm never
    # sees a row through it and the executor's late status is harmless.
    expr = parse_find_expression(
        ["-type", "d", "-exec", "echo", "{}", "+", "-o", "-prune"]
    )
    assert expr.tree == Or(
        [And([Type("d"), Action("exec", batch=True)]), Prune()]
    )


def test_exec_allowed_after_a_parenthesized_or():
    expr = parse_find_expression(
        [
            "(",
            "-name",
            "a",
            "-o",
            "-name",
            "b",
            ")",
            "-exec",
            "echo",
            "{}",
            ";",
        ]
    )
    assert len(expr.execs) == 1
    assert expr.tree == And([Or([Name("a"), Name("b")]), Action("exec")])


def _action_places(node: PredNode) -> list[int]:
    if isinstance(node, Action):
        return [node.index]
    if isinstance(node, Not):
        return _action_places(node.kid)
    if isinstance(node, (And, Or)):
        return [place for kid in node.kids for place in _action_places(kid)]
    return []


@pytest.mark.parametrize(
    "tokens, actions",
    [
        (
            ["-name", "a", "-print", "-o", "-name", "b", "-print0"],
            [RowAction("print"), RowAction("print0")],
        ),
        (
            ["(", "-name", "a", "-print", ")", "-print"],
            [RowAction("print"), RowAction("print")],
        ),
        (["!", "-print"], [RowAction("print")]),
        (["!", "(", "-name", "a", "-print", ")"], [RowAction("print")]),
        (["-name", "a", "-o", "-print", "-name", "b"], [RowAction("print")]),
        (["-name", "a", "-o", "-print", "-prune"], [RowAction("print")]),
        (
            ["-print", "-o", "-delete"],
            [RowAction("print"), RowAction("delete")],
        ),
        (
            ["-name", "a", "-print", "-o", "-name", "b", "-print"],
            [RowAction("print"), RowAction("print")],
        ),
    ],
)
def test_an_action_stands_where_it_was_typed_and_names_its_place(
    tokens, actions
):
    # Each action node carries its place in the list, so the walk can tell
    # the executor which ones a row reached.
    expr = parse_find_expression(tokens)
    assert expr.actions == actions
    assert _action_places(expr.tree) == list(range(len(actions)))


@pytest.mark.parametrize(
    "tokens, message",
    [
        (["!", "-exec", "true", ";"], "find: -exec is not supported under !"),
        (
            ["-exec", "true", ";", "-o", "-print"],
            "find: -exec must end the expression under -o, ! or parentheses",
        ),
        (
            ["(", "-exec", "true", ";", "-print", ")", "-o", "-ls"],
            "find: -exec must end the expression under -o, ! or parentheses",
        ),
        (
            ["-exec", "true", ";", "-prune"],
            "find: -prune is not supported after an -exec that runs per entry",
        ),
    ],
)
def test_a_per_entry_exec_is_refused_where_its_status_would_decide_more(
    tokens, message
):
    with pytest.raises(UsageError) as exc:
        parse_find_expression(tokens)
    assert str(exc.value) == message


_AFTER_DELETE = (
    "find: only a test of an entry's name or type is supported after -delete"
)


@pytest.mark.parametrize(
    "line",
    [
        "-delete -false -o -empty -print",
        "! -delete -o -empty -print",
        "! -delete -empty",
        "-delete -name x -o -size 0 -delete",
        "( -delete -o -print ) -name x -o -empty",
        "-delete -delete -o -empty -print",
    ],
)
def test_a_state_test_is_refused_past_an_or_a_removed_entry_can_reach(line):
    # A -delete that removed the entry can leave its own -o term false,
    # and the next term's test would read the entry as it was.
    with pytest.raises(UsageError) as exc:
        parse_find_expression(line.split())
    assert str(exc.value) == _AFTER_DELETE


@pytest.mark.parametrize(
    "line, actions",
    [
        ("-delete -o -empty -print", 2),
        ("-name a -delete -o -empty -delete", 2),
        ("-name a -delete -print -o -empty -print", 3),
        ("-type f -delete -print -o -type d -print", 3),
        ("-delete -false -o -name a -print", 2),
        ("! -delete -print", 2),
        ("-maxdepth 0 -delete -o -print", 2),
    ],
)
def test_a_delete_stands_before_an_or_and_under_a_not(line, actions):
    # A -delete that fails is false and changes nothing, so what find
    # goes on to reads the entry as the walk did.
    assert len(parse_find_expression(line.split()).actions) == actions


@pytest.mark.parametrize(
    "line",
    [
        "! ( -name a -o -name b ) -print -ls",
        "-type f ( -name a -o ( -name b -o -name c ) ) -print0 -print",
    ],
)
def test_an_or_among_tests_keeps_the_action_chain(line):
    # GNU runs both actions on every row the tests keep; the -o sits in a
    # test, so no action is under it and the chain runs in order.
    assert len(parse_find_expression(line.split()).actions) == 2


def test_actions_are_recorded_in_order():
    expr = parse_find_expression(
        ["-delete", "-exec", "echo", "{}", ";", "-print0", "-ls", "-print"]
    )
    assert expr.actions == [
        RowAction("delete"),
        ExecAction(("echo", "{}")),
        RowAction("print0"),
        RowAction("ls"),
        RowAction("print"),
    ]


def test_newer_records_the_reference_and_newermt_a_strict_bound():
    expr = parse_find_expression(["-newer", "d/a.txt", "-name", "*.txt"])
    assert expr.newer == ["d/a.txt"]
    assert expr.mtime_min is None
    expr = parse_find_expression(["-newermt", "2020-01-01"])
    assert expr.mtime_min == strictly_after(1577836800.0)
    assert expr.mtime_min > 1577836800.0
    assert expr.mtime_max is None


def test_exec_spans_cover_the_action_words():
    argv = [
        "/d",
        "-exec",
        "echo",
        "{}",
        ";",
        "-name",
        "x",
        "-exec",
        "a",
        "{}",
        "+",
        "-print",
    ]
    assert find_layout(argv).spans == [(1, 4), (7, 10)]
    assert find_layout(["-exec", "a", "b"]).spans == [(0, 2)]
    assert find_layout(["-name", "x"]).spans == []


@pytest.mark.parametrize(
    "operand,seconds",
    [("yesterday", 86400), ("24 hours ago", 86400), ("now", 0)],
)
def test_newermt_accepts_relative_dates(operand, seconds):
    before = time.time()
    expr = parse_find_expression(["-newermt", operand])
    assert before - seconds <= expr.mtime_min <= time.time() - seconds


def test_newermt_accepts_an_epoch_timestamp():
    expr = parse_find_expression(["-newermt", "@1700000000"])
    assert 1700000000 < expr.mtime_min < 1700000000.001


_ACTIONS = [
    ["-exec", "echo", "{}", ";"],
    ["-exec", "echo", "{}", "+"],
    ["-print"],
    ["-delete"],
    ["-printf", "%p"],
]
_TESTS = [
    ["-name", "*.txt"],
    ["-type", "f"],
    ["-size", "+1c"],
    ["-newermt", "yesterday"],
    ["-newer", "ref"],
    ["-empty"],
]
# The actions that can change the entry they run on, and the tests no
# action changes the answer of.
_CHANGING = (_ACTIONS[0], _ACTIONS[3])
_NAMED = (_TESTS[0], _TESTS[1])
_STALE = [
    (action, test)
    for action in _CHANGING
    for test in _TESTS
    if test not in _NAMED
]


@pytest.mark.parametrize(
    ("action", "test"),
    [
        (action, test)
        for action in _ACTIONS
        for test in _TESTS
        if (action, test) not in _STALE
    ],
)
def test_a_test_after_an_action_stays_in_the_tree_and_bounds_no_row(
    action, test
):
    # A row that reached the action is kept whatever the later test says,
    # so that test narrows neither the size window nor the time window.
    expr = parse_find_expression(action + test)
    assert isinstance(expr.tree, And)
    assert isinstance(expr.tree.kids[0], Action)
    assert len(expr.tree.kids) == 2
    assert (expr.min_size, expr.max_size) == (None, None)
    assert (expr.mtime_min, expr.mtime_max) == (None, None)


@pytest.mark.parametrize(("action", "test"), _STALE)
def test_a_test_of_an_entrys_state_is_refused_after_what_can_change_it(
    action, test
):
    # The walk answers a test before any action runs, where find stats
    # the entry afresh, so such a test would read what a command or a
    # -delete has since changed.
    after = (
        "-delete" if action == ["-delete"] else "an -exec that runs per entry"
    )
    with pytest.raises(UsageError) as exc:
        parse_find_expression(action + test)
    assert str(exc.value) == (
        "find: only a test of an entry's name or type is supported "
        f"after {after}"
    )


def test_a_test_before_the_first_action_still_bounds_every_row():
    before = parse_find_expression(
        ["-size", "+1c", "-newermt", "@100", "-print", "-size", "-9c"]
    )
    assert (before.min_size, before.max_size) == (2, None)
    assert before.mtime_min is not None
    nested = parse_find_expression(
        ["(", "-name", "a", "-print", ")", "-size", "+1c"]
    )
    assert nested.min_size is None


@pytest.mark.parametrize(
    "value",
    [
        "2026-02-31",
        "2025-02-29",
        "2026-04-31",
        "2026-00-01",
        "2026-13-01",
        "2026-01-00",
        "2026-01-32",
        "2026-02-31T12:00:00Z",
        "2026-02-31 1 day",
        "2026-01-01T24:00:00",
        "2026-01-01T12:60:00",
    ],
)
def test_newermt_rejects_invalid_calendar_fields(value):
    with pytest.raises(UsageError, match="I cannot figure out"):
        parse_find_expression(["-newermt", value])


@pytest.mark.parametrize(
    "tokens, message",
    [
        (
            ["-newer", "ref", "-o", "-name", "keep"],
            "find: -newer is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
        (
            ["-name", "keep", "-o", "-newer", "ref"],
            "find: -newer is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
        (
            ["!", "-newer", "ref"],
            "find: -newer is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
        (
            ["(", "-newer", "ref", ")"],
            "find: -newer is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
        (
            ["-newermt", "2000-01-01", "-o", "-name", "keep"],
            "find: -newermt is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
        (
            ["-name", "keep", "-o", "-newermt", "2000-01-01"],
            "find: -newermt is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
        (
            ["!", "-newermt", "2000-01-01"],
            "find: -newermt is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
        (
            ["(", "-newermt", "2000-01-01", ")"],
            "find: -newermt is supported only in a top-level -a chain, "
            "not under -o, ! or parentheses",
        ),
    ],
)
def test_newer_placement_refusals(tokens, message):
    with pytest.raises(UsageError) as exc:
        parse_find_expression(tokens)
    assert str(exc.value) == message


def test_top_level_windows_intersect_and_or_windows_stay_open():
    # GNU: every test in the implicit -a chain must hold, so `-newermt a
    # -newermt b` keeps what is newer than both and `-mtime +2 -mtime
    # -1` keeps nothing; a test under -o leaves the window open.
    later = parse_find_expression(["-newermt", "2021-06-01"]).mtime_min
    for order in (["2020-06-01", "2021-06-01"], ["2021-06-01", "2020-06-01"]):
        expr = parse_find_expression(
            ["-newermt", order[0], "-newermt", order[1]]
        )
        assert (expr.mtime_min, expr.mtime_max) == (later, None)
    expr = parse_find_expression(["-mtime", "+2", "-mtime", "-1"])
    assert expr.mtime_min is not None and expr.mtime_max is not None
    assert expr.mtime_min > expr.mtime_max
    both = parse_find_expression(["-mtime", "-1", "-mtime", "-3"])
    either = parse_find_expression(["-mtime", "-1", "-o", "-mtime", "-3"])
    assert both.mtime_min is not None and both.mtime_max is None
    assert (either.mtime_min, either.mtime_max) == (None, None)


def test_printf_compiles_once_into_parts_the_action_carries():
    expr = parse_find_expression(["-printf", "%p\\t%s\\q"])
    (action,) = expr.actions
    assert action == PrintfAction(
        "%p\\t%s\\q",
        (
            PrintfDirective("p"),
            PrintfLiteral("\t"),
            PrintfDirective("s"),
            PrintfLiteral("\\q"),
        ),
        True,
    )
    assert expr.warnings == ["find: warning: unrecognized escape `\\q'"]


def test_a_bound_time_test_folds_by_where_it_sat():
    parsed = parse_find(["-newer", "old", "-newer", "new"])
    assert parsed.newer == ["old", "new"]
    unresolved = parsed.bind()
    assert (unresolved.mtime_min, unresolved.mtime_max) == (None, None)
    assert unresolved.tree == And([TrueNode(), TrueNode()])
    bound = parsed.bind([100.0, 200.0])
    assert bound.mtime_min == strictly_after(200.0)
    assert bound.tree == And(
        [
            Mtime(strictly_after(100.0), None),
            Mtime(strictly_after(200.0), None),
        ]
    )


def test_a_mtime_counts_days_from_the_clock_bound_with_it():
    parsed = parse_find(["-mtime", "+2"])
    assert parsed.bind(now=1000000.0).mtime_max == 1000000.0 - 3 * 86400
    assert parse_find(["-mtime", "-2"]).bind(now=1000000.0).mtime_min == (
        1000000.0 - 2 * 86400
    )
    equal = parse_find(["-mtime", "2"]).bind(now=1000000.0)
    assert (equal.mtime_min, equal.mtime_max) == (
        1000000.0 - 3 * 86400,
        1000000.0 - 2 * 86400,
    )


def test_a_newermt_that_is_no_date_is_refused_in_gnus_words():
    with pytest.raises(UsageError, match="^find: I cannot figure out"):
        parse_find(["-newermt", "nope"]).bind()


IDS = Ids(
    users={"root": 0, "bob": 1000}, groups={"root": 0}, uid=1000, gid=1000
)


def test_the_new_tests_bind_to_their_nodes():
    expr = parse_find(
        [
            "-regex",
            "a.*",
            "-ilname",
            "x",
            "-xtype",
            "l",
            "-perm",
            "/u=x",
            "-links",
            "+1",
            "-user",
            "bob",
            "-nogroup",
            "-writable",
            "-ipath",
            "D*",
            "-quit",
        ]
    ).bind(env={"LC_ALL": "C.UTF-8"}, ids=IDS)
    assert isinstance(expr.tree, And)
    assert expr.tree.kids == [
        Regex("a.*", utf8=True),
        Lname("x", icase=True),
        XType("l"),
        Perm(0o100, "any"),
        Count("links", "+", 1, ids=IDS),
        Owner(1000, ids=IDS),
        NoOwner(group=True, ids=IDS),
        Access("w"),
        Path("D*", icase=True),
        Quit(),
    ]
    assert expr.actions == []


def test_user_reads_a_name_then_a_number_with_an_optional_plus():
    for text, uid in (("bob", 1000), ("+0", 0), ("4242", 4242)):
        tree = parse_find(["-user", text]).bind(ids=IDS).tree
        assert tree == Owner(uid, ids=IDS)
    for text in ("toString", "++5", "\u00b2"):
        with pytest.raises(UsageError):
            parse_find(["-user", text]).bind(ids=IDS)
    plus = Ids(users={"+42": 1000}, groups={"+42": 1000}, uid=1000, gid=1000)
    for test in ("-user", "-group"):
        tree = parse_find([test, "+42"]).bind(ids=plus).tree
        assert tree == Owner(42, group=test == "-group", ids=plus)


def test_the_new_actions_carry_their_file_and_directory():
    expr = parse_find_expression(
        [
            "-execdir",
            "echo",
            "{}",
            "+",
            "-fprintf",
            "out",
            "%p",
            "-fprint",
            "out",
        ]
    )
    assert expr.actions[0] == ExecAction(
        ("echo", "{}"), batch=True, in_dir=True
    )
    assert isinstance(expr.actions[1], PrintfAction)
    assert expr.actions[1].file == "out"
    assert expr.files == ["out"]
    listed = parse_find_expression(["-follow", "-files0-from", "list"])
    assert (listed.follow, listed.files0_from) == (True, "list")


def test_a_minute_count_rounds_the_age_up():
    now = 10_000.0
    lo, hi = age_bounds("=", 2, True, now)
    assert lo == now - 120 and hi is not None and now - 61 < hi < now - 60
    lo, hi = age_bounds("+", 2, True, now)
    assert lo is None and hi is not None and now - 121 < hi < now - 120
    lo, hi = age_bounds("-", 1.5, True, now)
    assert hi is None and lo is not None and now - 90 < lo < now - 89
    assert age_bounds("=", 1, False, now) == mtime_bounds("=", 1, now)


def test_only_a_modification_time_narrows_the_window():
    expr = parse_find_expression(["-amin", "-5", "-mmin", "-10"])
    assert isinstance(expr.tree, And)
    fields = [kid.field for kid in expr.tree.kids if isinstance(kid, Mtime)]
    assert fields == ["a", "m"]
    assert expr.mtime_min is not None
    only_access = parse_find_expression(["-atime", "1"])
    assert (only_access.mtime_min, only_access.mtime_max) == (None, None)


def test_daystart_measures_from_the_midnight_ending_today():
    now = datetime(2024, 3, 9, 15, 30, tzinfo=timezone.utc).timestamp()
    midnight = datetime(2024, 3, 10, tzinfo=timezone.utc).timestamp()
    assert next_midnight(now, timezone.utc) == midnight
    expr = parse_find(["-daystart", "-mtime", "0"]).bind(
        now=now, env={"TZ": "UTC"}
    )
    assert expr.mtime_max == midnight


def test_a_batched_command_wider_than_the_line_stops_the_reading():
    # findutils 4.10 refuses it while it parses: the references and
    # warnings typed before it are read, the words after it are not.
    fit = "find: cannot fit single argument within argument list size limit"
    batch = ["-exec", "echo", "aaaa", "{}", "+"]
    assert parse_find(batch, width=10).refusal() is None
    assert parse_find(batch).refusal() is None
    assert (
        parse_find(["-exec", "echo", "aaaa", "{}", ";"], width=1).refusal()
        is None
    )
    parsed = parse_find(
        ["-newer", "r", "-printf", "\\q", *batch, "-newer", "s", "-bogus"],
        width=9,
    )
    refused = parsed.refusal()
    assert refused is not None
    assert (str(refused), refused.exit_code) == (
        f"find: warning: unrecognized escape `\\q'\n{fit}",
        1,
    )
    assert parsed.newer == ["r"]
