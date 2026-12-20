import json
import logging
from collections.abc import AsyncIterator, Sequence
from contextlib import aclosing

from mirage.accessor.wandb import WandbAccessor
from mirage.core.hierarchy.probe import parent_spec, rows_of
from mirage.core.render.json import json_bytes, jsonl_bytes
from mirage.core.wandb.fs.readdir import leaf, readdir
from mirage.core.wandb.metadata import run_metadata
from mirage.core.wandb.pathing import LEAVES, parts, run_vars
from mirage.core.wandb.queries import (
    RUN,
    RUN_CONFIG,
    RUN_CONFIG_SUMMARY,
    RUN_SUMMARY,
)
from mirage.core.wandb.types import Run, RunVariables
from mirage.errors.fs import eisdir, enoent, is_aborting
from mirage.io.types import materialize
from mirage.types import FileRead, FileType, PathSpec

logger = logging.getLogger(__name__)

_METADATA = {
    "run.json": RUN,
    "config.json": RUN_CONFIG,
    "summary.json": RUN_SUMMARY,
}


async def _is_directory(
    accessor: WandbAccessor, path: PathSpec, name: str
) -> bool:
    listed = rows_of(await readdir(accessor, parent_spec(path)))
    return any(
        row.name == name and row.type == FileType.DIRECTORY for row in listed
    )


async def read_stream(
    accessor: WandbAccessor,
    path: PathSpec,
    *,
    history_limit: int | None = None,
) -> AsyncIterator[bytes]:
    ps = parts(accessor, path)
    if len(ps) > 4 and ps[3] == "files":
        file = await accessor.client.file(run_vars(ps), "/".join(ps[4:]))
        if file is not None:
            url = file.get("directUrl") or file["url"]
            async with aclosing(accessor.client.download(url)) as chunks:
                async for chunk in chunks:
                    yield chunk
            return
    if len(ps) != 4 or ps[3] not in LEAVES:
        if not ps or await _is_directory(accessor, path, ps[-1]):
            raise eisdir(path)
        raise enoent(path)
    variables = run_vars(ps)
    if ps[3] == "history.jsonl":
        history = accessor.client.history(variables, limit=history_limit)
        async with aclosing(history) as rows:
            async for row in rows:
                yield jsonl_bytes([row])
        return
    run = await accessor.client.run(variables, _METADATA[ps[3]])
    yield _render(ps[3], run, variables)


async def first_lines(
    accessor: WandbAccessor, path: PathSpec, n: int
) -> bytes | None:
    """Buffer at most one page of history. Larger requests stay streaming.

    Args:
        accessor (WandbAccessor): the configured account.
        path (PathSpec): the file to read.
        n (int): the number of lines requested.
    """
    ps = parts(accessor, path)
    if (
        len(ps) != 4
        or ps[3] != "history.jsonl"
        or n > accessor.config.page_size
    ):
        return None
    return await materialize(read_stream(accessor, path, history_limit=n))


def _render(name: str, run: Run, variables: RunVariables) -> bytes:
    if name == "run.json":
        return json_bytes(run_metadata(run, variables))
    if name == "config.json":
        raw = run.get("config") or "{}"
        config = json.loads(raw) if isinstance(raw, str) else raw
        return json_bytes({k: v["value"] for k, v in config.items()})
    metrics = run.get("summaryMetrics") or "{}"
    return json_bytes(
        json.loads(metrics) if isinstance(metrics, str) else metrics
    )


def read_many(
    accessor: WandbAccessor,
    paths: Sequence[PathSpec],
    inline_bytes: int | None,
) -> AsyncIterator[FileRead] | None:
    """Combine only distinct metadata files from one run in a single request.

    Args:
        accessor (WandbAccessor): the configured account.
        paths (Sequence[PathSpec]): the admitted whole-file reads.
        inline_bytes (int | None): maximum bytes to retain across the batch.
    """
    if not 2 <= len(paths) <= len(_METADATA) or (
        inline_bytes is not None and inline_bytes <= 0
    ):
        return None
    first = parts(accessor, paths[0])
    if len(first) != 4:
        return None
    prefix = "/".join(first[:3]) + "/"
    files: dict[str, PathSpec] = {}
    for path in paths:
        if not path.vfs_path.startswith(prefix):
            return None
        name = path.vfs_path[len(prefix) :]
        if name not in _METADATA or name in files:
            return None
        files[name] = path
    return _read_group(accessor, run_vars(first), files, inline_bytes)


async def _read_group(
    accessor: WandbAccessor,
    variables: RunVariables,
    files: dict[str, PathSpec],
    left: int | None,
) -> AsyncIterator[FileRead]:
    try:
        if "run.json" in files:
            run = await accessor.client.run(
                variables,
                RUN,
                config="config.json" in files,
                summary="summary.json" in files,
            )
        else:
            run = await accessor.client.run(variables, RUN_CONFIG_SUMMARY)
        for name, path in files.items():
            if left == 0:
                break
            data = _render(name, run, variables)
            if left is not None:
                if len(data) > left:
                    continue
                left -= len(data)
            yield FileRead(path, data, leaf(name))
    except Exception as exc:
        if is_aborting(exc):
            raise
        logger.debug(
            "W&B batch left to individual reads: %s", type(exc).__name__
        )


async def read(accessor: WandbAccessor, path: PathSpec) -> bytes:
    return await materialize(read_stream(accessor, path))
