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
import logging
from typing import Literal

from mirage.commands.cli.builtin.hf.client import (
    json_row,
    output_format,
    repo_type_of,
    require_operands,
    result_text,
    text_out,
)
from mirage.commands.cli.builtin.hf.selection import (
    filter_repo_paths,
    repo_files,
)
from mirage.commands.cli.operand import ensure_dir
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.concurrency.limiter import bounded_map, settle
from mirage.context.session_context import run_landing
from mirage.core.hf_hub.cache import (
    blob_path,
    cache_root,
    etag_of,
    link_target,
    ref_path,
    repo_folder_name,
    snapshot_dir,
    snapshot_path,
)
from mirage.core.hf_hub.client import (
    HfAccountClient,
    HfHubClient,
    hub_for,
)
from mirage.core.hf_hub.constants import (
    ABSENT_STATUSES,
    MAX_DOWNLOAD_WORKERS,
)
from mirage.core.hf_hub.errors import HfHubError
from mirage.core.hf_hub.repo import (
    Absence,
    classify_absence,
    head_commit,
    revision_url,
)
from mirage.core.hf_hub.transport import hub_bytes, resolve_url
from mirage.core.hf_hub.tree import fetch_repo_tree
from mirage.core.hf_hub.tree_entry import TreeEntry
from mirage.errors.constants import MISS_ERRORS
from mirage.io.types import ByteSource, IOResult, OpReport, PathRecord
from mirage.types import PathSpec
from mirage.utils.clock import SystemClock, bound_system_clock
from mirage.utils.constants import GLOB_CHARS
from mirage.workspace.files import Files

logger = logging.getLogger(__name__)

# huggingface_hub 1.16.4's answer to a download pool under one worker.
MAX_WORKERS_REFUSAL = "Invalid value. max_workers must be greater than 0"
REF_LOCK_RETRIES = 6


def _single_file(names: list[str]) -> bool:
    return len(names) == 1 and not names[0].endswith("/")


def selected(
    tree: dict[str, TreeEntry],
    names: list[str],
    include: list[str],
    exclude: list[str],
) -> list[str]:
    """Which repo paths a download line asks for.

    Explicit filenames override both filters. The caller has already
    rejected a folder operand combined with a filter.

    Args:
        tree (dict[str, TreeEntry]): the repository listing.
        names (list[str]): filenames the line named.
        include (list[str]): glob patterns to keep.
        exclude (list[str]): glob patterns to drop.

    Returns:
        list[str]: repo-relative file paths, sorted.
    """
    files = repo_files(tree)
    if _single_file(names):
        return [names[0]] if names[0] in files else []
    if names:
        return filter_repo_paths(files, names)
    return filter_repo_paths(files, include, exclude)


def _size_text(size: int) -> str:
    scale = 1
    for unit in ("", "K", "M", "G", "T", "P", "E"):
        if size < scale * 1000:
            return f"{size / scale:.1f}{unit}"
        scale *= 1000
    return f"{size / scale:.1f}Z"


async def _dry_run(
    vfs: Files,
    hub: HfHubClient,
    entries: list[TreeEntry],
    cache_dir: PathSpec | None,
    mode: str,
) -> str:
    if mode == "quiet":
        return "".join(f"{entry.path}\n" for entry in entries)
    folder = repo_folder_name(hub.repo_id, hub.repo_type)
    rows: list[dict[str, str]] = []
    total = count = 0
    for entry in entries:
        if cache_dir and await vfs.exists(
            blob_path(cache_dir, folder, etag_of(entry))
        ):
            size = "-"
        else:
            count += 1
            total += entry.size or 0
            size = _size_text(entry.size or 0)
        rows.append({"file": entry.path, "size": size})
    if mode == "json":
        return "[" + ", ".join(map(json_row, rows)) + "]\n"
    header = (
        f"[dry-run] Will download {count} files (out of {len(rows)}) "
        f"totalling {_size_text(total)}.\n"
    )
    if not rows:
        return header + "No results found.\n"
    if mode == "agent":
        return (
            header
            + "file\tsize\n"
            + "".join(f"{row['file']}\t{row['size']}\n" for row in rows)
        )
    width = max(4, max(len(row["file"]) for row in rows))
    digits = max(4, max(len(row["size"]) for row in rows))
    return (
        header
        + f"{'FILE':<{width}} {'SIZE':<{digits}}\n"
        + f"{'-' * width} {'-' * digits}\n"
        + "".join(
            f"{row['file']:<{width}} {row['size']:<{digits}}\n" for row in rows
        )
    )


