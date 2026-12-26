import asyncio
import hashlib

from dulwich.errors import ChecksumMismatch
from dulwich.objects import Commit, ObjectID, ShaFile, Tag, Tree
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.constants import GITLINK
from mirage.commands.cli.builtin.git.errors import EmptyTreeNameError, GitError
from mirage.commands.cli.builtin.git.index_file import read_index
from mirage.commands.cli.builtin.git.io import (
    read_file,
    read_names,
    read_optional,
    read_range,
    stat_of,
)
from mirage.commands.cli.builtin.git.repo import open_repo
from mirage.commands.cli.builtin.git.seen import decoded
from mirage.commands.cli.builtin.git.session import located
from mirage.commands.cli.builtin.git.util import fatal
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.errors.constants import WALK_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileType, PathSpec
from mirage.utils.remnants import entry_name
from mirage.workspace.files import Files

PACK_BLOCK = 1 << 18


async def check_pack(vfs: Files, path: PathSpec, expected: bytes) -> None:
    """Hash bounded ranges, retaining only the trailing SHA-1 between reads.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): virtual pack path.
        expected (bytes): pack checksum recorded by the index.
    """
    digest = hashlib.sha1()
    tail = b""
    offset = 0
    try:
        size = (await vfs.stat(path)).size
        while size is None or offset < size:
            count = (
                PACK_BLOCK if size is None else min(PACK_BLOCK, size - offset)
            )
            chunk = await read_range(vfs, path, offset, count)
            if not chunk:
                if size is not None and offset < size:
                    raise GitError(f"truncated pack: {path.virtual}")
                break
            offset += len(chunk)
            buffered = tail + chunk
            if len(buffered) > 20:
                digest.update(buffered[:-20])
            tail = buffered[-20:]
            if size is None and len(chunk) < count:
                break
    except WALK_ERRORS as exc:
        raise GitError(
            f"cannot read pack {path.virtual}: {fs_strerror(exc) or str(exc)}"
        ) from exc
    if offset < 32:
        raise GitError(f"truncated pack: {path.virtual}")
    if digest.digest() != tail or tail != expected:
        raise GitError(f"pack checksum mismatch: {path.virtual}")


async def check_packs(vfs: Files, commondir: PathSpec) -> None:
    """Validate indexes and stream packs before opening the object database.

    Args:
        vfs (Files): the session's files.
        commondir (PathSpec): shared Git directory.
    """
    root = commondir.join("objects/pack")
    for entry in await read_names(vfs, root):
        name = entry_name(entry)
        if not name.endswith(".idx"):
            continue
        path = root.join(name)
        try:
            data = await read_file(vfs, path)
        except WALK_ERRORS as exc:
            detail = fs_strerror(exc) or str(exc)
            raise GitError(
                f"cannot read pack index {path.virtual}: {detail}"
            ) from exc
        if len(data) < 1064:
            raise GitError(f"truncated pack index: {path.virtual}")
        if hashlib.sha1(data[:-20]).digest() != data[-20:]:
            raise GitError(f"pack index checksum mismatch: {path.virtual}")
        await check_pack(vfs, root.join(f"{name[:-4]}.pack"), data[-40:-20])


async def log_roots(vfs: Files, path: PathSpec) -> set[bytes]:
    """Collect reflog roots without assuming names or storage layout.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): logs directory or a log file.
    """
    found: set[bytes] = set()
    for entry in await read_names(vfs, path):
        name = entry_name(entry)
        target = path.join(name)
        info = await stat_of(vfs, target)
        if info is not None and info.type is FileType.DIRECTORY:
            found.update(await log_roots(vfs, target))
        else:
            data = await read_optional(vfs, target)
            for line in (data or b"").splitlines():
                found.update(
                    oid
                    for oid in line.split(b" ", 2)[:2]
                    if len(oid) == 40 and oid != b"0" * 40
                )
    return found


def reachable(
    roots: set[bytes], edges: dict[bytes, list[bytes]]
) -> set[bytes]:
    """Walk validated object links from refs, index entries and reflogs.

    Args:
        roots (set[bytes]): the heads of the reachability trace.
        edges (dict[bytes, list[bytes]]): validated objects' outgoing links.
    """
    seen: set[bytes] = set()
    stack = list(roots)
    while stack:
        oid = stack.pop()
        if oid in seen:
            continue
        seen.add(oid)
        stack.extend(edges.get(oid, ()))
    return seen


