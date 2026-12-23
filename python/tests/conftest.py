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
import gc
import importlib
import json
import logging
import math
import os
import re
import resource
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
from statistics import median
from threading import Event
from typing import Any
from unittest.mock import AsyncMock
from weakref import WeakSet

import aiohttp
import pytest
from sse_starlette.sse import AppStatus

from mirage.concurrency.worker import Worker
from mirage.core.api.client import SessionPool
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.simworld_server import (
    SimworldBroker,
    launch_origins,
    read_origins,
)

_soft, _hard = resource.getrlimit(resource.RLIMIT_NOFILE)
if _soft < 8192:
    resource.setrlimit(resource.RLIMIT_NOFILE, (min(8192, _hard), _hard))

_TEST_DEF = re.compile(rb"^[ \t]*(?:async[ \t]+)?def test_", re.MULTILINE)
_TEST_ROOT = Path(__file__).parent
_SHARD_OF_EACH_FILE = pytest.StashKey[dict[Path, int]]()
logger = logging.getLogger(__name__)


def pytest_configure(config: pytest.Config) -> None:
    """Configure git and register the timing recorder in the controller.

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
    output = config.getoption("--write-shard-durations")
    if output is not None and not hasattr(config, "workerinput"):
        config.pluginmanager.register(_FileDurations(config.rootpath, output))


def pytest_addoption(parser: pytest.Parser) -> None:
    """Add options for splitting the suite across runners.

    Args:
        parser (pytest.Parser): the run's option parser.
    """
    parser.addoption(
        "--shard",
        default=None,
        help="run the Kth of N shares of the test files (K/N)",
    )
    parser.addoption(
        "--shard-durations",
        type=Path,
        help="read per-file timings from this JSON file when assigning shards",
    )
    parser.addoption(
        "--write-shard-durations",
        type=Path,
        help="write measured per-file timings to this JSON file on success",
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


def _read_file_durations(path: Path | None) -> dict[str, float]:
    if path is None:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"), parse_int=float)
    except (OSError, ValueError, RecursionError):
        logger.debug(
            "Could not read pytest shard durations from %s",
            path,
            exc_info=True,
        )
        return {}
    if not isinstance(data, dict):
        return {}
    return {
        file: seconds
        for file, seconds in data.items()
        if isinstance(seconds, float)
        and math.isfinite(seconds)
        and seconds > 0
    }


def _shard_of_each_file(
    root: Path, count: int, durations: dict[str, float]
) -> dict[Path, int]:
    """Deal the test files under ``root`` out to ``count`` shards.

    Place the heaviest files first when measured timings are available. Estimate
    new files from their test function counts and the median measured seconds
    per source test function. With no measurements, balance test function counts
    in path order. Every worker reads the same files and history.

    Args:
        root (Path): the directory the test files live under.
        count (int): how many shards there are.
        durations (dict[str, float]): measured seconds by path relative to root.

    Returns:
        dict[Path, int]: each test file's zero-based shard.
    """
    test_counts = {
        path: len(_TEST_DEF.findall(path.read_bytes()))
        for path in sorted(root.rglob("*.py"))
        if path.name.startswith("test_") or path.name.endswith("_test.py")
    }
    measured = {
        path: durations[key]
        for path in test_counts
        if (key := path.relative_to(root).as_posix()) in durations
    }
    weights: Mapping[Path, float] = test_counts
    order = list(test_counts)
    if measured:
        seconds_per_test = median(
            seconds / max(test_counts[path], 1)
            for path, seconds in measured.items()
        )
        weights = {
            path: measured.get(path, max(tests, 1) * seconds_per_test)
            for path, tests in test_counts.items()
        }
        order.sort(key=weights.__getitem__, reverse=True)

    held = [0.0] * count
    shard_of: dict[Path, int] = {}
    for path in order:
        shard = held.index(min(held))
        shard_of[path] = shard
        held[shard] += weights[path]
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
        durations = _read_file_durations(config.getoption("--shard-durations"))
        shard_of = _shard_of_each_file(_TEST_ROOT, count, durations)
        config.stash[_SHARD_OF_EACH_FILE] = shard_of
    return True if shard_of.get(collection_path, index) != index else None


class _FileDurations:
    def __init__(self, root: Path, output: Path) -> None:
        relative_root = Path(os.path.relpath(_TEST_ROOT, root))
        self.prefix = (
            f"{relative_root.as_posix()}/" if relative_root.parts else ""
        )
        self.output = output
        self.seconds: dict[str, float] = {}

    def pytest_collectreport(self, report: pytest.CollectReport) -> None:
        # Modules skipped at import (isolated SDKs) have no runtest reports.
        # Count their assignment without using a zero as a timing estimate.
        if report.skipped and report.nodeid.startswith(self.prefix):
            self.seconds.setdefault(
                report.nodeid.removeprefix(self.prefix), 0.0
            )

    def pytest_runtest_logreport(self, report: pytest.TestReport) -> None:
        # xdist forwards each worker's setup, call and teardown reports here.
        path = report.nodeid.partition("::")[0]
        if path.startswith(self.prefix):
            file = path.removeprefix(self.prefix)
            self.seconds[file] = self.seconds.get(file, 0.0) + report.duration

    def pytest_sessionfinish(self, exitstatus: pytest.ExitCode) -> None:
        if exitstatus == pytest.ExitCode.OK and self.seconds:
            self.output.parent.mkdir(parents=True, exist_ok=True)
            self.output.write_text(
                json.dumps(self.seconds, sort_keys=True) + "\n",
                encoding="utf-8",
            )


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


@pytest.fixture(autouse=True)
def _collect_open_workers(monkeypatch):
    """Collect the ``diff`` processes a test left running, before the next.

    A test that leaves its workspace open leaves its worker's transport to
    the garbage collector, whose finalizer raises, as the test's loop is
    closed by then. pytest reads source files to report that. Collected
    inside a later test's ``with Workspace({"/": ...})``, which patches
    ``os.stat``, those reads go to the mount, which refuses them during a
    collection, and that test fails.
    """
    made: WeakSet[Worker] = WeakSet()
    orig = Worker.send

    async def tracked(self: Worker, fn: Callable[..., Any], *args: Any):
        made.add(self)
        await orig(self, fn, *args)

    monkeypatch.setattr(Worker, "send", tracked)
    yield
    if any(worker._process is not None for worker in made):
        gc.collect()


_SIMWORLD_BROKER = pytest.StashKey[SimworldBroker]()


@pytest.hookimpl(optionalhook=True)
def pytest_configure_node(node) -> None:
    """Give xdist workers the controller's Simworld request port."""
    broker = node.config.stash.get(_SIMWORLD_BROKER, None)
    if broker is None:
        broker = SimworldBroker()
        node.config.add_cleanup(broker.close)
        node.config.stash[_SIMWORLD_BROKER] = broker
    node.workerinput["simworld_port"] = broker.server_address[1]