async def write_file(
    vfs: Files,
    client: HfHubClient,
    repo_path: str,
    local_dir: PathSpec,
) -> PathSpec:
    """Fetch one file and store it under the workspace directory.

    Args:
        vfs (Files): the session's files.
        client (HfHubClient): the Hub handle for the repository.
        repo_path (str): the file's repo-relative path.
        local_dir (str): where to write it, as a virtual path.

    Returns:
        PathSpec: the path written.
    """
    url = resolve_url(
        client.endpoint,
        client.repo_type,
        client.repo_id,
        client.revision,
        repo_path,
    )
    data = await hub_bytes(client.account, url)
    target = local_dir.join(repo_path)
    await ensure_dir(vfs, target.parent)
    await vfs.write(target, data)
    return target


async def fetch_all(
    vfs: Files,
    client: HfHubClient,
    paths: list[str],
    local_dir: PathSpec,
    workers: int,
) -> list[PathSpec]:
    """Download every selected file, a bounded number at a time.

    Upstream downloads with a worker pool for the same reason: a
    repository is many small files and one round trip each is the whole
    cost. The bound is the point, not the parallelism, since the Hub
    rate-limits its resolvers; ``--max-workers`` names it the way
    upstream does.

    Args:
        vfs (Files): the session's files.
        client (HfHubClient): the Hub handle for the repository.
        paths (list[str]): repo-relative file paths to fetch.
        local_dir (str): the virtual directory to write under.
        workers (int): how many fetches may be in flight.

    Returns:
        list[PathSpec]: the paths written, in the order selected.
    """

    async def one(path: str) -> PathSpec:
        return await write_file(vfs, client, path, local_dir)

    return await bounded_map(paths, one, workers)


async def cache_file(
    vfs: Files,
    client: HfHubClient,
    entry: TreeEntry,
    cache_dir: PathSpec,
    folder: str,
    sha: str,
    force: bool,
) -> PathSpec:
    """Put one file in the cache and link it into the snapshot.

    The bytes land once, under their content address, and the snapshot
    entry is a symlink to them. That is upstream's layout and its whole
    point: two revisions of an unchanged file share one copy, and a
    second download of a file already held costs a stat rather than a
    transfer. mirage can render it because a symlink here is namespace
    state, so no backend has to support one.

    Args:
        vfs (Files): the session's files.
        client (HfHubClient): the Hub handle for the repository.
        entry (TreeEntry): the listing row for the file.
        cache_dir (str): the cache root.
        folder (str): the repository's flat directory name.
        sha (str): the commit being rendered.
        force (bool): fetch even when the blob is already held.

    Returns:
        PathSpec: the snapshot path the file now appears at.
    """
    etag = etag_of(entry)
    blob = blob_path(cache_dir, folder, etag)
    if force or not await vfs.exists(blob):
        url = resolve_url(
            client.endpoint,
            client.repo_type,
            client.repo_id,
            sha,
            entry.path,
        )
        data = await hub_bytes(client.account, url)
        await ensure_dir(vfs, blob.parent)
        await vfs.write(blob, data)
    link = snapshot_path(cache_dir, folder, sha, entry.path)
    if force or not await vfs.exists(link):
        await ensure_dir(vfs, link.parent)
        target = link_target(cache_dir, folder, sha, entry.path, etag)
        try:
            await vfs.unlink(link)
        except MISS_ERRORS:
            pass
        await vfs.symlink(link, target)
    return link


async def _lock_op(
    vfs: Files,
    op: Literal["mkdir", "rmdir"],
    lock: PathSpec,
    report: OpReport | None = None,
) -> None:
    """Finish recording ownership or releasing a lock before cancellation."""
    task = asyncio.ensure_future(
        vfs.dispatch("mkdir", lock, report=report)
        if op == "mkdir"
        else run_landing(vfs.rmdir(lock))
    )
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await settle(task)
        except Exception:
            logger.debug(
                "hf download: cache lock operation failed during cancellation"
            )
        raise


async def _acquire_ref_lock(
    vfs: Files, lock: PathSpec, report: OpReport
) -> bool:
    """A non-recursive mkdir also excludes other processes sharing a disk."""
    for attempt in range(REF_LOCK_RETRIES + 1):
        try:
            await _lock_op(vfs, "mkdir", lock, report)
            return True
        except FileExistsError:
            if report.completed:
                raise
            if attempt == REF_LOCK_RETRIES:
                break
            await (bound_system_clock() or SystemClock()).sleep(
                0.025 * 2**attempt
            )
    logger.debug("hf download: cache ref is busy, skipping update")
    return False


