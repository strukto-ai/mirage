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
import os
import selectors
import subprocess
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from pathlib import Path

from mirageworld.constants import (
    ANNOUNCE_RE,
    HOME_ENV,
    START_SECONDS,
    STOP_SECONDS,
)


def home() -> Path:
    """The folder of the TypeScript package that holds the fakes.

    ``MIRAGEWORLD_HOME`` names it, from the caller's working directory
    when relative. Without one it is the folder beside this package in a
    Mirage checkout, ``world/typescript``. It needs ``pnpm install`` and
    ``pnpm run prisma:clients`` run in it once.
    """
    named = os.environ.get(HOME_ENV)
    if named:
        return Path(os.path.abspath(named))
    return Path(__file__).resolve().parents[2] / "typescript"


def command(
    service: str,
    fixture_root: str | Path | None = None,
    port: int = 0,
    fixture: str | None = None,
    flags: Sequence[str] = (),
) -> list[str]:
    """The command line that serves one fake.

    Args:
        service (str): the service, as ``mirageworld list`` names it.
        fixture_root (str | Path | None): the folder the fake reads its
            fixtures from, ``<root>/<service>/<name>/``; if None it
            starts on an empty world. A relative one is the caller's, so
            it is resolved before the fake's folder becomes the working
            directory.
        port (int): the port it listens on; 0 picks a free one.
        fixture (str | None): the fixture it starts with; ``v1`` if None.
        flags (Sequence[str]): the service's own flags and their values,
            such as ``("--mcp-port", "0")``.
    """
    root = home()
    argv = [
        str(root / "node_modules" / ".bin" / "tsx"),
        str(root / "src" / "cli.ts"),
        "serve",
        service,
        "--port",
        str(port),
    ]
    if fixture_root is not None:
        argv += ["--fixture-root", os.path.abspath(fixture_root)]
    if fixture is not None:
        argv += ["--fixture", fixture]
    return [*argv, *flags]


def origin_of(line: str) -> str | None:
    """The origin an announce line names, None for any other line.

    Args:
        line (str): one line a fake printed.
    """
    match = ANNOUNCE_RE.match(line.strip())
    return match.group(2).rstrip("/") if match else None


@contextmanager
def serve(
    service: str,
    fixture_root: str | Path | None = None,
    port: int = 0,
    fixture: str | None = None,
    env: Mapping[str, str] | None = None,
    flags: Sequence[str] = (),
) -> Iterator[str]:
    """Run one fake while the context lasts and yield its origin.

    A fake that exits before it announces fails at once, with its status;
    one still starting after ``START_SECONDS`` fails as slow, not as
    missing.
    The wait is a selector, not ``select()``: a caller may hold
    thousands of descriptors, and ``select()`` refuses one numbered 1024
    or more.

    Args:
        service (str): the service, as ``mirageworld list`` names it.
        fixture_root (str | Path | None): the folder the fake reads its
            fixtures from; if None it starts on an empty world.
        port (int): the port it listens on; 0 picks a free one.
        fixture (str | None): the fixture it starts with; ``v1`` if None.
        env (Mapping[str, str] | None): variables added to this
            process's own for the fake.
        flags (Sequence[str]): the service's own flags and their values.
    """
    process = subprocess.Popen(
        command(service, fixture_root, port, fixture, flags),
        cwd=home(),
        stdout=subprocess.PIPE,
        text=True,
        env={**os.environ, **(env or {})},
    )
    assert process.stdout is not None
    try:
        with selectors.DefaultSelector() as waiting:
            waiting.register(process.stdout, selectors.EVENT_READ)
            ready = waiting.select(START_SECONDS)
        if not ready:
            raise RuntimeError(
                f"{service} fake did not announce its origin within "
                f"{START_SECONDS} s"
            )
        line = process.stdout.readline()
        if not line:
            raise RuntimeError(
                f"{service} fake exited (status "
                f"{process.wait(STOP_SECONDS)}) before it announced its "
                f"origin; run pnpm install and pnpm run prisma:clients in "
                f"{home()}"
            )
        origin = origin_of(line)
        if origin is None:
            raise RuntimeError(
                f"{service} fake said {line.strip()!r} before its origin"
            )
        yield origin
    finally:
        process.terminate()
        try:
            process.wait(STOP_SECONDS)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        process.stdout.close()


async def start(
    service: str,
    fixture_root: str | Path | None = None,
    port: int = 0,
    fixture: str | None = None,
    env: Mapping[str, str] | None = None,
    flags: Sequence[str] = (),
) -> tuple[str, asyncio.subprocess.Process]:
    """Start one fake on the running loop and answer its origin and its
    process; :func:`stop` ends it.

    Args:
        service (str): the service, as ``mirageworld list`` names it.
        fixture_root (str | Path | None): the folder the fake reads its
            fixtures from; if None it starts on an empty world.
        port (int): the port it listens on; 0 picks a free one.
        fixture (str | None): the fixture it starts with; ``v1`` if None.
        env (Mapping[str, str] | None): variables added to this
            process's own for the fake.
        flags (Sequence[str]): the service's own flags and their values.
    """
    process = await asyncio.create_subprocess_exec(
        *command(service, fixture_root, port, fixture, flags),
        cwd=str(home()),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env={**os.environ, **(env or {})},
    )
    assert process.stdout is not None
    line = (await process.stdout.readline()).decode().strip()
    origin = origin_of(line)
    if origin is None:
        assert process.stderr is not None
        detail = (await process.stderr.read()).decode().strip()
        raise RuntimeError(f"{service} fake failed to start: {line}{detail}")
    return origin, process


async def stop(process: asyncio.subprocess.Process) -> None:
    """End a fake :func:`start` started.

    Args:
        process (asyncio.subprocess.Process): the running fake.
    """
    if process.returncode is None:
        process.terminate()
        await process.wait()