@pytest.fixture(scope="session")
def simworld_origins(pytestconfig: pytest.Config) -> Iterator[dict[str, str]]:
    workerinput = getattr(pytestconfig, "workerinput", {})
    port = workerinput.get("simworld_port")
    if port is not None:
        yield read_origins(port)
    else:
        with launch_origins(Event()) as origins:
            yield origins


@pytest.fixture(scope="session")
def box_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["box"]


@pytest.fixture(scope="session")
def dropbox_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["dropbox"]


@pytest.fixture(scope="session")
def airtable_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["airtable"]


@pytest.fixture(scope="session")
def databricks_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["databricks"]


@pytest.fixture(scope="session")
def graph_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["onedrive"]


@pytest.fixture(scope="session")
def onenote_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["onenote"]


@pytest.fixture(scope="session")
def outlook_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["outlook"]


@pytest.fixture(scope="session")
def hub_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["hf-hub"]


@pytest.fixture(scope="session")
def hf_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["hf"]


@pytest.fixture(scope="session")
def github_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["github"]


@pytest.fixture(scope="session")
def gws_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["gws"]


@pytest.fixture(scope="session")
def discord_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["discord"]


@pytest.fixture(scope="session")
def hubspot_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["hubspot"]


@pytest.fixture(scope="session")
def slack_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["slack"]


@pytest.fixture(scope="session")
def dify_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["dify"]


@pytest.fixture(scope="session")
def trello_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["trello"]


@pytest.fixture(scope="session")
def linear_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["linear"]


@pytest.fixture(scope="session")
def notion_origin(simworld_origins: dict[str, str]) -> str:
    return simworld_origins["notion"]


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
        importlib.import_module("mirage.core.dropbox.fs." + name)
        for name in (
            "copy",
            "mkdir",
            "read",
            "readdir",
            "rename",
            "rm",
            "rmdir",
            "unlink",
            "write",
        )
    ]

    modules.append(importlib.import_module("mirage.core.dropbox.search"))
    monkeypatch.setattr(drive, "check_item", AsyncMock(return_value=None))
    for provider in ("onedrive", "sharepoint"):
        for name in ("mkdir", "unlink", "rm"):
            module = importlib.import_module(
                f"mirage.core.{provider}.fs.{name}"
            )
            monkeypatch.setattr(
                module, "check_item", AsyncMock(return_value=None)
            )
    for module in modules:
        monkeypatch.setattr(module, "check_path", AsyncMock(return_value=None))


@pytest.fixture
def new_york_clock():
    # Force a non-UTC host zone so a translator that reads an
    # offset-less stamp as LOCAL time is off by hours instead of
    # passing by accident on a UTC CI runner.
    if not hasattr(time, "tzset"):
        pytest.skip("tzset unavailable on this platform")
    previous = os.environ.get("TZ")
    os.environ["TZ"] = "America/New_York"
    time.tzset()
    yield
    if previous is None:
        os.environ.pop("TZ", None)
    else:
        os.environ["TZ"] = previous
    time.tzset()
