import pytest

from mirage.commands.builtin.generic.archive.types import Walked
from mirage.commands.builtin.generic.archive.walk import OperandWalk
from mirage.commands.builtin.generic.tar import (
    excluded,
    member_name,
    plan_create,
    pruned,
    strip_prefix,
)
from mirage.commands.builtin.generic.tar.create import Exclusion
from mirage.commands.builtin.generic.tar.types import CreateResult, Notice
from mirage.types import (
    ContentType,
    FileStat,
    FileType,
    PathSpec,
)
from mirage.utils.key_prefix import mount_key
from mirage.workspace.planner.walk import SiblingReads
from tests.fixtures.vfs_io import link_view as _links
from tests.fixtures.vfs_io import mount_view as _mounts


def _spec(path: str, prefix: str = "") -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, prefix),
        virtual=path,
        directory=path,
        resolved=True,
    )


def _raw(path: str, raw: str, prefix: str = "") -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, prefix),
        virtual=path,
        directory=path,
        resolved=True,
        raw_path=raw,
    )


class _Tree:
    """A tiny in-memory backend: files by path, directories derived."""

    def __init__(self, files: dict[str, bytes], dirs: tuple[str, ...] = ()):
        self.files = dict(files)
        self.dirs = set(dirs)
        for path in files:
            parent = path.rsplit("/", 1)[0]
            while parent:
                self.dirs.add(parent)
                parent = parent.rsplit("/", 1)[0] if "/" in parent else ""

    async def stat(self, path):
        key = path.virtual.rstrip("/") or "/"
        if key in self.dirs:
            return FileStat(name=key, type=FileType.DIRECTORY)
        if key in self.files:
            return FileStat(
                name=key,
                type=FileType.FILE,
                content=ContentType.TEXT,
                size=len(self.files[key]),
            )
        raise FileNotFoundError(key)

    async def walk(self, path, find_type):
        base = path.virtual.rstrip("/") or "/"
        pool = self.dirs if find_type == "d" else self.files
        closed = getattr(self, "closed", ())
        return Walked(
            paths=tuple(
                sorted(
                    p
                    for p in pool
                    if (p == base or p.startswith(base.rstrip("/") + "/"))
                    and not any(p.startswith(c + "/") for c in closed)
                )
            ),
            unreadable=tuple(
                c for c in closed if c.startswith(base.rstrip("/") + "/")
            ),
        )

    async def is_dir(self, path):
        return (path.virtual.rstrip("/") or "/") in self.dirs


async def _plan(
    tree: _Tree,
    paths,
    dereference: bool = False,
    archive: str = "/out.tar",
    **options,
) -> CreateResult:
    return await plan_create(
        paths,
        archive=_spec(archive),
        exclude=(),
        dereference=dereference,
        stat=tree.stat,
        walk=OperandWalk(tree.walk, SiblingReads(None)),
        is_dir=tree.is_dir,
        **options,
    )


def _names(plan: CreateResult) -> list[str]:
    return [member.name for member in plan.members]


def test_excluded_matches_whole_name_and_every_component_suffix():
    assert excluded("d/sub/b.txt", Exclusion("sub/b.txt"))
    # The pattern is anchored at a component boundary, not mid-name.
    assert not excluded("d/abc.txt", Exclusion("bc.txt"))


def test_pruned_takes_the_children_of_an_excluded_directory():
    names = ["d/", "d/a.txt", "d/sub/", "d/sub/b.txt"]
    assert pruned(names, [Exclusion("sub")]) == ["d/", "d/a.txt"]
    assert pruned(names, [Exclusion("sub/b.txt")]) == [
        "d/",
        "d/a.txt",
        "d/sub/",
    ]
    assert pruned(names, []) == names


@pytest.mark.parametrize(
    "path,kind,name",
    [
        ("/data/d", "dir", "data/d/"),
        ("sub/..", "dir", "./"),
    ],
)
def test_member_name_strips_the_leading_slash_and_marks_directories(
    path: str, kind: str, name: str
):
    assert member_name(path, kind) == name


# Every row is GNU tar 1.35 on debian:stable-slim: `tar -cf` for the
# notice, `tar -tf` for the stored name.
STRIP_PREFIX_ROWS = [
    ("x/../y/f3", "y/f3", "x/../"),
    # A `.` climbs nowhere, so GNU stores it and says nothing.
    ("./file", "./file", ""),
    # Nothing survives the traversal; `member_name` supplies the name.
    ("sub/..", "", "sub/.."),
    # The whole run of leading slashes goes, and is named as typed.
    ("//data/g", "data/g", "//"),
]


