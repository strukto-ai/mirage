import logging

import pytest

from mirage.commands.builtin.generic.crossmount.sections import (
    lists_apart,
    run_listings,
)
from mirage.commands.spec.flag_view import FlagBag
from mirage.commands.spec.types import FlagValue
from mirage.io import IOResult
from mirage.io.types import materialize
from mirage.types import FileStat, FileType, PathSpec

NESTED = ("/b/.hidden", "/b/.hidden/deep", "/b/skip", "/b/skip/in", "/b/in")
FOLDERS = {"/a", "/b", "/empty", *NESTED}


async def _dispatch(op: str, path: PathSpec, **options: bool):
    assert op == "stat"
    if path.virtual == "/gone":
        raise FileNotFoundError(path.virtual)
    kind = FileType.DIRECTORY if path.virtual in FOLDERS else FileType.FILE
    if path.virtual == "/link":
        nofollow = options.get("nofollow")
        kind = FileType.SYMLINK if nofollow else FileType.DIRECTORY
    return FileStat(name=path.virtual, type=kind), IOResult()


async def _run(name, paths, texts, flags, **options):
    if paths[0].virtual == "/gone":
        return None, IOResult(exit_code=2, stderr=b"ls: gone\n")
    if paths[0].virtual == "/empty":
        return None, IOResult()
    return "".join(
        f"<{path.raw_path}>\n" for path in paths
    ).encode(), IOResult()


def _starts(path: PathSpec) -> list[PathSpec]:
    below = ["/b/in"] if path.virtual == "/b" else []
    return [path, *map(PathSpec.from_str_path, below)]


def _nested(path: PathSpec) -> list[PathSpec]:
    below = (p for p in NESTED if p.startswith(path.virtual + "/"))
    return [path, *map(PathSpec.from_str_path, below)]


def _bag(**flags: FlagValue) -> FlagBag:
    bag = FlagBag(flags)
    bag.occurrences = [(name, True) for name in flags]
    return bag


async def _listed(names: list[str], starts=None, **flags: FlagValue):
    paths = [PathSpec.from_str_path(name) for name in names]
    out, io = await run_listings(
        paths, _bag(**flags), _dispatch, _run, None, {}, starts
    )
    printed = (await materialize(out)).decode()
    return printed, (await materialize(io.stderr)).decode(), io.exit_code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("names", "flags", "printed"),
    [
        (["/b", "/f", "/a"], {}, "</f>\n\n/a:\n</a>\n\n/b:\n</b>\n"),
        (["/b", "/a"], {"reverse": True}, "/b:\n</b>\n\n/a:\n</a>\n"),
        (["/b", "/a"], {"directory": True}, "</a>\n</b>\n"),
        (["/a", "/empty"], {}, "/a:\n</a>\n\n/empty:\n"),
        (["/link", "/f"], {}, "</f>\n\n/link:\n</link>\n"),
        (["/link", "/f"], {"args_l": True}, "</f>\n</link>\n"),
        (["/link", "/a"], {"g": True}, "</link>\n\n/a:\n</a>\n"),
        (["/a", "/empty"], {"quote_name": True}, '"/a":\n</a>\n\n"/empty":\n'),
        (["/a"], {}, "</a>\n"),
        (["/b", "/a"], {"recursive": True}, "</a>\n\n</b>\n"),
    ],
    ids=[
        "names-first",
        "reversed",
        "themselves",
        "empty",
        "a-link-to-a-folder",
        "a-link-itself",
        "a-link-itself-without-its-owner",
        "quoted-headings",
        "one",
        "recursive",
    ],
)
async def test_the_listings_are_joined_as_one_ls_prints_them(
    names, flags, printed
):
    assert await _listed(names, **flags) == (printed, "", 0)


@pytest.mark.asyncio
async def test_a_failed_operand_leaves_the_others_listed(caplog):
    with caplog.at_level(logging.DEBUG):
        found = await _listed(["/gone", "/a"])
    assert found == ("/a:\n</a>\n", "ls: gone\n", 2)
    assert [
        (record.levelno, record.getMessage()) for record in caplog.records
    ] == [
        (
            logging.DEBUG,
            "ls: /gone is listed as a name, not looked into: /gone",
        )
    ]


@pytest.mark.asyncio
async def test_a_recursive_listing_goes_on_into_the_starts_below():
    found = await _listed(["/b", "/a"], _starts, recursive=True)
    assert found == ("</a>\n\n</b>\n\n</b/in>\n", "", 0)
    assert await _listed(["/b"], _starts) == ("</b>\n", "", 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("names", "flags", "expected"),
    [
        (["/b"], {}, ["/b", "/b/skip", "/b/skip/in", "/b/in"]),
        (["/b"], {"all": True}, ["/b", *NESTED]),
        (["/b"], {"hide": ["skip"]}, ["/b", "/b/in"]),
        (
            ["/b"],
            {"almost_all": True, "hide": ["skip"], "ignore": [".hidden"]},
            ["/b", "/b/skip", "/b/skip/in", "/b/in"],
        ),
        (
            ["/b/.hidden", "/b/skip"],
            {"hide": ["skip"]},
            ["/b/.hidden", "/b/.hidden/deep", "/b/skip", "/b/skip/in"],
        ),
    ],
)
async def test_recursive_filters_apply_only_below_operands(
    names, flags, expected
):
    found = await _listed(names, _nested, recursive=True, **flags)
    assert found == ("\n".join(f"<{path}>\n" for path in expected), "", 0)


@pytest.mark.parametrize(
    ("flags", "apart"),
    [({}, True), ({"all": True}, True), ({"t": True}, False)],
)
def test_lists_apart(flags, apart):
    assert lists_apart(_bag(**flags)) is apart
