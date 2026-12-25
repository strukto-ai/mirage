from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from mirage.commands.cli.builtin.search import SEARCH, search
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.parser import parse_command
from mirage.errors.fs import enoent
from mirage.types import MountMode, PathSpec, SearchQuery
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.registry import build_vfs
from mirage.workspace import Workspace
from mirage.workspace.mount import Mount

PATH = PathSpec(virtual="/data", directory="/", vfs_path="")


def test_the_spec_parses_query_paths_and_options():
    parsed = parse_command(
        SEARCH.spec,
        [
            "--method",
            "hybrid",
            "--top-k",
            "5",
            "--threshold",
            "0.4",
            "login docs",
            "guides/*.md",
        ],
        cwd="/knowledge",
    )

    assert parsed.flags["--method"] == "hybrid"
    assert parsed.flags["--top-k"] == "5"
    assert parsed.flags["--threshold"] == "0.4"
    assert parsed.args == [
        ("login docs", "str"),
        ("/knowledge/guides/*.md", "path"),
    ]


def _ctx(dispatch: AsyncMock, flags: dict | None = None) -> Context:
    return Context(
        flags=flags or {},
        spec=SEARCH.spec,
        vfs=SimpleNamespace(dispatch=dispatch),
    )


# The mount answers an option the line leaves out with its own default,
# so only the options the line names reach it.
@pytest.mark.asyncio
async def test_a_query_is_one_search_over_every_scope():
    dispatch = AsyncMock(
        return_value=([("/data/a", "highest"), ("/data/b", "second")], None)
    )
    out, _ = await search(
        None, [PATH, PATH], ["question"], _ctx(dispatch, {"top_k": "2"})
    )
    assert out == b"highest\nsecond\n"
    dispatch.assert_awaited_once_with(
        "search",
        PATH,
        query=SearchQuery("question", options={"top_k": 2}),
        scopes=[PATH],
    )


@pytest.mark.asyncio
async def test_a_query_and_a_workspace_are_required():
    with pytest.raises(UsageError, match="^search: query is required$"):
        await search(None, [PATH], [""], Context())
    with pytest.raises(RuntimeError, match="^no workspace files$"):
        await search(None, [PATH], ["query"], Context())


@pytest.mark.asyncio
async def test_a_declined_search_does_not_become_no_matches():
    dispatch = AsyncMock(return_value=(None, None))
    with pytest.raises(NotImplementedError, match="declined"):
        await search(None, [PATH], ["query"], _ctx(dispatch))


@pytest.mark.asyncio
async def test_mounting_a_store_does_not_register_search():
    vfs = build_vfs("qdrant", {"collection": "docs"})
    ws = Workspace({"/knowledge": Mount(vfs=vfs, mode=MountMode.READ)})
    try:
        result = await ws.shell("search refunds /knowledge")
        assert result.exit_code == 127
    finally:
        await ws.close()


def _workspace(vfs: BaseVFS, name: str = "search") -> Workspace:
    ws = Workspace({"/knowledge": Mount(vfs=vfs, mode=MountMode.READ)})
    ws.register_cli(name, SEARCH)
    return ws


# The line's own grammar is a usage error, exit 2; a value the mount
# cannot take fails like the mount, exit 1, ahead of a scope it would
# have to look up. Either way Qdrant is not asked.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cmd,exit_code,stderr",
    [
        (
            "search --top-k many refunds /knowledge",
            2,
            "search: invalid int value: 'many' for '--top-k'\n"
            "Try 'search --help' for more information.\n",
        ),
        (
            "search --bogus refunds /knowledge",
            2,
            "search: unrecognized option '--bogus'\n"
            "Try 'search --help' for more information.\n",
        ),
        (
            "search --top-k 0 refunds /knowledge",
            2,
            "search: top-k must be positive\n",
        ),
        ("search '' /knowledge", 2, "search: query is required\n"),
        (
            "search --method keyword refunds /knowledge",
            1,
            "search: only the 'semantic' method is supported\n",
        ),
        (
            "search --method keyword refunds /knowledge/nope",
            1,
            "search: only the 'semantic' method is supported\n",
        ),
        (
            "search --threshold high refunds /knowledge",
            2,
            "search: invalid float value: 'high' for '--threshold'\n"
            "Try 'search --help' for more information.\n",
        ),
    ],
)
async def test_a_refused_option_never_asks_the_store(cmd, exit_code, stderr):
    vfs = build_vfs("qdrant", {"cloud_inference": True})
    vfs.accessor.client = AsyncMock()
    ws = _workspace(vfs)
    try:
        result = await ws.shell(cmd)
        assert result.exit_code == exit_code
        assert await result.stderr_str() == stderr
        vfs.accessor.client.assert_not_awaited()
    finally:
        await ws.close()


# Installed under another name, search refuses under that name, as the
# parser and the mount do.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cmd,exit_code,stderr",
    [
        ("lookup '' /knowledge", 2, "lookup: query is required\n"),
        (
            "lookup --top-k 0 refunds /knowledge",
            2,
            "lookup: top-k must be positive\n",
        ),
        (
            "lookup --bogus refunds /knowledge",
            2,
            "lookup: unrecognized option '--bogus'\n"
            "Try 'lookup --help' for more information.\n",
        ),
        (
            "lookup --method keyword refunds /knowledge",
            1,
            "lookup: only the 'semantic' method is supported\n",
        ),
    ],
)
async def test_a_renamed_install_refuses_under_its_name(
    cmd, exit_code, stderr
):
    ws = _workspace(build_vfs("qdrant", {"collection": "docs"}), "lookup")
    try:
        result = await ws.shell(cmd)
        assert result.exit_code == exit_code
        assert await result.stderr_str() == stderr
    finally:
        await ws.close()


class _DownVFS(RAMVFS):
    async def search(self, path, query):
        if path.vfs_path:
            raise enoent(path.virtual)
        raise RuntimeError("the store is down")


# A failed search reads like any command's failure: the command's name,
# then the path and its errno text, or the service's message.
@pytest.mark.asyncio
async def test_a_failure_names_search():
    ws = _workspace(_DownVFS())
    try:
        missing = await ws.shell("search refunds /knowledge/nope")
        down = await ws.shell("search refunds /knowledge")
        assert (missing.exit_code, await missing.stderr_str()) == (
            1,
            "search: /knowledge/nope: No such file or directory\n",
        )
        assert (down.exit_code, await down.stderr_str()) == (
            1,
            "search: the store is down\n",
        )
    finally:
        await ws.close()