@pytest.mark.parametrize("spelled,name,prefix", STRIP_PREFIX_ROWS)
def test_strip_prefix_drops_through_the_last_dotdot(
    spelled: str, name: str, prefix: str
):
    assert strip_prefix(spelled) == (name, prefix)


@pytest.mark.asyncio
async def test_create_announces_a_prefix_and_plans_what_it_could_stat():
    tree = _Tree({"/base/file": b"x"}, dirs=("/base", "/base/sub"))
    plan = await _plan(
        tree, [_raw("/base/file", "../file"), _raw("/base/nope", "nope")]
    )
    assert plan.exit_code == 2
    assert plan.notices == (
        Notice("tar: Removing leading `../' from member names", 0),
        Notice("tar: Removing leading `../' from hard link targets", 1),
        Notice("tar: nope: Cannot stat: No such file or directory", 1),
    )
    assert _names(plan) == ["file"]


@pytest.mark.asyncio
async def test_create_plans_a_symlink_as_a_symlink():
    """The router must not dereference an operand before the planner sees
    it, and a walk must not dereference what it meets.
    """
    tree = _Tree({"/d/a.txt": b"a"}, dirs=("/d",))
    links = _links({"/d/link.txt": "a.txt", "/link": "/d/a.txt"})
    plan = await _plan(
        tree, [_raw("/d", "d"), _raw("/link", "link")], links=links
    )
    stored = {m.name: m.target for m in plan.members if m.kind == "link"}
    assert stored == {"d/link.txt": "a.txt", "link": "/d/a.txt"}


@pytest.mark.asyncio
async def test_dereference_passes_over_a_dangling_link_and_exits_one():
    # GNU tar 1.35 fails the run only for an operand that leads nowhere.
    tree = _Tree({"/d/a.txt": b"alpha"}, dirs=("/d",))
    links = _links({"/d/bad": "/d/nope"})
    plan = await _plan(tree, [_raw("/d", "d")], dereference=True, links=links)
    assert plan.exit_code == 1
    assert plan.notices == (
        Notice("tar: d/bad: File removed before we read it", 2),
    )
    assert _names(plan) == ["d/", "d/a.txt"]


@pytest.mark.asyncio
async def test_create_stops_at_a_nested_mount_and_says_so():
    tree = _Tree({"/d/a.txt": b"a"}, dirs=("/d", "/d/nested"))
    mounts = _mounts(descendants=("/d/nested",), roots=("/", "/d/nested"))
    plan = await _plan(tree, [_raw("/d", "d")], mounts=mounts)
    assert plan.exit_code == 0
    assert plan.notices == (
        Notice(
            "tar: d/nested/: file is on a different filesystem; not dumped",
            3,
        ),
    )
    # The mountpoint stays an entry; only its contents are left out.
    assert _names(plan) == ["d/", "d/a.txt", "d/nested/"]


@pytest.mark.asyncio
async def test_create_reports_a_directory_it_may_not_open_and_leaves_it_out():
    # Pinned on GNU tar 1.35 (debian:stable-slim) as an unprivileged user
    # over a mode-000 directory: "Cannot open: Permission denied", named
    # as the operand was typed, no entry of its own, exit 2.
    tree = _Tree(
        {"/d/a.txt": b"x", "/d/sealed/s": b"s"}, dirs=("/d", "/d/sealed")
    )
    tree.closed = ("/d/sealed",)
    plan = await _plan(tree, [_raw("/d", "/d")])
    assert plan.exit_code == 2
    assert plan.notices == (
        Notice("tar: Removing leading `/' from member names", 0),
        Notice("tar: /d/sealed: Cannot open: Permission denied", 2),
    )
    assert _names(plan) == ["d/", "d/a.txt"]


