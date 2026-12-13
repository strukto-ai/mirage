# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import asyncio
import importlib
import os
import re
import resource
import uuid
from collections.abc import Iterator
from pathlib import Path
from unittest.mock import AsyncMock

import aiohttp
import pytest
from sse_starlette.sse import AppStatus

from mirage.core.api.client import SessionPool
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.simworld_server import serve

_soft, _hard = resource.getrlimit(resource.RLIMIT_NOFILE)
if _soft < 8192:
    resource.setrlimit(resource.RLIMIT_NOFILE, (min(8192, _hard), _hard))

_TEST_DEF = re.compile(rb"^[ \t]*(?:async[ \t]+)?def test_", re.MULTILINE)
_SHARD_OF_EACH_FILE = pytest.StashKey[dict[Path, int]]()


def pytest_configure(config: pytest.Config) -> None:
    """Turn off the tidying the real git starts behind a test.

    A commit starts ``git maintenance run --auto``, and on a recent git
    (seen on 2.56) its ``.git/objects/maintenance.lock`` is still there
    when the commit returns and goes a moment later, while the test is
    reading that repository. Set before any test module is imported, since
    several build the environment they give git as they load.

    Args:
        config (pytest.Config): the run's configuration.
    """
    os.environ.update(
        {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "maintenance.auto",
            "GIT_CONFIG_VALUE_0": "false",
        }
    )


def pytest_addoption(parser: pytest.Parser) -> None:
    """Add ``--shard K/N``, with which CI splits the suite across runners.

    Args:
        parser (pytest.Parser): the run's option parser.
    """
    parser.addoption(
        "--shard",
        default=None,
        help="run the Kth of N shares of the test files (K/N)",
    )


def _shard(config: pytest.Config) -> tuple[int, int] | None:
    """Read ``--shard K/N`` as a zero-based shard and the shard count.

    Args:
        config (pytest.Config): the run's configuration.

    Returns:
        tuple[int, int] | None: the shard and the count, or None for a run
            that is not split.
    """
    shard = config.getoption("--shard")
    if shard is None:
        return None
    index, count = (int(part) for part in shard.split("/"))
    if not 1 <= index <= count:
        raise pytest.UsageError(f"--shard {shard}: K must be 1 to N")
    return index - 1, count


def _shard_of_each_file(root: Path, count: int) -> dict[Path, int]:
    """Deal the test files under ``root`` out to ``count`` shards.

    In path order, each file to the shard holding the fewest test functions
    so far, counted from the source, so the shards stay the same size as
    tests come and go and every xdist worker, reading the same tree, deals
    the same hands.

    Args:
        root (Path): the directory the test files live under.
        count (int): how many shards there are.

    Returns:
        dict[Path, int]: each test file's zero-based shard.
    """
    held = [0] * count
    shard_of: dict[Path, int] = {}
    for path in sorted(root.rglob("test_*.py")):
        shard = held.index(min(held))
        shard_of[path] = shard
        held[shard] += len(_TEST_DEF.findall(path.read_bytes()))
    return shard_of


def pytest_ignore_collect(
    collection_path: Path, config: pytest.Config
) -> bool | None:
    """Leave another shard's test files uncollected.

    A shard is a share of the files, not of the tests: collecting is
    importing, a quarter of a shard's time under coverage when each one
    imported every file to keep every other test. A file the deal did not
    see is collected by every shard, so no test can fall between them.

    Args:
        collection_path (Path): the file or directory pytest is about to
            collect.
        config (pytest.Config): the run's configuration.

    Returns:
        bool | None: True for a file another shard runs, else None.
    """
    shard = _shard(config)
    if shard is None:
        return None
    index, count = shard
    shard_of = config.stash.get(_SHARD_OF_EACH_FILE, None)
    if shard_of is None:
        shard_of = _shard_of_each_file(Path(__file__).parent, count)
        config.stash[_SHARD_OF_EACH_FILE] = shard_of
    return True if shard_of.get(collection_path, index) != index else None


@pytest.fixture(autouse=True)
def _fresh_sse_exit_flag() -> None:
    """Clear sse_starlette's process-wide "server is exiting" flag.

    Its watcher polls, every half second, the uvicorn server that was
    running when the first SSE answer began, and once that server's
    ``should_exit`` is set it sets this class-wide flag for good. A test
    that stops an in-process server (the MCP fixture, the server's own
    tests) trips it whenever the shutdown outlasts one poll, as it does
    on a busy runner under coverage, and from then on every later SSE
    answer in the process is cancelled right after its headers, which
    the client reads as "SSE stream ended without a response".
    """
    AppStatus.should_exit = False


async def _close_pools(pools: list[SessionPool]) -> None:
    for pool in pools:
        await pool.close()


@pytest.fixture(autouse=True)
def _drain_session_pools(monkeypatch):
    """Close every SessionPool a test materialized.

    A pooled session lives until its owner's ``close``, which unit tests
    rarely call, so an undrained pool would surface as an aiohttp
    "Unclosed client session" warning at GC. Draining here hides no bug:
    the owner close chains have their own dedicated tests. The teardown
    runs after pytest-asyncio has torn the test's loop down, so
    ``asyncio.run`` opens a fresh one; that is safe because fixture
    teardown never executes under a running loop, and a transport-mocked
    session holds no live connections bound to the old loop.
    """
    made: list[SessionPool] = []
    orig = SessionPool.get

    def tracked(self: SessionPool) -> aiohttp.ClientSession:
        if self not in made:
            made.append(self)
        return orig(self)

    monkeypatch.setattr(SessionPool, "get", tracked)
    yield
    if made:
        asyncio.run(_close_pools(made))