async def _publish_ref(
    vfs: Files,
    client: HfHubClient,
    sha: str,
    cache_dir: PathSpec,
    folder: str,
) -> None:
    """Serialize the final Hub check and write on the cache mount."""
    ref = ref_path(cache_dir, folder, client.revision)
    lock = ref_path(cache_dir, folder, f"{client.revision}.lock")
    await ensure_dir(vfs, ref.parent)
    report = OpReport()
    acquired = False
    try:
        acquired = await _acquire_ref_lock(vfs, lock, report)
        if not acquired:
            return
        try:
            current = await head_commit(client)
        except HfHubError as exc:
            if exc.status != 404 or exc.error_code != "RevisionNotFound":
                raise
            logger.debug(
                "hf download: revision disappeared before cache ref update"
            )
            return
        if current == sha:
            await vfs.write(ref, sha.encode())
    finally:
        # The dispatcher records success before a post-VFS policy can refuse.
        if acquired or report.completed:
            try:
                await _lock_op(vfs, "rmdir", lock)
            except FileNotFoundError:
                # Markerless stores cannot retain an empty directory.
                logger.debug("hf download: cache lock directory was absent")


async def fetch_into_cache(
    vfs: Files,
    client: HfHubClient,
    sha: str,
    tree: dict[str, TreeEntry],
    paths: list[str],
    cache_dir: PathSpec,
    force: bool,
    workers: int,
) -> tuple[str, list[PathSpec]]:
    """Populate the cache for one revision, bounded the same way.

    Args:
        vfs (Files): the session's files.
        client (HfHubClient): the Hub handle for the repository.
        sha (str): the revision at which the tree was listed.
        tree (dict[str, TreeEntry]): the repository listing.
        paths (list[str]): repo-relative file paths to fetch.
        cache_dir (str): the cache root.
        force (bool): fetch even when a blob is already held.
        workers (int): how many fetches may be in flight.

    Returns:
        tuple[str, list[PathSpec]]: the snapshot directory, and the
        snapshot paths written in the order selected.
    """
    folder = repo_folder_name(client.repo_id, client.repo_type)

    async def one(path: str) -> PathSpec:
        return await cache_file(
            vfs, client, tree[path], cache_dir, folder, sha, force
        )

    written = await bounded_map(paths, one, workers)
    if written and client.revision != sha:
        await _publish_ref(vfs, client, sha, cache_dir, folder)
    return snapshot_dir(cache_dir, folder, sha).virtual, written


def refuse_variadic(names: list[str], flag: str, patterns: list[str]) -> None:
    """Refuse a line written in upstream's variadic option form.

    Upstream declares --include and --exclude as ``nargs='*'``, so
    ``--include "*.json" "*.txt"`` gives both patterns to the flag.
    mirage's grammar has no variadic option value (POSIX presents
    multiple option-arguments as one argument, so the spec layer has no
    shape for it), and the second word lands as a filename operand
    instead. Since named files win outright, that line would silently
    look for a file literally called ``*.txt`` and report no match, so
    it is refused with the spelling that works.

    Args:
        names (list[str]): the filename operands the line carried.
        flag (str): the option whose extra patterns landed here.
        patterns (list[str]): what the option itself received, so the
            message can show the whole line rewritten rather than the
            stray word twice.

    Raises:
        UsageError: an operand is glob-shaped, which no filename is.
    """
    stray = [name for name in names if any(ch in name for ch in GLOB_CHARS)]
    if not stray:
        return
    rewritten = " ".join(
        f"{flag} {pattern!r}" for pattern in [*patterns, *stray]
    )
    raise UsageError(
        f"{flag} takes one pattern per occurrence: write "
        f"{rewritten}, not several after one {flag}"
    )