@pytest.mark.asyncio
async def test_create_places_each_notice_where_the_walk_met_it():
    # GNU tar 1.35 (debian:stable-slim), `tar -cvf x.tar d missing g`:
    # d/, d/f, the missing operand's line, then g.
    tree = _Tree({"/d/f": b"a", "/g": b"b"}, dirs=("/d",))
    plan = await _plan(
        tree, [_raw("/d", "d"), _raw("/missing", "missing"), _raw("/g", "g")]
    )
    assert plan.notices == (
        Notice("tar: missing: Cannot stat: No such file or directory", 2),
    )
    assert _names(plan) == ["d/", "d/f", "g"]


@pytest.mark.asyncio
async def test_create_places_a_closed_directory_among_its_siblings():
    # GNU names a directory it may not open where the walk meets it,
    # between the siblings before and after it.
    tree = _Tree(
        {"/d/a": b"a", "/d/m/s": b"s", "/d/z": b"z"}, dirs=("/d", "/d/m")
    )
    tree.closed = ("/d/m",)
    plan = await _plan(tree, [_raw("/d", "d")])
    assert plan.notices == (
        Notice("tar: d/m: Cannot open: Permission denied", 2),
    )
    assert _names(plan) == ["d/", "d/a", "d/z"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operands,dereference,expected",
    [
        # One operand and no -h: GNU records no name and says nothing.
        ([("/g", "/g")], False, ()),
        # The same file twice: recorded the first time only, so only the
        # prefix its first name lost is said.
        (
            [("/g", "/g"), ("/g", "../g")],
            False,
            (
                Notice("tar: Removing leading `/' from member names", 0),
                Notice("tar: Removing leading `/' from hard link targets", 1),
                Notice("tar: Removing leading `../' from member names", 1),
            ),
        ),
        # Two files: each recorded, each prefix said once.
        (
            [("/g", "/g"), ("/h", "../h")],
            False,
            (
                Notice("tar: Removing leading `/' from member names", 0),
                Notice("tar: Removing leading `/' from hard link targets", 1),
                Notice("tar: Removing leading `../' from member names", 1),
                Notice(
                    "tar: Removing leading `../' from hard link targets", 2
                ),
            ),
        ),
        # -h follows links, so one operand is enough.
        (
            [("/g", "/g")],
            True,
            (
                Notice("tar: Removing leading `/' from member names", 0),
                Notice("tar: Removing leading `/' from hard link targets", 1),
            ),
        ),
    ],
    ids=["one_operand", "one_file_twice", "two_files", "dereference"],
)
async def test_create_says_once_which_prefix_a_recorded_name_lost(
    operands: list[tuple[str, str]],
    dereference: bool,
    expected: tuple[Notice, ...],
):
    tree = _Tree({"/g": b"b", "/h": b"c"})
    plan = await _plan(
        tree, [_raw(v, r) for v, r in operands], dereference=dereference
    )
    if not expected:
        assert [n.line for n in plan.notices] == [
            "tar: Removing leading `/' from member names"
        ]
        return
    assert plan.notices == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "compressed,names,notices",
    [
        (
            False,
            ["d/", "d/f"],
            (
                Notice(
                    "tar: d/x.tar: archive cannot contain itself; not dumped",
                    2,
                ),
            ),
        ),
        # Through a compressor the archive is a pipe to tar, which stores
        # the file as it stands.
        (True, ["d/", "d/f", "d/x.tar"], ()),
    ],
    ids=["plain", "compressed"],
)
async def test_create_leaves_the_archive_out_of_itself_unless_compressed(
    compressed: bool, names: list[str], notices: tuple[Notice, ...]
):
    tree = _Tree({"/d/f": b"a", "/d/x.tar": b""}, dirs=("/d",))
    plan = await _plan(
        tree, [_raw("/d", "d")], archive="/d/x.tar", compressed=compressed
    )
    assert _names(plan) == names
    assert plan.notices == notices


@pytest.mark.asyncio
async def test_create_opens_the_archive_before_the_walk_and_not_on_a_refusal():
    tree = _Tree({"/d/f": b"a"}, dirs=("/d",))
    seen: list[str] = []

    async def make() -> None:
        tree.files["/d/x.tar"] = b""
        seen.append("made")

    refused = await _plan(tree, [], archive="/d/x.tar", make_archive=make)
    assert not refused.write and seen == []
    plan = await _plan(
        tree, [_raw("/d", "d")], archive="/d/x.tar", make_archive=make
    )
    assert seen == ["made"]
    assert [n.line for n in plan.notices] == [
        "tar: d/x.tar: archive cannot contain itself; not dumped"
    ]
