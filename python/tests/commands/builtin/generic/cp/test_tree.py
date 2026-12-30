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


import pytest

from mirage.commands.builtin.generic.cp.cp import cp_generic
from mirage.commands.builtin.generic.cp.types import CpFlags, TransferLinks
from mirage.errors.fs import eacces, enotsup, walk_declined
from mirage.io.types import IOResult, materialize
from mirage.types import (
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    MountMode,
    NativeCopy,
    PrimitiveCopy,
)
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.view.types import LinkView
from mirage.workspace import Workspace
from tests.fixtures.copy_strategies import (
    key,
    make_backend,
    run,
    run_primitive,
    spec,
)


def _root_readdir(files, dirs):
    async def readdir(p) -> list[str]:
        base = key(p) + "/" if key(p) != "/" else "/"
        children = {
            base + k[len(base) :].split("/", 1)[0]
            for k in set(files) | dirs
            if k.startswith(base) and k != key(p)
        }
        return sorted(children)

    return readdir


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before,backups",
    [
        ({}, {}),
        (
            {"/b.txt": b"DST", "/b.txt.~3~": b"V3"},
            {"/b.txt.~3~": b"V3", "/b.txt.~4~": b"DST"},
        ),
    ],
)
async def test_backup_existing_follows_the_numbered_versions(before, backups):
    files = {"/a.txt": b"SRC", **before}
    await run(
        files,
        set(),
        ["/a.txt", "/b.txt"],
        readdir=_root_readdir(files, set()),
        flags=CpFlags(backup="existing"),
    )
    assert files == {"/a.txt": b"SRC", "/b.txt": b"SRC", **backups}


@pytest.mark.asyncio
async def test_recursive_merge_backs_up_per_entry():
    files = {"/src/f.txt": b"SRC", "/d/src/f.txt": b"DST"}
    dirs = {"/src", "/d", "/d/src"}
    out, _ = await run_primitive(
        files,
        dirs,
        ["/src", "/d"],
        recursive=True,
        flags=CpFlags(recursive=True, verbose=True, backup="simple"),
    )
    assert files["/d/src/f.txt~"] == b"DST"
    assert files["/d/src/f.txt"] == b"SRC"


def _typed_backend(files: dict[str, bytes], dirs: set[str]):
    """Backend whose ``find`` honors ``type`` and whose ``mkdir`` records."""
    stat, copy, _ = make_backend(files, dirs)

    async def find(p, type=None, unreadable=None) -> list[str]:
        base = key(p) + "/"
        if type == "d":
            return sorted(k for k in dirs if k.startswith(base))
        return sorted(k for k in files if k.startswith(base))

    async def mkdir(p) -> None:
        dirs.add(key(p))

    return stat, copy, find, mkdir


