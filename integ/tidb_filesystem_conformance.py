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
import errno
import os
from collections.abc import Iterator
from contextlib import AsyncExitStack, contextmanager
from pathlib import Path
from uuid import uuid4

import simworld
from pydantic import SecretStr

from mirage.io.stream import ensure_stream
from mirage.types import FileStat, FileType, PathSpec
from mirage.vfs.tidb_filesystem.config import TiDBFilesystemConfig
from mirage.vfs.tidb_filesystem.tidb_filesystem import TiDBFilesystemVFS

INLINE = b"abcdef"
LARGE = b"0123456789" * 6000
SIM_TOKEN = "drive9-integ-token"


@contextmanager
def expect_errno(code: int) -> Iterator[None]:
    try:
        yield
    except OSError as error:
        if error.errno != code:
            raise AssertionError(
                f"expected {errno.errorcode[code]}"
            ) from error
    else:
        raise AssertionError(f"expected {errno.errorcode[code]}")


def stat_fields(entry: FileStat) -> tuple[str, int | None, FileType]:
    return entry.name, entry.size, entry.type


async def read(
    vfs: TiDBFilesystemVFS,
    path: PathSpec,
    offset: int = 0,
    size: int | None = None,
) -> bytes:
    source = await vfs.read(path, offset=offset, size=size)
    return b"".join([chunk async for chunk in ensure_stream(source)])


async def exercise_file(
    vfs: TiDBFilesystemVFS, file: PathSpec, content: bytes
) -> None:
    assert await vfs.exists(file), file.virtual
    assert (await vfs.stat(file)).size == len(content), file.virtual
    assert await read(vfs, file) == content, file.virtual
    assert await read(vfs, file, 1, 3) == content[1:4], file.virtual
    assert await read(vfs, file, 2) == content[2:], file.virtual

    await vfs.append(file, b"++")
    assert (
        await read(vfs, file, len(content) - 2, 4) == content[-2:] + b"++"
    ), file.virtual
    await vfs.truncate(file, len(content) - 2)
    assert await read(vfs, file) == content[:-2], file.virtual
    await vfs.truncate(file, len(content))
    assert await read(vfs, file) == content[:-2] + b"\0\0", file.virtual


async def exercise_vfs(vfs: TiDBFilesystemVFS, root: str) -> None:
    def path(local: str) -> PathSpec:
        return PathSpec.from_str_path(root + local)

    folder = path("/dossier-é/sub")
    inline = path("/dossier-é/sub/éK")
    canonical = path("/dossier-é/sub/éK")
    large = path("/dossier-é/sub/object")
    await vfs.mkdir(folder, parents=True)
    assert stat_fields(await vfs.stat(folder)) == (
        "sub",
        None,
        FileType.DIRECTORY,
    )
    with expect_errno(errno.EEXIST):
        await vfs.mkdir(folder)
    with expect_errno(errno.ENOENT):
        await vfs.write(path("/missing/child"), INLINE)
    await vfs.create(inline)
    await vfs.write(path("/dossier-é/sub/e\u0301K"), INLINE)
    await vfs.write(large, LARGE)
    assert [stat_fields(row) for row in await vfs.readdir(folder)] == [
        ("object", len(LARGE), FileType.FILE),
        ("éK", len(INLINE), FileType.FILE),
    ]
    assert stat_fields(await vfs.stat(canonical)) == (
        "éK",
        len(INLINE),
        FileType.FILE,
    )
    assert await read(vfs, inline) == INLINE
    assert await read(vfs, path("/dossier-é/sub/e\u0301K")) == INLINE
    await exercise_file(vfs, canonical, INLINE)
    await exercise_file(vfs, large, LARGE)

    renamed = path("/dossier-é/sub/résultat")
    await vfs.rename(canonical, renamed)
    assert not await vfs.exists(canonical)
    assert await read(vfs, renamed) == INLINE[:-2] + b"\0\0"
    await vfs.rename(path("/dossier-é"), path("/arbre-新"))
    with expect_errno(errno.ENOENT):
        await vfs.stat(path("/dossier-é"))
    tree = path("/arbre-新")
    renamed = path("/arbre-新/sub/résultat")
    assert await read(vfs, renamed) == INLINE[:-2] + b"\0\0"
    assert (
        await read(vfs, path("/arbre-新/sub/object")) == LARGE[:-2] + b"\0\0"
    )
    with expect_errno(errno.ENOTEMPTY):
        await vfs.rmdir(path("/arbre-新/sub"))
    await vfs.unlink(renamed)
    with expect_errno(errno.ENOENT):
        await vfs.stat(renamed)
    empty = path("/arbre-新/empty")
    await vfs.mkdir(empty)
    await vfs.rmdir(empty)
    assert not await vfs.exists(empty)
    await vfs.rm_r(tree)
    with expect_errno(errno.ENOENT):
        await vfs.stat(tree)
    with expect_errno(errno.ENOENT):
        await vfs.stat(path("/arbre-新/sub/object"))


async def run_suite(label: str, host: str, token: str) -> None:
    vfs = TiDBFilesystemVFS(
        TiDBFilesystemConfig(host=host, token=SecretStr(token))
    )
    root = f"/conformance-py-{uuid4()}"
    root_path = PathSpec.from_str_path(root)
    try:
        async with AsyncExitStack() as stack:
            stack.push_async_callback(vfs.close)
            await vfs.mkdir(root_path)
            stack.push_async_callback(vfs.rm_r, root_path)
            await exercise_vfs(vfs, root)
    except Exception as error:
        error.add_note(f"{label} VFS conformance under {root}")
        raise
    print(f"{label} passed Python VFS conformance")


def required_env(name: str) -> str:
    if not (value := os.environ.get(name)):
        raise ValueError(f"{name} is required")
    return value


async def main() -> None:
    real_host = required_env("TIDB_FILESYSTEM_HOST")
    real_token = required_env("TIDB_FILESYSTEM_TOKEN")
    sim_host = os.environ.get("SIMWORLD_DRIVE9_HOST")
    sim_token = os.environ.get("SIMWORLD_DRIVE9_TOKEN", SIM_TOKEN)
    async with AsyncExitStack() as stack:
        if not sim_host:
            fixtures = Path(__file__).resolve().parent / "fixtures"
            sim = await simworld.start(
                "drive9", flags=("--fixture-root", str(fixtures))
            )
            stack.push_async_callback(sim.stop)
            sim_host = sim.url
            sim_token = SIM_TOKEN
        results = await asyncio.gather(
            run_suite("Drive9", real_host, real_token),
            run_suite("Simulator", sim_host, sim_token),
            return_exceptions=True,
        )
        failures = [
            result for result in results if isinstance(result, BaseException)
        ]
        if failures:
            raise BaseExceptionGroup(
                "Python Drive9 conformance failed", failures
            )


if __name__ == "__main__":
    asyncio.run(main())
