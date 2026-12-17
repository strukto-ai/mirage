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
import atexit
import os
import queue
import subprocess
import threading
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from pathlib import Path

from nodejs_wheel.executable import ROOT_DIR

from simworld.constants import (
    ANNOUNCE_RE,
    HOME_ENV,
    NODE_ENV,
    START_SECONDS,
    STOP_SECONDS,
    STOP_WITH_STDIN_ENV,
)
from simworld.run import Run

SERVER = Path(__file__).resolve().parent / "server" / "cli.mjs"
RUNNING: dict[str, list["Sim"]] = {}
RUNNING_LOCK = threading.Lock()
STARTING: dict[str, threading.Lock] = {}


def home() -> Path:
    """The folder of a checkout's TypeScript package, which holds the
    sims as source.

    ``SIMWORLD_HOME`` names it, from the caller's working directory
    when relative. Without one it is the folder beside this package in a
    checkout, ``world/typescript``, which needs ``pnpm install`` run in it
    once. An installed package has no such folder: it runs the server it
    ships.
    """
    named = os.environ.get(HOME_ENV)
    if named:
        return Path(os.path.abspath(named))
    return Path(__file__).resolve().parents[2] / "typescript"


def node() -> str:
    """The Node an installed package runs its server on: the one
    ``SIMWORLD_NODE`` names, else the one this package depends on."""
    named = os.environ.get(NODE_ENV)
    if named:
        return named
    if os.name == "nt":
        return os.path.join(ROOT_DIR, "node.exe")
    return os.path.join(ROOT_DIR, "bin", "node")


def program() -> tuple[list[str], Path | None]:
    """The command that runs the sims' command line, and the folder it
    runs from.

    A checkout runs its source: the folder ``SIMWORLD_HOME`` names, or the
    one this package sits beside. An installed package runs the server it
    ships, from any folder.
    """
    root = home()
    cli = root / "src" / "cli.ts"
    if os.environ.get(HOME_ENV) or cli.is_file():
        return [str(root / "node_modules" / ".bin" / "tsx"), str(cli)], root
    return [node(), str(SERVER)], None


def command(
    service: str,
    fixture_root: str | Path | None = None,
    port: int = 0,
    fixture: str | None = None,
    flags: Sequence[str] = (),
) -> list[str]:
    """The command line that serves one sim.

    Args:
        service (str): the service, as ``simworld list`` names it.
        fixture_root (str | Path | None): the folder the sim reads its
            fixtures from, ``<root>/<service>/<name>/``; if None it
            starts on an empty world. A relative one is the caller's, so
            it is resolved before the sim's folder becomes the working
            directory.
        port (int): the port it listens on; 0 picks a free one.
        fixture (str | None): the fixture it starts with; ``v1`` if None.
        flags (Sequence[str]): the service's own flags and their values,
            such as ``("--mcp-port", "0")``.
    """
    argv = [*program()[0], "serve", service, "--port", str(port)]
    if fixture_root is not None:
        argv += ["--fixture-root", os.path.abspath(fixture_root)]
    if fixture is not None:
        argv += ["--fixture", fixture]
    return [*argv, *flags]


def origin_of(line: str) -> str | None:
    """The origin an announce line names, None for any other line.

    Args:
        line (str): one line a sim printed.
    """
    match = ANNOUNCE_RE.match(line.strip())
    return match.group(2).rstrip("/") if match else None


def end(
    process: subprocess.Popen[str], reader: threading.Thread | None = None
) -> None:
    """End a sim's process: ask it, and kill one still running
    ``STOP_SECONDS`` later.

    Args:
        process (subprocess.Popen[str]): the sim's process.
        reader (threading.Thread | None): the thread reading its first
            line, for a sim that never said one; None once it has.
    """
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(STOP_SECONDS)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    if reader is not None:
        reader.join(STOP_SECONDS)
    if process.stdin is not None:
        process.stdin.close()
    if process.stdout is not None:
        process.stdout.close()


class Sim:
    """A sim this process started. It is one server: it serves its
    service's runs, and knows nothing of worlds.

    Args:
        service (str): the service it stands in for, as ``simworld list``
            names it.
        url (str): the sim's origin, as it announced it.
        process (subprocess.Popen[str]): the running sim.
    """

    def __init__(
        self, service: str, url: str, process: subprocess.Popen[str]
    ) -> None:
        self.service = service
        self.url = url
        self.process = process

    def run(self, headers: dict[str, str], name: str | None = None) -> Run:
        """A run of this sim: a world of its own.

        Args:
            headers (dict[str, str]): what selects the tenant, as the
                client under test sends it.
            name (str | None): the run's name, for a token that must
                carry it (:func:`run_token`); a fresh one if None.
        """
        return Run(self.url, headers, name)

    async def stop(self) -> None:
        """End the sim; one still running ``STOP_SECONDS`` after it is
        asked is killed."""
        forget(self)
        await asyncio.to_thread(end, self.process)


def forget(sim: Sim) -> None:
    """Take ``sim`` out of the sims this process runs.

    Args:
        sim (Sim): the sim, ending or ended.
    """
    with RUNNING_LOCK:
        sims = RUNNING.get(sim.service, [])
        if sim in sims:
            sims.remove(sim)


def running(service: str) -> Sim | None:
    """The sim this process runs for ``service``: the first started of
    those still running; None if there is none.

    Args:
        service (str): the service, as ``simworld list`` names it.
    """
    with RUNNING_LOCK:
        for sim in RUNNING.get(service, []):
            if sim.process.poll() is None:
                return sim
    return None