def check(
    repo: BaseRepo, roots: set[bytes], dangling: bool, unreachable: bool
) -> tuple[bytes, IOResult]:
    """Hash, decode and check connectivity of loose and packed objects.

    Corruption diagnostics retain the object ID and underlying cause; wording
    differs from native Git, whose zlib/pack diagnostics are platform-specific.

    Args:
        repo (BaseRepo): lazily dispatched object store, driven on a worker.
        roots (set[bytes]): refs, index and reflog tips.
        dangling (bool): report unreferenced tips.
        unreachable (bool): report every object outside the rooted trace.
    """
    errors: list[str] = []
    objects: dict[bytes, ShaFile] = {}
    referenced = set(roots)
    broken: set[bytes] = set()
    edges: dict[bytes, list[bytes]] = {}
    for oid in sorted(
        set(repo.object_store) | {ObjectID(oid) for oid in roots}
    ):
        try:
            obj = decoded(repo.object_store[ObjectID(oid)])
            obj.check()
            if obj.id != oid:
                raise ValueError("hash mismatch")
            objects[oid] = obj
            if isinstance(obj, Commit):
                edges[oid] = [obj.tree, *obj.parents]
            elif isinstance(obj, Tree):
                # A gitlink points into another repository.
                edges[oid] = [
                    entry.sha
                    for entry in obj.iteritems()
                    if entry.mode != GITLINK
                ]
            elif isinstance(obj, Tag):
                edges[oid] = [obj.object[1]]
            else:
                edges[oid] = []
            referenced.update(edges[oid])
        except Exception as exc:
            if isinstance(exc, EmptyTreeNameError):
                broken.add(oid)
            errors.append(f"error: object {oid.decode()}: {exc}\n")
    for missing in sorted(referenced - objects.keys() - broken):
        if missing not in roots:
            errors.append(f"missing object {missing.decode()}\n")
    excluded = reachable(roots, edges) if unreachable else referenced
    label = "unreachable" if unreachable else "dangling"
    stdout = (
        "".join(
            f"{label} {objects[oid].type_name.decode()} {oid.decode()}\n"
            for oid in sorted(objects.keys() - excluded)
        )
        if unreachable or dangling
        else ""
    )
    return encode_text(stdout), IOResult(
        exit_code=1 if errors else 0, stderr=encode_text("".join(errors))
    )


async def fsck(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Check the mounted repository without invoking host Git.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context, with the repository and fsck
            options.
    """
    try:
        fl = FlagView(ctx.flags)
        location = await located(ctx, fl)
        assert ctx.vfs is not None and ctx.vfs is not None
        await check_packs(ctx.vfs, location.commondir)
        repo = await open_repo(ctx.vfs, location)
        roots: set[bytes] = set(repo.refs.as_dict().values())
        index = await read_index(ctx.vfs, location.gitdir)
        roots.update(
            entry.sha
            for entry in index.entries.values()
            if entry.mode != GITLINK
        )
        for conflict in index.conflicts.values():
            roots.update(
                entry.sha
                for entry in (conflict.ancestor, conflict.this, conflict.other)
                if entry is not None and entry.mode != GITLINK
            )
        for directory in {location.gitdir, location.commondir}:
            roots.update(await log_roots(ctx.vfs, directory.join("logs")))
        out, io = await asyncio.to_thread(
            check,
            repo,
            roots,
            not fl.as_bool("no_dangling"),
            fl.as_bool("unreachable"),
        )
        if not roots:
            head = await read_optional(ctx.vfs, location.gitdir.join("HEAD"))
            branch = (
                decode_text(head or b"")
                .strip()
                .removeprefix("ref: refs/heads/")
            )
            notice = (
                f"notice: HEAD points to an unborn branch ({branch})\n"
                "notice: No default references\n"
            )
            io.stderr = encode_text(notice) + await io.materialize_stderr()
        return out, io
    except ChecksumMismatch as exc:
        return fatal(GitError(str(exc)))
