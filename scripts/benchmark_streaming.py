import argparse
import asyncio
import gc
import hashlib
import json
import platform
import random
import time
import tracemalloc
from collections.abc import AsyncIterator
from typing import Any, NoReturn, NotRequired, TypedDict

from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.index.ram import RAMIndexCacheStore
from mirage.cache.manager import CacheManager
from mirage.commands.builtin.generic.archive.walk import OperandWalk
from mirage.commands.builtin.generic.gzip import GzipFlags, gzip_generic
from mirage.commands.builtin.generic.tar.tar import TarFlags, parse_flags, tar
from mirage.commands.config import Context
from mirage.io.stream import ensure_stream
from mirage.io.types import ByteSource, materialize
from mirage.types import FileStat, FileType, PathSpec
from mirage.workspace.planner.walk import SiblingReads

parser = argparse.ArgumentParser()
parser.add_argument(
    "mode",
    choices=[
        "gzip_file",
        "gzip_stdin",
        "tar_current",
        "cache_default",
        "cache_8mib",
        "cache_0",
    ],
)
parser.add_argument(
    "--whole-read",
    action="store_true",
    help="Use the pre-streaming command reader contract.",
)
parser.add_argument(
    "--known-size",
    action="store_true",
    help="Supply the current tar planner with a known member size.",
)
parser.add_argument("--label", default="working-tree")
parser.add_argument("--mib", type=int, default=128)
args = parser.parse_args()
SIZE = args.mib * 1024 * 1024
CHUNK = 65536
BLOCK = random.Random(17).randbytes(CHUNK)
INPUT = PathSpec.from_str_path("/data/payload.bin")
STDOUT = PathSpec(virtual="-", directory="-", vfs_path="-", raw_path="-")


class Progress(TypedDict):
    input_bytes: int
    output_bytes: int
    first_output_ms: float | None
    first_64k_ms: float | None
    cached_bytes: NotRequired[int]
    drain_budget: NotRequired[int | None]


async def unexpected(*params: Any) -> NoReturn:
    raise AssertionError("unexpected write or unlink")


async def main() -> None:
    state: Progress = {
        "input_bytes": 0,
        "output_bytes": 0,
        "first_output_ms": None,
        "first_64k_ms": None,
    }
    digest = hashlib.sha256()
    stop = False
    gaps = []

    async def heartbeat() -> None:
        previous = time.perf_counter()
        while not stop:
            await asyncio.sleep(0.005)
            now = time.perf_counter()
            gaps.append(max(0, now - previous - 0.005))
            previous = now

    async def source() -> AsyncIterator[bytes]:
        for offset in range(0, SIZE, CHUNK):
            await asyncio.sleep(0)
            chunk = bytes(bytearray(BLOCK[: min(CHUNK, SIZE - offset)]))
            state["input_bytes"] += len(chunk)
            yield chunk

    def read_stream(path: PathSpec) -> AsyncIterator[bytes]:
        return source()

    async def read_bytes(path: PathSpec) -> bytes:
        return await materialize(source())

    async def read_whole(path: PathSpec) -> AsyncIterator[bytes]:
        yield await read_bytes(path)

    async def consume(output: ByteSource | None) -> None:
        if output is None:
            return
        async for chunk in ensure_stream(output):
            if chunk and state["first_output_ms"] is None:
                state["first_output_ms"] = (
                    time.perf_counter() - started
                ) * 1000
            state["output_bytes"] += len(chunk)
            if (
                state["output_bytes"] >= CHUNK
                and state["first_64k_ms"] is None
            ):
                state["first_64k_ms"] = (time.perf_counter() - started) * 1000
            digest.update(chunk)

    async def stat(path: PathSpec) -> FileStat:
        size = SIZE if args.known_size else None
        return FileStat(name="payload.bin", type=FileType.FILE, size=size)

    reader = read_bytes if args.whole_read else read_stream
    cache = None
    if args.mode.startswith("cache_"):
        budget = {
            "cache_default": None,
            "cache_8mib": 8 * 1024 * 1024,
            "cache_0": 0,
        }[args.mode]
        cache = RAMFileCacheStore(max_drain_bytes=budget)
        manager = CacheManager(cache, RAMIndexCacheStore(), "/data", True)

    gc.collect()
    monitor = asyncio.create_task(heartbeat())
    await asyncio.sleep(0.006)
    gaps.clear()
    tracemalloc.start()
    started = time.perf_counter()
    if args.mode == "tar_current":
        flags = parse_flags({"create": True, "file": STDOUT})
        assert isinstance(flags, TarFlags)
        output, io = await tar(
            [INPUT],
            [],
            flags,
            stream=read_whole if args.whole_read else read_stream,
            stat=stat,
            walk=OperandWalk(unexpected, SiblingReads(None)),
            is_dir=unexpected,
            dispatch=None,
            cwd=PathSpec.from_str_path("/"),
        )
        await consume(output)
        assert io.exit_code == 0
    elif args.mode in ("gzip_file", "gzip_stdin"):
        output, io = await gzip_generic(
            GzipFlags(to_stdout=True),
            [INPUT] if args.mode == "gzip_file" else [],
            Context(stdin=source() if args.mode == "gzip_stdin" else None),
            read_bytes=reader,
            write_bytes=unexpected,
            unlink=unexpected,
        )
        assert io.exit_code == 0
        await consume(output)
    elif cache is not None:
        stream, _, _ = manager.fill_stream(INPUT, lambda: (source(), []))
        await consume(stream)
        state["cached_bytes"] = cache.cache_size
        state["drain_budget"] = cache.drain_budget
    else:
        raise ValueError(args.mode)
    elapsed = time.perf_counter() - started
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    await asyncio.sleep(0.006)
    stop = True
    await monitor
    assert state["input_bytes"] == SIZE
    print(
        json.dumps(
            {
                "mode": args.mode,
                "mib": args.mib,
                "elapsed_ms": elapsed * 1000,
                "peak_python_mib": peak / 1024 / 1024,
                "max_event_loop_lag_ms": max(gaps, default=0) * 1000,
                "sha256": digest.hexdigest(),
                **state,
                "revision": args.label,
                "python": platform.python_version(),
                "platform": platform.platform(),
            }
        )
    )


if __name__ == "__main__":
    asyncio.run(main())