@pytest.mark.asyncio
async def test_a_folder_the_walk_may_not_open_is_named_and_the_rest_copies():
    # GNU (coreutils 9.7): `cp: cannot access 'src/locked': Permission
    # denied`, dst/locked is made, every other entry copies, exit 1.
    files = {"/t/locked/x.txt": b"x", "/t/open/y.txt": b"y", "/t/z.txt": b"z"}
    dirs = {"/t", "/t/locked", "/t/open"}
    stat, copy, _, mkdir = _typed_backend(files, dirs)

    async def find(p, type=None, unreadable=None) -> list[str]:
        unreadable.append("/t/locked")
        base = key(p) + "/"
        pool = dirs if type == "d" else files
        return sorted(
            k
            for k in pool
            if k.startswith(base) and not k.startswith("/t/locked/")
        )

    _, io = await cp_generic(
        [spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(copy=copy, find=find, mkdir=mkdir),
        stat=stat,
        flags=CpFlags(recursive=True),
    )
    assert io.exit_code == 1
    assert (io.stderr or b"").decode() == (
        "cp: cannot access '/t/locked': Permission denied\n"
    )
    assert {"/c", "/c/locked", "/c/open"} <= dirs
    assert set(files) >= {"/c/open/y.txt", "/c/z.txt"}
    assert "/c/locked/x.txt" not in files


@pytest.mark.asyncio
async def test_recursive_empty_tree_still_creates_destination():
    files: dict[str, bytes] = {}
    dirs = {"/t", "/t/a", "/t/a/b"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)
    _, io = await cp_generic(
        [spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(copy=copy, find=find, mkdir=mkdir),
        stat=stat,
        flags=CpFlags(recursive=True, backup="simple"),
    )
    assert io.exit_code == 0
    assert {"/c", "/c/a", "/c/a/b"} <= dirs


@pytest.mark.asyncio
async def test_no_op_policy_modes_keep_the_native_dir_copy():
    # --update=all and --backup=none decide nothing per entry, so the fast
    # whole-tree dir_copy must still be used.
    for flags in (
        CpFlags(recursive=True, update="all"),
        CpFlags(recursive=True, backup="none"),
    ):
        files = {"/t/f.txt": b"F"}
        dirs = {"/t", "/t/empt"}
        stat, copy, find, mkdir = _typed_backend(files, dirs)
        used = {"dir_copy": False}

        async def dir_copy(src, dst) -> None:
            used["dir_copy"] = True
            dirs.add(key(dst))

        _, io = await cp_generic(
            [spec(p) for p in ["/t", "/c"]],
            strategy=NativeCopy(
                copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
            ),
            stat=stat,
            flags=flags,
        )
        assert io.exit_code == 0
        assert used["dir_copy"], flags


@pytest.mark.parametrize("umask, whole", [(0o022, True), (0o077, False)])
@pytest.mark.asyncio
async def test_a_set_umask_copies_a_tree_entry_by_entry(umask, whole):
    # A store's one-call tree copy makes each copy under its own umask, so
    # a session umask other than the default sends the copy entry by entry,
    # where each new copy takes its mode under the session's.
    files = {"/t/f.txt": b"F"}
    dirs = {"/t", "/t/empt"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)
    used = {"dir_copy": False}

    async def dir_copy(src, dst) -> None:
        used["dir_copy"] = True
        dirs.add(key(dst))

    async def dispatch(op, path, **kwargs):
        return None, IOResult()

    _, io = await cp_generic(
        [spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(
            copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
        ),
        stat=stat,
        flags=CpFlags(recursive=True),
        dispatch=dispatch,
        umask=umask,
    )
    assert io.exit_code == 0
    assert used["dir_copy"] is whole
    assert "/c" in dirs


@pytest.mark.asyncio
async def test_a_tree_wanted_cloned_is_copied_entry_by_entry():
    # No store clones a file, so a tree --reflink=always copies is never
    # the store's one-call copy: its directories are made and each file
    # is refused.
    files = {"/t/f.txt": b"F"}
    dirs = {"/t", "/t/empt"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)
    used = {"dir_copy": False}

    async def dir_copy(src, dst) -> None:
        used["dir_copy"] = True
        dirs.add(key(dst))

    async def dispatch(op, path, **kwargs):
        return None, IOResult()

    _, io = await cp_generic(
        [spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(
            copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
        ),
        stat=stat,
        flags=CpFlags(recursive=True, reflink="always"),
        dispatch=dispatch,
    )
    assert (used["dir_copy"], io.exit_code) == (False, 1)
    assert io.stderr == (
        b"cp: failed to clone '/c/f.txt' from '/t/f.txt': "
        b"Operation not supported\n"
    )
    assert "/c" in dirs and "/c/f.txt" not in files


@pytest.mark.parametrize("refuse", [walk_declined, enotsup])
@pytest.mark.asyncio
async def test_a_declined_dir_copy_copies_entry_by_entry(refuse):
    # The dispatcher may turn a one-call tree copy down (a link below the
    # destination), and a backend may be unable to make it in one call; the
    # copy then goes per entry, directories included.
    files = {"/t/f.txt": b"F"}
    dirs = {"/t", "/t/empt"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)

    async def dir_copy(src, dst) -> None:
        raise refuse("ram", "dir_copy", dst)

    _, io = await cp_generic(
        [spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(
            copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
        ),
        stat=stat,
        flags=CpFlags(recursive=True, verbose=True),
    )
    assert io.exit_code == 0
    assert files["/c/f.txt"] == b"F"
    assert {"/c", "/c/empt"} <= dirs


@pytest.mark.asyncio
async def test_a_refused_dir_copy_names_the_tree_and_goes_on():
    # A tree the backend copied in part is not copied again entry by
    # entry: its refusal is the operand's, and later sources still go.
    files = {"/t/f.txt": b"F", "/u/g.txt": b"G"}
    dirs = {"/t", "/u", "/c"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)

    async def dir_copy(src, dst) -> None:
        if key(dst) == "/c/t":
            raise eacces(dst)
        dirs.add(key(dst))

    _, io = await cp_generic(
        [spec(p) for p in ["/t", "/u", "/c"]],
        strategy=NativeCopy(
            copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
        ),
        stat=stat,
        flags=CpFlags(recursive=True),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create directory '/c/t': Permission denied\n"
    )
    assert "/c/u" in dirs
    assert "/c/t/f.txt" not in files


@pytest.mark.asyncio
async def test_a_refused_entry_copy_names_the_entry_and_goes_on():
    files = {"/t/a.txt": b"A", "/t/b.txt": b"B"}
    dirs = {"/t"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)

    async def refusing_copy(src, dst) -> None:
        if key(dst) == "/c/a.txt":
            raise eacces(dst)
        await copy(src, dst)

    _, io = await cp_generic(
        [spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(copy=refusing_copy, find=find, mkdir=mkdir),
        stat=stat,
        flags=CpFlags(recursive=True, backup="simple"),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create regular file '/c/a.txt': Permission denied\n"
    )
    assert files["/c/b.txt"] == b"B"


@pytest.mark.asyncio
async def test_backup_version_scan_failure_aborts_the_overwrite():
    # Reading a failed listing as "no numbered backups" would pick .~1~ and
    # overwrite backup history, so the transfer must abort instead.
    files = {"/a.txt": b"NEW", "/b.txt": b"OLD"}

    async def failing_readdir(p) -> list[str]:
        raise enotsup("ram", "readdir", p)

    _, io = await run(
        files,
        set(),
        ["/a.txt", "/b.txt"],
        readdir=failing_readdir,
        flags=CpFlags(backup="numbered"),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot backup '/b.txt': Operation not supported\n"
    )
    assert files["/b.txt"] == b"OLD"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source", "after"),
    [("s/.", b"xsub\n"), ("s/sub", b"xf\nb\n")],
)
async def test_backup_moves_a_linked_destination_aside(source, after):
    # The router followed `dst` to `f`; GNU moves the link itself aside
    # (a dot source removes it) and leaves `f` alone (coreutils 9.7).
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "cd /data && mkdir -p s/sub && printf b > s/sub/b && "
        "printf x > f && ln -s f dst"
    )
    r = await ws.shell(f"cd /data && cp -rb {source} dst")
    assert (r.exit_code, await r.materialize_stderr()) == (0, b"")
    shown = "readlink dst~ && ls dst" if source == "s/sub" else "ls dst"
    rest = await ws.shell(f"cd /data && cat f && test ! -L dst && {shown}")
    assert await rest.materialize_stdout() == after


@pytest.mark.asyncio
async def test_backup_onto_a_link_keeps_the_source_mode(tmp_path):
    # The link's name is on the mount the copy runs on, so the mount's own
    # copy writes it and keeps the mode GNU gives a new file.
    ws = Workspace(
        {"/d": (DiskVFS(root=str(tmp_path)), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    await ws.shell(
        "printf x > /d/src && chmod 755 /d/src && printf o > /d/f && "
        "ln -s f /d/link"
    )
    r = await ws.shell("cp -b /d/src /d/link && readlink /d/link~")
    assert (r.exit_code, r.stdout) == (0, b"f\n")
    assert (tmp_path / "link").stat().st_mode & 0o777 == 0o755


@pytest.mark.asyncio
@pytest.mark.parametrize("native", [False, True])
@pytest.mark.parametrize("failure", ["read", "write", "partial-write"])
@pytest.mark.parametrize("referent", ["/safe", "/missing", "/dst~"])
async def test_failed_backup_restores_existing_link(native, failure, referent):
    files = {"/src": b"new", "/dst": b"old", "/safe": b"safe"}
    links = {"/dst~": referent}
    stat, _, find = make_backend(files, set())

    async def read(path):
        if failure == "read" and path.virtual == "/dst":
            raise PermissionError("denied")
        yield files[path.virtual]

    async def write(path, data):
        if path.virtual == "/dst~":
            if failure == "partial-write":
                files[path.virtual] = b"partial"
            raise PermissionError("denied")
        files[path.virtual] = await materialize(data)

    async def copy(src, dst):
        await write(dst, read(src))

    async def dispatch(op, path, **kwargs):
        if op == "unlink":
            if path.virtual in links:
                del links[path.virtual]
            else:
                del files[path.virtual]
        elif op == "symlink":
            assert path.virtual not in files
            links[path.virtual] = kwargs["target"]
        else:
            raise AssertionError(op)
        return None, IOResult()

    async def readdir(path):
        return [p for p in (*files, *links) if p.startswith(path.virtual)]

    async def exists(path):
        return path in files

    async def target_stat(path):
        return await stat(spec(links[path]))

    view = LinkView(
        stat_at=lambda path: (
            FileStat(
                name=path,
                type=FileType.SYMLINK,
                extra={LINK_TARGET_KEY: links[path]},
            )
            if path in links
            else None
        ),
        subtree=lambda path: [],
        resolve=lambda path: links.get(path, path),
        exists=exists,
        target_stat=target_stat,
    )
    primitive = PrimitiveCopy(
        read=read, write=write, mkdir=readdir, readdir=readdir
    )
    strategy = NativeCopy(copy=copy, find=find) if native else primitive
    _, io = await cp_generic(
        [spec("/src"), spec("/dst")],
        stat=stat,
        strategy=strategy,
        flags=CpFlags(backup="simple"),
        copies=TransferLinks(view, dispatch, "/", primitive, stat),
    )
    assert io.exit_code == 1
    assert io.stderr == b"cp: cannot backup '/dst': Permission denied\n"
    assert links == {"/dst~": referent}
    assert files == {"/src": b"new", "/dst": b"old", "/safe": b"safe"}