@pytest.fixture(scope="session")
def box_origin() -> Iterator[str]:
    """The integ Box fake's origin, one fake for every test that asks."""
    with serve("box") as origin:
        yield origin


@pytest.fixture(scope="session")
def dropbox_origin() -> Iterator[str]:
    """The integ Dropbox fake's origin, one fake for every test that asks."""
    with serve("dropbox") as origin:
        yield origin


@pytest.fixture(scope="session")
def airtable_origin() -> Iterator[str]:
    """The integ Airtable fake's origin, one fake for every test that
    asks."""
    with serve("airtable") as origin:
        yield origin


@pytest.fixture(scope="session")
def databricks_origin() -> Iterator[str]:
    """The integ Databricks fake's origin, one fake for every test that
    asks."""
    with serve("databricks") as origin:
        yield origin


@pytest.fixture(scope="session")
def graph_origin() -> Iterator[str]:
    """The integ Microsoft Graph (OneDrive) fake's origin, one fake for
    every test that asks."""
    with serve("onedrive") as origin:
        yield origin


@pytest.fixture(scope="session")
def onenote_origin() -> Iterator[str]:
    """The integ Microsoft Graph OneNote fake's origin, one fake for every
    test that asks."""
    with serve("onenote") as origin:
        yield origin


@pytest.fixture(scope="session")
def outlook_origin() -> Iterator[str]:
    """The integ Microsoft Graph mail (Outlook) fake's origin, one fake for
    every test that asks."""
    with serve("outlook") as origin:
        yield origin


@pytest.fixture(scope="session")
def hub_origin() -> Iterator[str]:
    """The integ Hugging Face Hub (model, dataset and space repos) fake's
    origin, one fake for every test that asks."""
    with serve("hf-hub") as origin:
        yield origin


@pytest.fixture(scope="session")
def hf_origin() -> Iterator[str]:
    """The integ Hugging Face buckets fake's origin, one fake for every test
    that asks."""
    with serve("hf") as origin:
        yield origin


@pytest.fixture(scope="session")
def github_origin() -> Iterator[str]:
    """The integ GitHub fake's origin, one fake for every test that asks."""
    with serve("github") as origin:
        yield origin


@pytest.fixture(scope="session")
def gws_origin() -> Iterator[str]:
    """The integ Google Workspace fake's origin, one fake for every test
    that asks."""
    with serve("gws") as origin:
        yield origin


@pytest.fixture(scope="session")
def discord_origin() -> Iterator[str]:
    """The integ Discord fake's origin, one fake for every test that asks."""
    with serve("discord") as origin:
        yield origin


@pytest.fixture(scope="session")
def hubspot_origin() -> Iterator[str]:
    """The integ HubSpot fake's origin, one fake for every test that asks."""
    with serve("hubspot") as origin:
        yield origin


@pytest.fixture(scope="session")
def slack_origin() -> Iterator[str]:
    """The integ Slack fake's origin, one fake for every test that asks."""
    with serve("slack") as origin:
        yield origin


@pytest.fixture(scope="session")
def dify_origin() -> Iterator[str]:
    """The integ Dify fake's origin, one fake for every test that asks."""
    with serve("dify") as origin:
        yield origin


@pytest.fixture(scope="session")
def trello_origin() -> Iterator[str]:
    """The integ Trello fake's origin, one fake for every test that asks."""
    with serve("trello") as origin:
        yield origin


@pytest.fixture(scope="session")
def linear_origin() -> Iterator[str]:
    """The integ Linear fake's origin, one fake for every test that asks."""
    with serve("linear") as origin:
        yield origin


@pytest.fixture(scope="session")
def notion_origin() -> Iterator[str]:
    """The integ Notion fake's origin, one fake for every test that asks."""
    with serve("notion") as origin:
        yield origin


@pytest.fixture
def redis_prefix() -> str:
    """A Redis key prefix that belongs to this one test.

    Every Redis-backed test talks to one server, and pytest-xdist's
    worksteal hands out single tests, so tests of one module run at once
    on different workers. A prefix shared by two modules, or by the tests
    of one, lets one test's ``clear()`` wipe what another just wrote,
    which then reads as a partial listing. A fresh uuid per test rules
    that out whichever module, worker or run the other test is in; a test
    that needs several stores hangs suffixes off it.
    """
    return f"test:{uuid.uuid4().hex}:"


@pytest.fixture
def memory_backend():
    return RAMVFS()


@pytest.fixture
def write_ws():
    ws = Workspace(
        {"/tmp/": RAMVFS()},
        mode=MountMode.WRITE,
    )
    ws.get_session(ws.default_session_id).cwd = "/"
    return ws


@pytest.fixture
def exact_cloud_paths(monkeypatch):
    """Isolate protocol unit tests from the separately tested spelling resolver."""
    drive = importlib.import_module("mirage.core.msgraph.drive")
    modules = [
        importlib.import_module("mirage.core.dropbox." + name)
        for name in (
            "copy",
            "mkdir",
            "read",
            "readdir",
            "rename",
            "rm",
            "rmdir",
            "search",
            "unlink",
            "write",
        )
    ]

    monkeypatch.setattr(drive, "check_item", AsyncMock(return_value=None))
    for provider in ("onedrive", "sharepoint"):
        for name in ("mkdir", "unlink", "rm"):
            module = importlib.import_module(
                "mirage.core." + provider + "." + name
            )
            monkeypatch.setattr(
                module, "check_item", AsyncMock(return_value=None)
            )
    for module in modules:
        monkeypatch.setattr(module, "check_path", AsyncMock(return_value=None))
