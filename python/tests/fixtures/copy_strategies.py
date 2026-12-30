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

import json
from collections.abc import AsyncIterator
from pathlib import Path

from mirage.commands.builtin.generic.cp.cp import cp_generic
from mirage.commands.builtin.generic.cp.types import CpFlags
from mirage.io.types import ByteSource, materialize
from mirage.types import (
    ContentType,
    FileStat,
    FileType,
    NativeCopy,
    PathSpec,
    PrimitiveCopy,
)
from mirage.workspace import Workspace


def spec(path: str) -> PathSpec:
    return PathSpec(virtual=path, directory=path, vfs_path=path.strip("/"))


def key(p) -> str:
    return (p.virtual if isinstance(p, PathSpec) else p).rstrip("/")


def make_backend(
    files: dict[str, bytes],
    dirs: set[str],
    mtimes: dict[str, str] | None = None,
):
    stamps = mtimes or {}

    async def stat(p) -> FileStat:
        k = key(p)
        if k in dirs:
            return FileStat(name=k.rsplit("/", 1)[-1], type=FileType.DIRECTORY)
        if k in files:
            return FileStat(
                name=k.rsplit("/", 1)[-1],
                type=FileType.FILE,
                content=ContentType.TEXT,
                modified=stamps.get(k),
            )
        raise FileNotFoundError(k)

    async def copy(src, dst) -> None:
        files[key(dst)] = files[key(src)]

    async def find(p, type=None, unreadable=None) -> list[str]:
        base = key(p) + "/"
        return sorted(k for k in files if k.startswith(base))

    return stat, copy, find


async def run(files, dirs, paths, *, mtimes=None, readdir=None, **kw):
    stat, copy, find = make_backend(files, dirs, mtimes)
    flags = kw.pop("flags", None) or CpFlags(
        recursive=kw.get("recursive", False),
        no_clobber=kw.get("no_clobber", False),
        verbose=kw.get("verbose", False),
    )
    return await cp_generic(
        [spec(p) for p in paths],
        strategy=NativeCopy(copy=copy, find=find),
        stat=stat,
        flags=flags,
        readdir=readdir,
    )


def make_primitive(
    files: dict[str, bytes],
    dirs: set[str],
    *,
    read_fails: dict | None = None,
    write_fails: dict | None = None,
    readdir_fails: dict | None = None,
    stat_fails: dict | None = None,
):
    backend_stat, _, _ = make_backend(files, dirs)
    stat_err = stat_fails or {}

    async def stat(p) -> FileStat:
        if key(p) in stat_err:
            raise stat_err[key(p)]
        return await backend_stat(p)

    read_err = read_fails or {}
    write_err = write_fails or {}
    readdir_err = readdir_fails or {}

    async def read(p) -> AsyncIterator[bytes]:
        if key(p) in read_err:
            raise read_err[key(p)]
        yield files[key(p)]

    async def write(p, data: ByteSource) -> None:
        if key(p) in write_err:
            raise write_err[key(p)]
        files[key(p)] = await materialize(data)

    async def mkdir(p) -> None:
        dirs.add(key(p))

    async def readdir(p) -> list[str]:
        if key(p) in readdir_err:
            raise readdir_err[key(p)]
        base = key(p) + "/"
        children = {
            base + k[len(base) :].split("/", 1)[0]
            for k in set(files) | dirs
            if k.startswith(base)
        }
        return sorted(children)

    strategy = PrimitiveCopy(
        read=read, write=write, mkdir=mkdir, readdir=readdir
    )
    return stat, strategy


async def run_primitive(
    files, dirs, paths, *, recursive=False, flags=None, **fail_kw
):
    stat, strategy = make_primitive(files, dirs, **fail_kw)
    return await cp_generic(
        [spec(p) for p in paths],
        strategy=strategy,
        stat=stat,
        flags=flags or CpFlags(recursive=recursive),
    )


COPY_CASES = json.loads(
    (
        Path(__file__).resolve().parents[3] / "integ/fixtures/commands/cp.json"
    ).read_text()
)


async def check_copy_case(
    ws: Workspace, line: str, stdout: str, stderr: str, status: int
) -> None:
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