async def refuse_absent(client: HfHubClient, names: list[str]) -> None:
    """Check the revision and report the Hub's reason for an absence.

    Args:
        client (HfHubClient): the Hub handle for the repository.
        names (list[str]): a single file known to be absent, or empty
            when checking only the repository and revision.

    Raises:
        HfHubError: the repo, revision or an exact file was missing.
    """
    absence = await classify_absence(client)
    url = revision_url(client)
    if absence is Absence.REPO:
        raise HfHubError(
            f"Repository Not Found for url: {url}.\n"
            "Please make sure you specified the correct `repo_id` and "
            "`repo_type`.\nIf you are trying to access a private or gated "
            "repo, make sure you are authenticated.",
            404,
            "RepoNotFound",
        )
    if absence is Absence.REVISION:
        raise HfHubError(
            f"Revision Not Found for url: {url}.\n"
            f"Invalid rev id: {client.revision}",
            404,
            "RevisionNotFound",
        )
    if names:
        missing = resolve_url(
            client.endpoint,
            client.repo_type,
            client.repo_id,
            client.revision,
            names[0],
        )
        raise HfHubError(
            f"Entry Not Found for url: {missing}.", 404, "EntryNotFound"
        )


async def download_cmd(
    client: HfAccountClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Download files from a repository into the workspace.

    Only a dry run needs no destination. A workspace has no home
    directory to supply the default Hugging Face cache.
    """
    require_operands(texts, ["repo_id"])
    fl = FlagView(ctx.flags, ctx.spec)
    mode = output_format(fl)
    repo_id, *names = list(texts)
    include = list(fl.as_list("include"))
    exclude = list(fl.as_list("exclude"))
    folder = next((name for name in names if name.endswith("/")), None)
    if folder and (include or exclude):
        flag = "--include" if include else "--exclude"
        extra = "" if include else " with `--exclude`"
        raise UsageError(
            f"Error: Cannot combine subfolder argument ('{folder}') with `{flag}`. "
            f'Please use `--include "{folder}*"`{extra} instead.',
            1,
        )
    dry_run = fl.as_bool("dry_run")
    local_dir = fl.as_path("local_dir")
    cache_word = cache_root(dict(ctx.env or {}))
    cache_dir = fl.as_path("cache_dir") or (
        PathSpec.from_str_path(cache_word, cwd=ctx.cwd) if cache_word else None
    )
    if not dry_run and not local_dir and not cache_dir:
        raise UsageError(
            "nothing to download into: pass --local-dir, or --cache-dir "
            "(or set HF_HUB_CACHE / HF_HOME), since a workspace has no "
            "home directory to default a cache under"
        )
    if ctx.vfs is None:
        raise UsageError("hf download needs a workspace to write into")
    if include:
        refuse_variadic(names, "--include", include)
    if exclude:
        refuse_variadic(names, "--exclude", exclude)
    hub = hub_for(client, repo_id, repo_type_of(fl), fl.as_str("revision"))
    sha = hub.revision
    try:
        # Pin the cache listing and blob reads to the same commit.
        if not dry_run and not local_dir:
            sha = await head_commit(hub) or hub.revision
        tree = await fetch_repo_tree(hub, sha)
    except HfHubError as exc:
        if exc.status in ABSENT_STATUSES:
            await refuse_absent(hub, [])
        raise
    wanted = selected(tree, names, include, exclude)
    single = _single_file(names)
    if not wanted and (single or not tree):
        await refuse_absent(hub, names if single else [])
    workers = fl.as_int("max_workers", MAX_DOWNLOAD_WORKERS)
    if workers < 1:
        # Upstream fetches one named file without a pool and hands any
        # other download to a thread pool, which refuses a size under 1.
        if not single:
            raise UsageError(MAX_WORKERS_REFUSAL, 1)
        workers = 1
    force = fl.as_bool("force_download")
    if dry_run:
        return text_out(
            await _dry_run(
                ctx.vfs,
                hub,
                [tree[path] for path in wanted],
                None if local_dir or force else cache_dir,
                mode,
            )
        )
    if local_dir:
        # A named local directory downloads straight into it, with no
        # cache in between; that is what upstream does too, which is why
        # --force-download only means anything in cache mode.
        base = local_dir.virtual
        written = await fetch_all(ctx.vfs, hub, wanted, local_dir, workers)
    else:
        base, written = await fetch_into_cache(
            ctx.vfs,
            hub,
            sha,
            tree,
            wanted,
            cache_dir or PathSpec.from_str_path("/"),
            force,
            workers,
        )
    path = written[0].virtual if single else base
    root = local_dir or cache_dir
    if (
        root
        and (single or not local_dir)
        and not root.raw_path.startswith("/")
    ):
        suffix = path[len(root.virtual) :].lstrip("/")
        path = "/".join(
            part
            for part in [*root.raw_path.split("/"), suffix]
            if part and part != "."
        )
    out, io = text_out(result_text(mode, "Downloaded", {"path": path}))
    io.records = [PathRecord(path) for path in written]
    return out, io
