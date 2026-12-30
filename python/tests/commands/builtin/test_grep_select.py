from mirage.commands.builtin.grep_select import (
    excluded_by,
    file_admitted,
    parse_file_globs,
)
from mirage.commands.builtin.types import FileGlob, WalkFilters
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagBag, FlagView
from mirage.view.types import MountView


def _rules(*pairs: tuple[str, bool]) -> WalkFilters:
    return WalkFilters(
        file_globs=tuple(
            FileGlob(glob=glob, admit=admit) for glob, admit in pairs
        )
    )


def test_file_admitted_resolves_rules_in_line_order():
    # Pinned against GNU grep 3.11: the last matching rule decides.
    inc_then_exc = _rules(("*.txt", True), ("*.txt", False))
    assert not file_admitted("/d/a.txt", inc_then_exc)
    exc_then_inc = _rules(("*.txt", False), ("*.txt", True))
    assert file_admitted("/d/a.txt", exc_then_inc)


def test_file_admitted_no_match_default_follows_the_first_rule():
    # GNU 3.11: a file matching no rule is admitted only when the
    # first rule is an exclude.
    exc_first = _rules(("*.log", False), ("*.zzz", True))
    assert file_admitted("/d/a.txt", exc_first)
    inc_first = _rules(("*.zzz", True), ("*.log", False))
    assert not file_admitted("/d/a.txt", inc_first)


def test_file_admitted_empty_rules_admit_everything():
    assert file_admitted("/d/a.bin", WalkFilters())


def test_parse_file_globs_reads_dests_in_typed_order():
    exc_first = FlagView(
        {"exclude": ["notes.*"], "include": ["*.tex"]}, spec=SPECS["grep"]
    )
    assert parse_file_globs(exc_first) == (
        FileGlob(glob="notes.*", admit=False),
        FileGlob(glob="*.tex", admit=True),
    )
    inc_first = FlagView(
        {"include": ["*.tex"], "exclude": ["notes.*"]}, spec=SPECS["grep"]
    )
    assert parse_file_globs(inc_first) == (
        FileGlob(glob="*.tex", admit=True),
        FileGlob(glob="notes.*", admit=False),
    )


def test_parse_file_globs_keeps_interleaved_rules_in_line_order():
    flags = FlagBag({"include": ["*.txt", "a.txt"], "exclude": ["a.*"]})
    flags.occurrences = [
        ("include", "*.txt"),
        ("exclude", "a.*"),
        ("include", "a.txt"),
    ]
    assert parse_file_globs(FlagView(flags, spec=SPECS["grep"])) == (
        FileGlob(glob="*.txt", admit=True),
        FileGlob(glob="a.*", admit=False),
        FileGlob(glob="a.txt", admit=True),
    )


def _root(path: str) -> str:
    return "/models" if path.startswith("/models/") else "/data"


def _mounts(exclude) -> MountView:
    return MountView(
        descendants=lambda path: [],
        visible_descendants=lambda path: [],
        is_root=lambda path: False,
        root_of=_root,
        exclude=exclude,
    )


def test_excluded_by_asks_the_mount_serving_each_file():
    def exclude(path: str) -> tuple[str, ...]:
        return ("*.bin",) if path.startswith("/models/") else ()

    excluded = excluded_by(_mounts(exclude))
    assert excluded is not None
    assert excluded("/models/w.bin")
    assert not excluded("/data/w.bin")
    assert not excluded("/models/readme.md")


def test_excluded_by_looks_up_each_mounts_patterns_once():
    asked: list[str] = []

    def exclude(path: str) -> tuple[str, ...]:
        asked.append(path)
        return ("*.bin",) if path.startswith("/models/") else ()

    excluded = excluded_by(_mounts(exclude))
    assert excluded is not None
    paths = [f"/models/w{i}.bin" for i in range(3)] + ["/data/a.bin"] * 2
    assert [excluded(p) for p in paths] == [True, True, True, False, False]
    assert asked == ["/models/w0.bin", "/data/a.bin"]


def test_excluded_by_needs_a_mount_view_that_answers():
    assert excluded_by(None) is None
    assert excluded_by(_mounts(None)) is None