def sim_for(service: str) -> Sim:
    """The sim a world runs on for ``service``: the one this process runs
    (:func:`running`), else one started now, which ends when this process
    does. Blocks while it starts, so a world calls it on a thread; worlds
    that need the same service at once start one sim.

    Args:
        service (str): the service, as ``simworld list`` names it.
    """
    with RUNNING_LOCK:
        starting = STARTING.setdefault(service, threading.Lock())
    with starting:
        return running(service) or begin(service, 0, None, ())


@atexit.register
def end_all() -> None:
    """End every sim this process still runs, when it exits: ask each,
    then kill one still running ``STOP_SECONDS`` later."""
    with RUNNING_LOCK:
        sims = [sim for each in RUNNING.values() for sim in each]
        RUNNING.clear()
    for sim in sims:
        if sim.process.poll() is None:
            sim.process.terminate()
    for sim in sims:
        end(sim.process)


def begin(
    service: str,
    port: int,
    env: Mapping[str, str] | None,
    flags: Sequence[str],
) -> Sim:
    """Start one sim and wait for the origin it announces. From then on
    it is one of the sims this process runs (:func:`running`) until it
    is stopped.

    A sim that exits before it announces fails at once, with its status;
    one still starting after ``START_SECONDS`` fails as slow, not as
    missing. This process holds the sim's standard input, and the sim
    stops when it closes, which the system does however this process
    ends, a SIGKILL included.
    The wait is a thread that reads the line: Windows has no selector
    that waits on a pipe, and ``select()`` refuses a descriptor numbered
    1024 or more, which a caller holding thousands of them reaches.

    Args:
        service (str): the service, as ``simworld list`` names it.
        port (int): the port it listens on; 0 picks a free one.
        env (Mapping[str, str] | None): variables added to this
            process's own for the sim.
        flags (Sequence[str]): the service's own flags and their values.
    """
    process = subprocess.Popen(
        command(service, None, port, None, flags),
        cwd=program()[1],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        env={**os.environ, **(env or {}), STOP_WITH_STDIN_ENV: "1"},
    )
    assert process.stdout is not None
    out = process.stdout
    said: queue.Queue[str] = queue.Queue()
    reader = threading.Thread(
        target=lambda: said.put(out.readline()), daemon=True
    )
    reader.start()
    try:
        try:
            line = said.get(timeout=START_SECONDS)
        except queue.Empty:
            raise RuntimeError(
                f"{service} sim did not announce its origin within "
                f"{START_SECONDS} s"
            ) from None
        if not line:
            raise RuntimeError(
                f"{service} sim exited (status "
                f"{process.wait(STOP_SECONDS)}) before it announced its "
                f"origin; it was started as {program()[0]}"
            )
        origin = origin_of(line)
        if origin is None:
            raise RuntimeError(
                f"{service} sim said {line.strip()!r} before its origin"
            )
    except BaseException:
        end(process, reader)
        raise
    sim = Sim(service, origin, process)
    with RUNNING_LOCK:
        RUNNING.setdefault(service, []).append(sim)
    return sim


@contextmanager
def serve(
    service: str,
    port: int = 0,
    env: Mapping[str, str] | None = None,
    flags: Sequence[str] = (),
) -> Iterator[Sim]:
    """Run one sim while the context lasts and yield it, for a caller
    with no running loop to await :func:`start` on. It starts and fails
    as :func:`start` does.

    Args:
        service (str): the service, as ``simworld list`` names it.
        port (int): the port it listens on; 0 picks a free one.
        env (Mapping[str, str] | None): variables added to this
            process's own for the sim.
        flags (Sequence[str]): the service's own flags and their values.
    """
    sim = begin(service, port, env, flags)
    try:
        yield sim
    finally:
        forget(sim)
        end(sim.process)


def dropped(beginning: asyncio.Future[Sim]) -> None:
    """End a sim nobody waits for: its start was cancelled while it was
    starting.

    The ending waits on the process, so it runs on a thread of its own
    and the loop this is called on goes on. The loop's executor cannot
    take it: a loop that is closing, which is what cancels a start, has
    shut it.

    Args:
        beginning (asyncio.Future[Sim]): the start, now over.
    """
    if not beginning.cancelled() and beginning.exception() is None:
        sim = beginning.result()
        forget(sim)
        threading.Thread(target=end, args=(sim.process,)).start()


async def start(
    service: str,
    port: int = 0,
    env: Mapping[str, str] | None = None,
    flags: Sequence[str] = (),
) -> Sim:
    """Start one sim, empty, and answer it once it has announced its
    origin; its :meth:`Sim.stop` ends it. A world reaches it with a run's
    reset, or a world's (:meth:`World.start`), which runs on this sim while
    it runs. A world starts the sims it needs on its own, so a caller
    starts one here to choose its port or flags.

    A sim that exits before it announces fails at once, with its status;
    one still starting after ``START_SECONDS`` fails as slow, not as
    missing. A start cancelled meanwhile leaves no sim running.

    Args:
        service (str): the service, as ``simworld list`` names it.
        port (int): the port it listens on; 0 picks a free one.
        env (Mapping[str, str] | None): variables added to this
            process's own for the sim.
        flags (Sequence[str]): the service's own flags and their values.
    """
    beginning = asyncio.get_running_loop().run_in_executor(
        None, begin, service, port, env, flags
    )
    try:
        return await asyncio.shield(beginning)
    except asyncio.CancelledError:
        beginning.add_done_callback(dropped)
        raise
