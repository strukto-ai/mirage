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
import hashlib
import io
import json
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio

from mirage import Mount, MountMode, Workspace, WritePolicy
from mirage.cache.file.config import CacheConfig
from mirage.context.session_context import current_caller
from mirage.errors.types import StaleWriteError
from mirage.mount.core import MountCore
from mirage.observe.context import mark_lost
from mirage.runtime.handles.mode import open_mode
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import ScriptSource
from mirage.types import PathSpec, ReadPolicy, ReadSpec
from mirage.utils.errors import MirageAbortError
from mirage.vfs.minio import MinIOConfig, MinIOVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace.workspace.types import VFSMount
from tests.e2e.s3_mock import (
    MUTATIONS,
    MultiBucketS3Client,
    MultiBucketSession,
    in_flight_conflict,
    patch_s3_session,
)

STALE = "changed since it was read; read it again before writing"
SEED = {"f": b"one\n", "g": b"gee\n", "d/a": b"a\n", "d/b": b"b\n"}
PUT, COPY = "put_object", "copy_object"


def etag(data: bytes) -> str:
    return '"' + hashlib.md5(data).hexdigest() + '"'


@pytest.fixture
def fake():
    session = MultiBucketSession({"b": dict(SEED)})
    with patch_s3_session(session):
        yield session._client


def _workspace(
    write: WritePolicy = WritePolicy.CONDITIONAL,
    mode: MountMode = MountMode.WRITE,
    **mounts: VFSMount,
) -> Workspace:
    table: dict[str, VFSMount] = {
        "/s3": Mount(
            S3VFS(S3Config(bucket="b", region="us-east-1")),
            mode=MountMode.WRITE,
            write=write,
        ),
        "/ram": (RAMVFS(), MountMode.WRITE),
    }
    table.update(mounts)
    return Workspace(
        table, mode=mode, machines=[MontyRuntime()], cache=CacheConfig()
    )


@pytest_asyncio.fixture
async def workspaces(fake) -> AsyncIterator[Callable[..., Workspace]]:
    built: list[Workspace] = []

    def make(*args: WritePolicy | MountMode, **mounts: VFSMount) -> Workspace:
        ws = _workspace(*args, **mounts)
        built.append(ws)
        return ws

    yield make
    for ws in built:
        await ws.close()


def _minio_vfs() -> MinIOVFS:
    return MinIOVFS(
        MinIOConfig(
            bucket="b",
            endpoint_url="http://127.0.0.1:9000",
            access_key_id="k",
            secret_access_key="s",
        )
    )


def _minio_mount() -> Mount:
    return Mount(_minio_vfs(), mode=MountMode.WRITE, write="conditional")


def _mutations(
    client: MultiBucketS3Client,
) -> list[tuple[str, dict[str, str]]]:
    return [e for e in client.requests if e[0] in MUTATIONS]


def _sent(client: MultiBucketS3Client, op: str) -> list[dict[str, str]]:
    return [params for name, params in _mutations(client) if name == op]


def _network_down() -> None:
    raise ConnectionError("network down")


def _denied() -> None:
    raise PermissionError(13, "Permission denied")


async def _run(ws: Workspace, line: str) -> tuple[int, str, str]:
    r = await ws.shell(line)
    return r.exit_code, await r.stdout_str(), await r.stderr_str()


def _theirs(fake: MultiBucketS3Client, key: str = "f") -> None:
    fake.buckets["b"][key] = b"theirs\n"


def _gone(fake: MultiBucketS3Client, key: str) -> None:
    del fake.buckets["b"][key]


def _restore_f(fake: MultiBucketS3Client) -> None:
    fake.buckets["b"]["f"] = SEED["f"]


async def _refused_until_read(
    fake: MultiBucketS3Client, ws: Workspace, key: str
) -> None:
    code, _, err = await _run(ws, f"echo z > /s3/{key}")
    assert (code, STALE in err) == (1, True), err
    assert key not in fake.buckets["b"]
    await _run(ws, f"cat /s3/{key}")
    fake.requests.clear()
    code, _, err = await _run(ws, f"echo z > /s3/{key}")
    assert code == 0, err
    assert fake.buckets["b"][key] == b"z\n"
    assert _sent(fake, PUT) == [{"IfNoneMatch": "*"}]


# ── where the version comes from ───────────────────────────────────────

ONE, GEE = {"IfMatch": etag(SEED["f"])}, {"IfMatch": etag(SEED["g"])}
EMPTY = {"IfMatch": etag(b"")}

VERSION_SOURCES = [
    (
        "redirect",
        ("echo a > /s3/new",),
        "({ printf b; printf c; wc -c < /s3/new >&2; printf d; printf e; }"
        " >/s3/new) 2>/ram/err",
        PUT,
        [{"IfMatch": etag(b"a\n")}, EMPTY, {"IfMatch": etag(b"bc")}],
    ),
    (
        "sed",
        ("sed -i s/one/ONE/ /s3/f",),
        "echo x > /s3/f",
        PUT,
        [{"IfMatch": etag(b"ONE\n")}],
    ),
    ("grep", ("grep o /s3/f",), "echo z > /s3/f", PUT, [ONE]),
    ("head", ("head -n1 /s3/f",), "echo z > /s3/f", PUT, [ONE]),
    ("wc", ("wc -l /s3/f",), "echo z > /s3/f", PUT, [ONE]),
    (
        "append",
        ("echo a >> /s3/f",),
        "echo z > /s3/f",
        PUT,
        [{"IfMatch": etag(b"one\na\n")}],
    ),
    (
        "truncate",
        ("truncate -s 2 /s3/f",),
        "echo z > /s3/f",
        PUT,
        [{"IfMatch": etag(b"on")}],
    ),
    (
        "cross-cp",
        ("echo hi > /ram/x; cp /ram/x /s3/y",),
        "echo z > /s3/y",
        PUT,
        [{"IfMatch": etag(b"hi\n")}],
    ),
    (
        "removed",
        ("cat /s3/f", "rm /s3/f"),
        "echo x > /s3/f",
        PUT,
        [{"IfNoneMatch": "*"}],
    ),
    ("unread-tee", (), "echo y | tee /s3/g", PUT, [{}]),
    ("unread-cross-cp", (), "echo r > /ram/r; cp /ram/r /s3/g", PUT, [{}]),
    ("unread-cp", (), "cp /s3/f /s3/g", COPY, [{}]),
    (
        "rm-on-line",
        (),
        "cat /s3/f; rm /s3/f; echo x > /s3/f",
        PUT,
        [{"IfNoneMatch": "*"}],
    ),
    (
        "mv-on-line",
        (),
        "cat /s3/g; mv /s3/g /s3/h; echo y > /s3/g",
        PUT,
        [{}],
    ),
    (
        "rm-r-on-line",
        (),
        "cat /s3/d/a; rm -r /s3/d; echo x > /s3/d/a",
        PUT,
        [{"IfNoneMatch": "*"}],
    ),
    (
        "rm-r",
        ("cat /s3/d/a; rm -r /s3/d",),
        "echo x > /s3/d/a",
        PUT,
        [{"IfNoneMatch": "*"}],
    ),
    (
        "dir-mv",
        ("cat /s3/d/a; mv /s3/d /s3/e",),
        "echo x > /s3/d/a",
        PUT,
        [{}],
    ),
    (
        "dir-mv-copies",
        (),
        "mv /s3/d /s3/e",
        COPY,
        [
            {"CopySourceIfMatch": etag(SEED["d/a"])},
            {"CopySourceIfMatch": etag(SEED["d/b"])},
        ],
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup, line, op, sent",
    [row[1:] for row in VERSION_SOURCES],
    ids=[row[0] for row in VERSION_SOURCES],
)
async def test_a_write_carries_the_version_mirage_holds(
    fake, workspaces, setup, line, op, sent
):
    ws = workspaces()
    for prior in setup:
        assert (await _run(ws, prior))[0] == 0, prior
    fake.requests.clear()
    code, _, err = await _run(ws, line)
    assert (code, err) == (0, "")
    assert _sent(fake, op) == sent


@pytest.mark.asyncio
async def test_a_write_after_a_many_file_read_carries_its_version(
    fake, workspaces
):
    # A command that reads many files warms them ahead of its reads. Each
    # file it reads still keeps the version it saw for the write that
    # follows, so a write over a peer's change since is refused rather
    # than overwriting it. A conditional mount always keeps reads (it is
    # refused at load otherwise), so its read-ahead warms, never holds.
    ws = workspaces()
    line = "cat /s3/f /s3/g /s3/d/a /s3/d/b"
    assert await _run(ws, line) == (0, "one\ngee\na\nb\n", "")
    _theirs(fake, "d/b")
    code, _, err = await _run(ws, "echo mine > /s3/d/b")
    assert (code != 0, STALE in err, fake.buckets["b"]["d/b"]) == (
        True,
        True,
        b"theirs\n",
    ), err


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "read, call, key, args, sent",
    [
        (True, "write", "f", (b"x\n",), [ONE]),
        (False, "write", "g", (b"y\n",), [{}]),
        (False, "append", "g", (b"x\n",), [GEE]),
        (False, "pwrite", "g", (b"G", 0), [GEE]),
    ],
)
async def test_the_ops_api_writes_with_the_version_it_holds(
    fake, workspaces, read, call, key, args, sent
):
    ws = workspaces()
    if read:
        await ws.vfs.read(f"/s3/{key}")
    fake.requests.clear()
    await getattr(ws.vfs, call)(f"/s3/{key}", *args)
    assert _sent(fake, PUT) == sent


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write, refused, after",
    [
        (WritePolicy.CONDITIONAL, True, b"theirs\n"),
        (WritePolicy.UNCONDITIONAL, False, b"mine"),
    ],
)
async def test_a_script_opening_a_read_file_to_write_carries_the_version(
    fake, workspaces, write, refused, after
):
    ws = workspaces(write, MountMode.EXEC)
    await _run(ws, "cat /s3/f")
    _theirs(fake)
    code, _, err = await _run(
        ws, "python3 -c \"open('/s3/f', 'w').write('mine')\""
    )
    assert (code != 0, STALE in err, fake.buckets["b"]["f"]) == (
        refused,
        refused,
        after,
    ), err


@pytest.mark.asyncio
@pytest.mark.parametrize("setup", ["cat /s3/f", "grep one /s3/f"])
async def test_a_file_deleted_since_it_was_read_is_refused_until_read(
    fake, workspaces, setup
):
    # A peer may create it again, so the retry is held to what was read.
    ws = workspaces()
    await _run(ws, setup)
    del fake.buckets["b"]["f"]
    await _refused_until_read(fake, ws, "f")


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["cp /s3/g /s3/f", "mv /s3/g /s3/f"])
async def test_a_copy_onto_a_file_it_finds_deleted_creates_it(
    fake, workspaces, line
):
    # The copy's own look finds no file, which is the session's to see.
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    del fake.buckets["b"]["f"]
    code, _, err = await _run(ws, line)
    assert code == 0, err
    assert fake.buckets["b"]["f"] == SEED["g"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "call, arg",
    [
        ("shell", "echo x >> /s3/f"),
        ("append", b"x\n"),
        ("append", b""),
        ("pwrite", b"G"),
        ("pwrite", b""),
    ],
)
async def test_an_op_finding_a_read_file_gone_refuses_before_writing(
    fake, workspaces, call, arg
):
    # A restore of the old bytes lands between the op's own read and its write.
    ws = workspaces()
    if call == "shell":
        await _run(ws, "cat /s3/f")
    else:
        await ws.vfs.read("/s3/f")
    del fake.buckets["b"]["f"]
    fake.requests.clear()
    fake.before(PUT, lambda: _restore_f(fake))
    if call == "shell":
        code, _, err = await _run(ws, arg)
        assert (code, STALE in err) == (1, True), err
    else:
        with pytest.raises(StaleWriteError):
            if call == "append":
                await ws.vfs.append("/s3/f", arg)
            else:
                await ws.vfs.pwrite("/s3/f", arg, 0)
    assert _mutations(fake) == []
    assert "f" not in fake.buckets["b"]


@pytest.mark.asyncio
async def test_a_miss_later_on_the_line_lifts_its_refusal(fake, workspaces):
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    del fake.buckets["b"]["f"]
    fake.requests.clear()
    line = "echo a > /s3/f; cat /s3/f; echo b > /s3/f; echo $?"
    _, out, err = await _run(ws, line)
    assert (out, err.count(STALE)) == ("0\n", 1), err
    assert fake.buckets["b"]["f"] == b"b\n"
    assert _sent(fake, PUT)[-1] == {"IfNoneMatch": "*"}


@pytest.mark.asyncio
async def test_a_fresh_reread_that_finds_no_file_lets_a_create_through(
    fake, workspaces
):
    # The cached copy's freshness check is what finds the file gone.
    fresh = Mount(
        S3VFS(S3Config(bucket="b", region="us-east-1")),
        mode=MountMode.WRITE,
        write=WritePolicy.CONDITIONAL,
        read=ReadSpec(policy=ReadPolicy.FRESH, ttl=600),
    )
    ws = workspaces(**{"/s3": fresh})
    await ws.vfs.read("/s3/f")
    del fake.buckets["b"]["f"]
    with pytest.raises(FileNotFoundError):
        await ws.vfs.read("/s3/f")
    fake.requests.clear()
    await ws.vfs.write("/s3/f", b"z\n")
    assert fake.buckets["b"]["f"] == b"z\n"
    assert _sent(fake, PUT) == [{"IfNoneMatch": "*"}]


@pytest.mark.asyncio
async def test_a_refused_create_keeps_asking_for_absence(fake, workspaces):
    # The append saw no file; a peer's create beats it, and the retry too.
    ws = workspaces()
    fake.before(PUT, lambda: _theirs(fake, "new"))
    code, _, err = await _run(ws, "echo x >> /s3/new")
    assert (code, STALE in err) == (1, True), err
    fake.requests.clear()
    code, _, err = await _run(ws, "echo y > /s3/new")
    assert (code, STALE in err) == (1, True), err
    assert _sent(fake, PUT) == [{"IfNoneMatch": "*"}]
    assert fake.buckets["b"]["new"] == b"theirs\n"


@pytest.mark.asyncio
async def test_a_move_whose_copy_stayed_lets_its_destination_be_written(
    fake, workspaces
):
    # e was not new, so the rollback leaves the session's own bytes there
    # and it holds no version of e to refuse its next write on.
    ws = workspaces()
    fake.buckets["b"]["e"] = b"old-e\n"
    await _run(ws, "cat /s3/f /s3/e")
    fake.before("delete_object", lambda: _theirs(fake, "f"))
    assert (await _run(ws, "mv /s3/f /s3/e"))[0] == 1
    assert fake.buckets["b"]["e"] == SEED["f"]
    code, _, err = await _run(ws, "echo z > /s3/e")
    assert code == 0, err
    assert fake.buckets["b"]["e"] == b"z\n"


@pytest.mark.asyncio
async def test_a_truncate_finding_a_read_file_gone_creates_it_only_if_absent(
    fake, workspaces
):
    # truncate looks first and sees no file; a restore beats its create.
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    del fake.buckets["b"]["f"]
    fake.requests.clear()
    fake.before(PUT, lambda: _restore_f(fake))
    code, _, err = await _run(ws, "truncate -s 5 /s3/f")
    assert (code, STALE in err) == (1, True), err
    assert _mutations(fake) == [(PUT, {"IfNoneMatch": "*"})]
    assert fake.buckets["b"]["f"] == SEED["f"]


# ── the condition per op, loss side ────────────────────────────────────

LOSS = [
    # (name, setup, line, key changed, when, command prefix, exit)
    ("sort", "cat /s3/f", "sort -o /s3/f /s3/f", "f", "after", "sort: ", 2),
    (
        "sed",
        None,
        "sed -i s/one/ONE/ /s3/f",
        "f",
        PUT,
        "sed: couldn't edit /s3/f: ",
        4,
    ),
    ("cp", "cat /s3/f", "cp /s3/g /s3/f", "f", "after", "cp: ", 1),
    (
        "mv-dst",
        "cat /s3/f",
        "mv /s3/g /s3/f",
        "f",
        "after",
        "mv: cannot move '/s3/g' to '/s3/f': '/s3/f' ",
        1,
    ),
    ("append", None, "echo x >> /s3/f", "f", PUT, "bash: line 1: /s3/f: ", 1),
    ("truncate", None, "truncate -s 1 /s3/f", "f", PUT, "truncate: ", 1),
    (
        "truncate-0",
        "cat /s3/f",
        "truncate -s 0 /s3/f",
        "f",
        "after",
        "truncate: ",
        1,
    ),
    ("rm-unread", None, "rm /s3/f", "f", "delete_object", "rm: ", 1),
    (
        "mv-dst-relative",
        "cat /s3/f",
        "cd /s3; mv g f",
        "f",
        "after",
        "mv: cannot move 'g' to 'f': 'f' ",
        1,
    ),
    (
        "mv-src-copy",
        None,
        "mv /s3/g /s3/new",
        "g",
        COPY,
        "mv: cannot move '/s3/g' to '/s3/new': '/s3/g' ",
        1,
    ),
    (
        "mv-src-read",
        "cat /s3/g",
        "mv /s3/g /s3/new",
        "g",
        "after",
        "mv: cannot move '/s3/g' to '/s3/new': '/s3/g' ",
        1,
    ),
    (
        "mv-src-delete",
        None,
        "mv /s3/g /s3/new",
        "g",
        "delete_object",
        "mv: cannot remove '/s3/g': ",
        1,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, setup, line, key, when, prefix, exit_code",
    LOSS,
    ids=[c[0] for c in LOSS],
)
async def test_a_stale_write_is_refused_and_leaves_the_object(
    fake, workspaces, name, setup, line, key, when, prefix, exit_code
):
    ws = workspaces()
    if setup is not None:
        await _run(ws, setup)
    if when == "after":
        _theirs(fake, key)
    else:
        fake.before(when, lambda: _theirs(fake, key))
    code, _, err = await _run(ws, line)
    assert code == exit_code, err
    assert STALE in err and err.startswith(prefix), err
    assert fake.buckets["b"][key] == b"theirs\n"
    assert fake.buckets["b"].get("new") is None
    fake.requests.clear()
    code, out, _ = await _run(ws, f"cat /s3/{key}")
    assert (code, out) == (0, "theirs\n")
    assert [e[0] for e in fake.requests].count("get_object") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup, when, changed, line, gone, stderr",
    [
        (
            None,
            "delete_objects",
            "d/b",
            "rm -r /s3/d",
            "d/a",
            f"rm: cannot remove '/s3/d/b': {STALE}\n",
        ),
        ("cat /s3/d/a", "after", "d/a", "rm -r /s3/d", "d/b", None),
        ("cat /s3/d/a", "after", "d/a", "mv /s3/d /s3/e", "e/a", None),
        (None, "delete_objects", "d/b", "mv /s3/d /s3/e", "d/a", None),
        (None, COPY, "d/a", "mv /s3/d /s3/e", "e/a", None),
    ],
)
async def test_a_directory_op_keeps_and_names_a_changed_file(
    fake, workspaces, setup, when, changed, line, gone, stderr
):
    ws = workspaces()
    if setup is not None:
        await _run(ws, setup)
    if when == "after":
        _theirs(fake, changed)
    else:
        fake.before(when, lambda: _theirs(fake, changed))
    code, _, err = await _run(ws, line)
    assert (code, STALE in err, f"'/s3/{changed}'" in err) == (1, True, True)
    if stderr is not None:
        assert err == stderr
    assert fake.buckets["b"][changed] == b"theirs\n"
    assert fake.buckets["b"].get(gone) is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write", [WritePolicy.CONDITIONAL, WritePolicy.UNCONDITIONAL]
)
@pytest.mark.parametrize(
    "line, when, directory, prefix, left",
    [
        (
            "rm -r /s3/d /s3/f",
            "delete_objects",
            "d/",
            "rm: cannot remove '/s3/d'",
            ["d/late"],
        ),
        (
            "mv /s3/d /s3/e",
            "delete_objects",
            "d/",
            "mv: cannot remove '/s3/d'",
            ["d/late"],
        ),
        (
            "rmdir /s3/m",
            "delete_object",
            "m/",
            "rmdir: failed to remove '/s3/m'",
            ["m/", "m/late"],
        ),
    ],
)
async def test_a_child_written_during_a_directory_op_is_left_and_reported(
    fake, workspaces, write, line, when, directory, prefix, left
):
    # The walk lists once; a key written under the directory after it
    # stays, and the op is ENOTEMPTY rather than a success.
    fake.buckets["b"]["m/"] = b""
    ws = workspaces(write)
    fake.before(
        when, lambda: fake.buckets["b"].update({f"{directory}late": b"new\n"})
    )
    code, out, err = await _run(ws, line)
    assert (code, out, err) == (1, "", f"{prefix}: Directory not empty\n")
    assert sorted(k for k in fake.buckets["b"] if k.startswith(directory)) == (
        left
    )
    # A later operand still goes: the refusal is one failed operand.
    if "/s3/f" in line:
        assert "f" not in fake.buckets["b"]


@pytest.mark.asyncio
async def test_a_recovered_move_allows_a_later_source_to_use_the_destination(
    fake, workspaces
):
    fake.buckets["b"]["x/g"] = b"ex\n"
    fake.buckets["b"]["y/g"] = b"why\n"
    fake.buckets["b"]["t/k"] = b"k\n"
    ws = workspaces()
    fake.before("delete_object", lambda: _theirs(fake, "x/g"))
    code, _, err = await _run(ws, "mv /s3/x/g /s3/y/g /s3/t/")
    assert code == 1
    assert err == f"mv: cannot remove '/s3/x/g': {STALE}\n"
    assert fake.buckets["b"]["t/g"] == b"why\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "lines, op, final, after",
    [
        (
            ("cat /s3/f; cat /s3/f; echo x > /s3/f",),
            PUT,
            "cat /s3/f; echo y > /s3/f",
            b"y\n",
        ),
        (
            ("mv /s3/g /s3/f", "mv /s3/g /s3/f"),
            COPY,
            "cat /s3/f > /dev/null; mv /s3/g /s3/f",
            SEED["g"],
        ),
        (
            ("cp /s3/g /s3/f", "cp /s3/g /s3/f"),
            COPY,
            "cat /s3/f > /dev/null; cp /s3/g /s3/f",
            SEED["g"],
        ),
        (
            ("rm /s3/f", "rm /s3/f"),
            "delete_object",
            "cat /s3/f > /dev/null; rm /s3/f",
            None,
        ),
    ],
    ids=["reread from cache", "mv onto", "cp onto", "rm"],
)
async def test_a_refused_write_stays_refused_until_a_read(
    fake, workspaces, lines, op, final, after
):
    # The refusal keeps the version it lost on; a retry sends it again.
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    _theirs(fake)
    fake.requests.clear()
    for line in lines:
        code, _, err = await _run(ws, line)
        assert code == 1 and STALE in err, (line, err)
    assert fake.buckets["b"]["f"] == b"theirs\n"
    assert fake.buckets["b"]["g"] == SEED["g"]
    sent = _sent(fake, op)
    assert sent and all(p.get("IfMatch") == ONE["IfMatch"] for p in sent)
    assert (await _run(ws, final))[0] == 0
    assert fake.buckets["b"].get("f") == after


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup, hook, key, refused, line",
    [
        (
            "cat /s3/f",
            ("copy_object", ("g",)),
            "f",
            "mv /s3/g /s3/f",
            "echo z > /s3/f",
        ),
        (
            "cat /s3/f",
            ("copy_object", ("g",)),
            "g",
            "mv /s3/g /s3/f",
            "echo z > /s3/g",
        ),
        (
            "",
            ("put_object", ("f",)),
            "f",
            "cat /s3/f; echo x > /s3/f",
            "echo z > /s3/f",
        ),
        (
            "cat /s3/f",
            ("put_object", ("f",)),
            "f",
            "cat /s3/f; echo x > /s3/f",
            "echo z > /s3/f",
        ),
        (
            "cat /s3/d/a /s3/d/b",
            ("delete_objects", ("d/a", "d/b")),
            "d/b",
            "rm -r /s3/d",
            "echo z > /s3/d/b",
        ),
        (
            "",
            ("delete_objects", ("d/b",)),
            "d/b",
            "rm -r /s3/d",
            "rm -r /s3/d",
        ),
        (
            "cat /s3/d/a /s3/d/b",
            ("copy_object", ("d/a", "d/b")),
            "d/b",
            "mv /s3/d /s3/e",
            "echo z > /s3/d/b",
        ),
        (
            "",
            ("delete_object", ("f",)),
            "f",
            "mv /s3/f /s3/g",
            "echo z > /s3/f",
        ),
        (
            "cat /s3/f /s3/g",
            ("copy_object", ("g",)),
            "f",
            "mv /s3/f /s3/g",
            "echo z > /s3/f",
        ),
    ],
    ids=[
        "mv source, untouched destination",
        "mv source, the changed source",
        "same line",
        "same line, warm",
        "rm -r, every lost key",
        "rm -r, an unread key",
        "dir mv, every lost key",
        "mv unread source, removal lost",
        "mv destination, untouched source",
    ],
)
async def test_a_refusal_keeps_every_version_it_was_measured_on(
    fake, workspaces, setup, hook, key, refused, line
):
    # Every changed path keeps its version, so a write over newer bytes is refused.
    ws = workspaces()
    if setup:
        await _run(ws, setup)
    op, changed = hook

    def change() -> None:
        for k in changed:
            _theirs(fake, k)

    fake.before(op, change)
    code, _, err = await _run(ws, refused)
    assert code == 1 and STALE in err, err
    fake.buckets["b"][key] = b"newest\n"
    code, _, err = await _run(ws, line)
    assert code == 1 and STALE in err, err
    assert fake.buckets["b"][key] == b"newest\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup, changed, line, key",
    [
        ("cat /s3/f /s3/g", "f", "mv /s3/f /s3/g; rm /s3/g", "g"),
        (
            "cat /s3/g /s3/d/a",
            "g",
            "mv /s3/g /s3/d/a; rm -r /s3/d",
            "d/a",
        ),
        ("cat /s3/f /s3/g", "f", "mv /s3/f /s3/g; mv /s3/g /s3/h", "g"),
        ("cat /s3/f /s3/g", "f", "mv /s3/f /s3/g; mv /s3/d/a /s3/g", "g"),
        (
            "cat /s3/g /s3/d/a",
            "g",
            "mv /s3/g /s3/d/a; mv /s3/d /s3/e",
            "d/a",
        ),
    ],
    ids=[
        "rm",
        "rm -r of an ancestor",
        "mv away",
        "mv onto",
        "mv of an ancestor",
    ],
)
async def test_a_removal_lifts_a_kept_version(
    fake, workspaces, setup, changed, line, key
):
    # The refused mv keeps the untouched end's version; once that file is
    # removed or moved away, a new one goes out plain.
    ws = workspaces()
    await _run(ws, setup)
    _theirs(fake, changed)
    code, _, err = await _run(ws, f"{line}; echo new > /s3/{key}")
    assert code == 0, err
    assert fake.buckets["b"][key] == b"new\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "op, line, key",
    [
        ("delete_object", "rm /s3/g", "g"),
        ("delete_objects", "rm -r /s3/d", "d/a"),
        (COPY, "mv /s3/g /s3/h", "g"),
    ],
    ids=["rm", "rm -r", "mv"],
)
async def test_a_removal_lifts_no_mark_made_while_it_ran(
    fake, workspaces, op, line, key
):
    # A refusal another command of the line makes during the op stays.
    ws = workspaces()
    await _run(ws, f"cat /s3/{key}")
    fake.before(
        op,
        lambda: mark_lost(
            PathSpec.from_str_path(f"/s3/{key}"), etag(SEED[key])
        ),
    )
    code, _, err = await _run(ws, f"{line}; echo z > /s3/{key}")
    assert code == 1 and STALE in err, err
    assert key not in fake.buckets["b"]


@pytest.mark.asyncio
async def test_a_directory_mv_names_a_refused_destination_file(
    fake, workspaces
):
    ws = workspaces()
    fake.buckets["b"]["e/a"] = b"ea\n"
    await _run(ws, "cat /s3/e/a")
    del fake.buckets["b"]["e/a"]
    code, _, err = await _run(ws, "mv -T /s3/d /s3/e")
    assert code == 1
    assert err.startswith(
        "mv: cannot move '/s3/d/a' to '/s3/e/a': '/s3/e/a' "
    ), err


def _dst_back_changed(fake: MultiBucketS3Client) -> None:
    _theirs(fake, "e/a")


def _src_changed(fake: MultiBucketS3Client) -> None:
    fake.buckets["b"]["e/a"] = b"ea\n"
    _theirs(fake, "d/a")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before_copy, untouched",
    [(None, "d/a"), (_dst_back_changed, "d/a"), (_src_changed, "e/a")],
    ids=["destination gone", "destination changed", "source changed"],
)
async def test_a_refused_directory_mv_keeps_the_untouched_end(
    fake, workspaces, before_copy, untouched
):
    # The end a refused copy left alone keeps its version, as a file mv's does.
    ws = workspaces()
    fake.buckets["b"]["e/a"] = b"ea\n"
    await _run(ws, "cat /s3/d/a /s3/e/a")
    _gone(fake, "e/a")
    if before_copy is not None:
        fake.before(COPY, lambda: before_copy(fake))
    code, _, err = await _run(ws, "mv -T /s3/d /s3/e")
    assert (code, STALE in err) == (1, True), err
    fake.buckets["b"][untouched] = b"newest\n"
    code, _, err = await _run(ws, f"echo z > /s3/{untouched}")
    assert (code, STALE in err) == (1, True), err
    assert fake.buckets["b"][untouched] == b"newest\n"


@pytest.mark.asyncio
async def test_a_directory_rename_holds_each_destination_key_it_read(
    fake, workspaces
):
    # Every changed destination key is refused and keeps its version.
    ws = workspaces()
    fake.buckets["b"].update({"e/a": b"ea\n", "e/b": b"eb\n"})
    await _run(ws, "cat /s3/e/a /s3/e/b")
    _theirs(fake, "e/a")
    _theirs(fake, "e/b")
    with pytest.raises(StaleWriteError) as refused:
        await ws.vfs.rename("/s3/d", "/s3/e")
    assert refused.value.filename == "/s3/e/a"
    assert fake.buckets["b"]["d/a"] == b"a\n"
    for key in ("e/a", "e/b"):
        assert fake.buckets["b"][key] == b"theirs\n"
        fake.buckets["b"][key] = b"newest\n"
        code, _, err = await _run(ws, f"echo z > /s3/{key}")
        assert code == 1 and STALE in err, err
        assert fake.buckets["b"][key] == b"newest\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("read", [True, False], ids=["gone", "never read"])
async def test_a_directory_rename_onto_a_key_it_holds_no_version_of(
    fake, workspaces, read
):
    # A destination key found gone stays held; one never read is replaced plain.
    ws = workspaces()
    fake.buckets["b"]["e/a"] = b"ea\n"
    if read:
        await _run(ws, "cat /s3/e/a")
        del fake.buckets["b"]["e/a"]
        with pytest.raises(StaleWriteError):
            await ws.vfs.rename("/s3/d", "/s3/e")
        await _refused_until_read(fake, ws, "e/a")
    else:
        await ws.vfs.rename("/s3/d", "/s3/e")
        assert fake.buckets["b"]["e/a"] == b"a\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["truncate -s 1 /s3/f", "echo x > /s3/f"], ids=["truncate", ">"]
)
async def test_a_restored_pin_refuses_a_write_over_a_newer_file(line):
    # The pin serves the saved revision, so a write sends its version.
    session = MultiBucketSession({"b": dict(SEED)}, versioned={"b"})
    fake = session._client
    with patch_s3_session(session):
        src = _workspace()
        await _run(src, "cat /s3/f")
        snap = io.BytesIO()
        await src.snapshot(snap)
        await src.close()
        _theirs(fake)
        await fake.head_object(Bucket="b", Key="f")
        ws = await Workspace.load(io.BytesIO(snap.getvalue()))
        try:
            code, _, err = await _run(ws, line)
        finally:
            await ws.close()
    assert (code, STALE in err, _sent(fake, PUT)) == (1, True, [ONE]), err
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
async def test_a_restored_pin_gone_from_the_store_fails_truncate():
    # The saved revision no longer exists: the file is not there to resize.
    session = MultiBucketSession({"b": dict(SEED)}, versioned={"b"})
    fake = session._client
    with patch_s3_session(session):
        src = _workspace()
        await _run(src, "cat /s3/f")
        snap = io.BytesIO()
        await src.snapshot(snap)
        await src.close()
        _theirs(fake)
        await fake.head_object(Bucket="b", Key="f")
        ws = await Workspace.load(io.BytesIO(snap.getvalue()))
        fake._versions["b", "f"] = fake._versions["b", "f"][1:]
        try:
            code, _, err = await _run(ws, "truncate -s 1 /s3/f")
        finally:
            await ws.close()
    assert (code, err) == (
        1,
        "truncate: cannot open '/s3/f' for writing: No such file or directory\n",
    )
    assert (_sent(fake, PUT), fake.buckets["b"]["f"]) == ([], b"theirs\n")


def _racing(fake: MultiBucketS3Client) -> None:
    raise in_flight_conflict()


@pytest.mark.asyncio
async def test_a_write_racing_another_is_refused_then_lands_on_retry(
    fake, workspaces
):
    # A 409 is a refusal; the file did not change, so the kept version lands.
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    fake.before(PUT, lambda: _racing(fake))
    code, _, err = await _run(ws, "echo mine > /s3/f")
    assert (code, STALE in err, fake.buckets["b"]["f"]) == (1, True, SEED["f"])
    code, _, err = await _run(ws, "echo mine > /s3/f")
    assert (code, fake.buckets["b"]["f"]) == (0, b"mine\n"), err


@pytest.mark.asyncio
async def test_an_ops_call_after_a_refusal_is_refused_again(fake, workspaces):
    # Outside a line the kept version lives only in the cache.
    ws = workspaces()
    await ws.vfs.read("/s3/f")
    _theirs(fake)
    for _ in range(2):
        with pytest.raises(StaleWriteError):
            await ws.vfs.write("/s3/f", b"x\n")
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write", [WritePolicy.UNCONDITIONAL, WritePolicy.CONDITIONAL]
)
async def test_a_recursive_remove_reports_a_key_the_store_refuses(
    fake, workspaces, write
):
    # DeleteObjects answers 200 and names a refused key in its body.
    ws = workspaces(write)
    fake.undeletable.add("d/a")
    code, _, err = await _run(ws, "rm -r /s3/d")
    assert (code, "Permission denied" in err) == (1, True), err
    assert fake.buckets["b"]["d/a"] == b"a\n"


@pytest.mark.asyncio
async def test_a_reread_in_the_same_line_lifts_the_refusal(fake, workspaces):
    # The read refetches theirs, so the write after it carries its version.
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    fake.before(PUT, lambda: _theirs(fake, "f"))
    line = "echo x > /s3/f; cat /s3/f; echo y > /s3/f"
    code, out, err = await _run(ws, line)
    assert (code, out, err.count(STALE)) == (0, "theirs\n", 1), err
    assert fake.buckets["b"]["f"] == b"y\n"
    assert (await _run(ws, "cat /s3/f"))[1] == "y\n"


@pytest.mark.asyncio
async def test_a_lost_file_is_not_served_from_the_line_read(fake, workspaces):
    # The line read the old bytes; once its write lost, they are not the file.
    ws = workspaces()
    fake.before(PUT, lambda: _theirs(fake, "f"))
    assert (await _run(ws, "cat /s3/f; echo x > /s3/f"))[0] == 1
    assert (await _run(ws, "cat /s3/f"))[1] == "theirs\n"


@pytest.mark.asyncio
async def test_a_refusal_on_a_file_since_removed_keeps_its_version(
    fake, workspaces
):
    # Lost on a 412, then found gone: every retry sends what was read.
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    fake.before(PUT, lambda: _theirs(fake, "f"))
    fake.before(PUT, lambda: _gone(fake, "f"))
    line = "echo a > /s3/f; echo b > /s3/f; echo c > /s3/f; echo $?"
    _, out, err = await _run(ws, line)
    assert (out, err.count(STALE)) == ("1\n", 3), err
    assert "f" not in fake.buckets["b"]
    assert _sent(fake, PUT) == [ONE] * 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup, line, key",
    [
        ("cat /s3/f /s3/g", "mv /s3/g /s3/f", "g"),
        ("cat /s3/d/a /s3/d/b", "mv /s3/d /s3/e", "d/a"),
    ],
    ids=["file mv", "dir mv"],
)
async def test_a_move_whose_source_is_gone_keeps_its_version(
    fake, workspaces, setup, line, key
):
    # A peer may create the source again, so it stays held to the read.
    ws = workspaces()
    await _run(ws, setup)
    fake.before(COPY, lambda: _gone(fake, key))
    assert (await _run(ws, line))[0] == 1
    await _refused_until_read(fake, ws, key)


@pytest.mark.asyncio
async def test_a_walk_key_found_gone_beside_the_named_one_keeps_its_version(
    fake, workspaces
):
    # d/a is named; d/b, gone too, stays held to what was read.
    ws = workspaces()
    await _run(ws, "cat /s3/d/a /s3/d/b")

    def change_and_remove() -> None:
        _theirs(fake, "d/a")
        _gone(fake, "d/b")

    fake.before(COPY, change_and_remove)
    assert (await _run(ws, "mv /s3/d /s3/e"))[0] == 1
    await _refused_until_read(fake, ws, "d/b")


@pytest.mark.asyncio
async def test_a_page_with_a_refused_key_reports_it_and_keeps_the_lost_one(
    fake, workspaces
):
    # The refusal is reported; the changed key stays refused until read.
    ws = workspaces()
    await _run(ws, "cat /s3/d/a /s3/d/b")
    fake.undeletable.add("d/b")
    fake.before("delete_objects", lambda: _theirs(fake, "d/a"))
    code, _, err = await _run(ws, "rm -r /s3/d")
    assert (code, err) == (1, "rm: cannot remove '/s3/d': Permission denied\n")
    fake.buckets["b"]["d/a"] = b"newest\n"
    code, _, err = await _run(ws, "echo z > /s3/d/a")
    assert code == 1 and STALE in err, err
    assert fake.buckets["b"]["d/a"] == b"newest\n"


@pytest.mark.asyncio
async def test_a_refused_key_under_a_root_mount_names_the_operand(
    fake, workspaces
):
    # The refused key is a backend key, not a path; the operand is named.
    root = Mount(
        S3VFS(S3Config(bucket="b", region="us-east-1")), mode=MountMode.WRITE
    )
    ws = workspaces(**{"/": root})
    fake.undeletable.add("d/a")
    code, _, err = await _run(ws, "rm -r /d")
    assert (code, err) == (1, "rm: cannot remove '/d': Permission denied\n")


@pytest.mark.asyncio
async def test_a_kernel_mount_write_carries_the_version(fake, workspaces):
    # FUSE writes through MountCore; a stale truncating open is refused.
    ws = workspaces()
    core = MountCore(ws.vfs)
    assert await core.read("/s3/d/a", 100, 0, None) == SEED["d/a"]
    fake.requests.clear()
    fh = await core.open("/s3/d/a", open_mode(os.O_WRONLY | os.O_TRUNC))
    await core.write("/s3/d/a", b"A\n", 0, fh)
    await core.release(fh)
    assert fake.buckets["b"]["d/a"] == b"A\n"
    assert _sent(fake, PUT) == [
        {"IfMatch": etag(SEED["d/a"])},
        {"IfMatch": etag(b"")},
    ]
    assert await core.read("/s3/f", 100, 0, None) == SEED["f"]
    _theirs(fake)
    with pytest.raises(StaleWriteError):
        await core.open("/s3/f", open_mode(os.O_WRONLY | os.O_TRUNC))
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup, line",
    [
        ("cat /s3/f", "echo x | tee /s3/f"),
        ("cat /s3/f", "cp /s3/g /s3/f"),
        ("cat /s3/f", "rm /s3/f"),
        (None, "echo x >> /s3/f"),
        (None, "truncate -s 1 /s3/f"),
        (None, "rm /s3/f"),
        (None, "mv /s3/g /s3/new"),
        (None, "rm -r /s3/d"),
        ("cat /s3/f", "sed -i s/one/two/ /s3/f"),
        ("cat /s3/g", "echo a > /ram/x; cp /ram/x /s3/g"),
        (
            "cat /s3/x; echo a > /ram/x",
            "cd /ram && tar -cf /ram/t.tar x && tar -xf /ram/t.tar -C /s3",
        ),
        ("cat /s3/cpr", "echo p > /ram/p; cp -r /ram/p /s3/cpr"),
        (
            "cat /s3/part.aa /s3/part.ab",
            "printf 'a\\nb\\n' | split -l 1 - /s3/part.",
        ),
    ],
)
async def test_a_current_write_lands_with_its_condition(
    fake, workspaces, setup, line
):
    # The tripwire fails any mutation sent without a condition.
    for key in ("x", "part.aa", "part.ab", "cpr"):
        fake.buckets["b"][key] = b"seed\n"
    ws = workspaces()
    fake.tripwire = True
    if setup is not None:
        await _run(ws, setup)
    code, _, err = await _run(ws, line)
    assert (code, err) == (0, "")


@pytest.mark.asyncio
async def test_an_unconditional_mount_sends_no_condition(fake, workspaces):
    ws = workspaces(WritePolicy.UNCONDITIONAL)
    for line in (
        "cat /s3/f",
        "echo x > /s3/f",
        "echo x >> /s3/f",
        "cp /s3/g /s3/h",
        "mv /s3/h /s3/i",
        "rm /s3/i",
        "rm -r /s3/d",
    ):
        assert (await _run(ws, line))[0] == 0, line
    assert all(params == {} for _, params in _mutations(fake))
    # Nor does it keep a version without bytes: a read that keeps none
    # leaves no token behind.
    assert (await _run(ws, "head -c 1 /s3/g"))[0] == 0
    assert not await ws._cache.exists("/s3/g")
    assert (await ws._cache.fingerprints(["/s3/g"]))[0] is None


@pytest.mark.asyncio
async def test_the_condition_follows_the_mount_written_to(fake, workspaces):
    ws = workspaces(
        **{
            "/u": Mount(
                S3VFS(S3Config(bucket="u", region="us-east-1")),
                mode=MountMode.WRITE,
            )
        }
    )
    await _run(ws, "cat /s3/f")
    fake.requests.clear()
    assert (await _run(ws, "cp /s3/f /u/f"))[0] == 0
    assert (await _run(ws, "sort -o /u/g /s3/f"))[0] == 0
    assert all(p == {} for _, p in _mutations(fake))
    fake.requests.clear()
    assert (await _run(ws, "cat /u/f; cp /u/f /s3/f"))[0] == 0
    assert _mutations(fake) == [(PUT, ONE)]


# ── minio: per-op refusal ───────────────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["rm /s3/f", "cp /s3/g /s3/f"])
async def test_an_endpoint_set_after_the_mount_is_built_is_judged(
    fake, workspaces, monkeypatch, line
):
    # Its client opens on the server the environment names, which may ignore it.
    for name in ("AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3"):
        monkeypatch.delenv(name, raising=False)
    ws = workspaces()
    monkeypatch.setenv("AWS_ENDPOINT_URL", "http://minio.local:9000")
    code, _, err = await _run(ws, line)
    assert code == 1 and "Operation not supported" in err, err
    assert fake.buckets["b"]["f"] == SEED["f"]


@pytest.mark.asyncio
async def test_a_refused_move_out_leaves_the_destination_in_place(
    fake, workspaces
):
    # Refused before anything moves: no backup renames the destination aside.
    ws = workspaces(**{"/m": _minio_mount()})
    await _run(ws, "echo mine > /ram/f")
    code, _, err = await _run(ws, "mv -b /m/f /ram/f")
    assert code == 1 and "Operation not supported" in err, err
    assert (await _run(ws, "cat /ram/f"))[1] == "mine\n"
    assert (await _run(ws, "ls /ram"))[1] == "f\n"
    assert _mutations(fake) == []


@pytest.mark.asyncio
async def test_a_move_holding_a_nested_minio_mount_is_refused_up_front(
    fake, workspaces
):
    # Else the walk copies the nested mount, its deletes are refused, half moved.
    ws = workspaces(
        **{"/other": (RAMVFS(), MountMode.WRITE), "/ram/d/m": _minio_mount()}
    )
    await _run(ws, "mkdir -p /ram/d; echo a > /ram/d/a")
    code, _, err = await _run(ws, "mv /ram/d /other/d")
    assert code == 1 and "Operation not supported" in err, err
    assert (await _run(ws, "cat /ram/d/a"))[1] == "a\n"
    assert (await _run(ws, "ls /other"))[1] == ""
    assert _mutations(fake) == []


@pytest.mark.asyncio
async def test_a_move_out_of_a_mount_nested_in_minio_goes_through(
    fake, workspaces
):
    # The source's own mount deletes it; the minio mount above is untouched.
    ws = workspaces(
        **{
            "/data": _minio_mount(),
            "/data/scratch": (RAMVFS(), MountMode.WRITE),
            "/other": (RAMVFS(), MountMode.WRITE),
        }
    )
    await _run(ws, "echo a > /data/scratch/a")
    code, _, err = await _run(ws, "mv /data/scratch/a /other/a")
    assert code == 0, err
    assert (await _run(ws, "cat /other/a"))[1] == "a\n"
    assert _mutations(fake) == []


@pytest.mark.asyncio
async def test_a_conditional_rm_r_deletes_page_by_page(fake, workspaces):
    # As the unconditional rm -r: memory stays one page, not the whole prefix.
    for name in ("c", "d", "e"):
        fake.buckets["b"][f"d/{name}"] = name.encode()
    fake.page_size = 2
    ws = workspaces()
    assert (await _run(ws, "rm -r /s3/d"))[0] == 0
    assert not [k for k in fake.buckets["b"] if k.startswith("d/")]
    assert len(_sent(fake, "delete_objects")) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("lost", [False, True], ids=["failed", "lost"])
async def test_a_conditional_dir_mv_copies_everything_before_deleting(
    fake, workspaces, lost
):
    # As GNU mv across devices: a copy failing on a later page leaves the
    # source, and so does one whose source changed since it was listed.
    for name in ("c", "d", "e"):
        fake.buckets["b"][f"d/{name}"] = name.encode()
    before = sorted(k for k in fake.buckets["b"] if k.startswith("d/"))
    fake.page_size = 2
    last = (lambda: _theirs(fake, "d/d")) if lost else _network_down
    for hook in (lambda: None, lambda: None, lambda: None, last):
        fake.before(COPY, hook)
    ws = workspaces()
    assert (await _run(ws, "mv /s3/d /s3/e"))[0] == 1
    after = sorted(k for k in fake.buckets["b"] if k.startswith("d/"))
    assert after == before
    assert _sent(fake, "delete_objects") == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changed_on, failed_on, line",
    [
        ("delete_objects", "delete_objects", "rm -r /s3/d"),
        (COPY, COPY, "mv /s3/d /s3/e"),
    ],
    ids=["rm -r", "dir mv"],
)
async def test_a_later_error_keeps_the_versions_an_earlier_page_lost(
    fake, workspaces, changed_on, failed_on, line
):
    # d/a is refused first; a later request fails. d/a keeps its version.
    fake.page_size = 1
    ws = workspaces()
    await _run(ws, "cat /s3/d/a /s3/d/b")
    fake.before(changed_on, lambda: _theirs(fake, "d/a"))
    fake.before(failed_on, _network_down)
    code, _, err = await _run(ws, line)
    assert code == 1 and "network down" in err, err
    fake.buckets["b"]["d/a"] = b"newest\n"
    code, _, err = await _run(ws, "rm /s3/d/a")
    assert code == 1 and STALE in err, err
    assert fake.buckets["b"]["d/a"] == b"newest\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write", [WritePolicy.UNCONDITIONAL, WritePolicy.CONDITIONAL]
)
@pytest.mark.parametrize(
    "line, key, after",
    [
        ("cat /s3/f; echo x > /s3/f", "f", b"x\n"),
        ("cat /s3/f; printf x > /s3/f", "f", b"x"),
        ("cat /s3/f; : > /s3/f", "f", b""),
        ("echo x > /s3/new", "new", b"x\n"),
    ],
)
async def test_an_output_only_redirect_lands_in_one_put(
    fake, workspaces, write, line, key, after
):
    # The output's write opens the target: no empty object in between.
    ws = workspaces(write)
    code, _, err = await _run(ws, line)
    assert (code, err) == (0, "")
    assert (len(_sent(fake, PUT)), fake.buckets["b"][key]) == (1, after)


@pytest.mark.asyncio
async def test_a_redirect_never_shows_the_object_emptied(fake, workspaces):
    seen: list[bytes] = []
    for _ in range(2):
        fake.before(PUT, lambda: seen.append(fake.buckets["b"]["f"]))
    ws = workspaces(WritePolicy.UNCONDITIONAL)
    assert await _run(ws, "echo x > /s3/f") == (0, "", "")
    assert (seen, fake.buckets["b"]["f"]) == ([SEED["f"]], b"x\n")


# ── costs: a condition is a header, never a request ─────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /s3/f; echo x > /s3/f",
        "echo x >> /s3/g",
        "truncate -s 1 /s3/g",
        "cp /s3/g /s3/h",
        "mv /s3/g /s3/i",
        "rm /s3/f",
        "rm -r /s3/d",
        "echo c > /s3/d/c; mv /s3/d /s3/e",
    ],
)
async def test_a_conditional_line_sends_the_same_requests(line):
    ops = {}
    for policy in (WritePolicy.UNCONDITIONAL, WritePolicy.CONDITIONAL):
        session = MultiBucketSession({"b": dict(SEED)})
        with patch_s3_session(session):
            ws = _workspace(write=policy)
            try:
                code, _, err = await _run(ws, line)
                assert code == 0, (policy, err)
                ops[policy] = [e[0] for e in session._client.requests]
            finally:
                await ws.close()
    assert ops[WritePolicy.CONDITIONAL] == ops[WritePolicy.UNCONDITIONAL]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, lookups, keeps",
    [
        ("mv /s3/f /s3/h", 0, 0),
        ("eval 'echo x > /s3/g'", 0, 1),
    ],
    ids=["a move asks once", "a nested line keeps once"],
)
async def test_a_conditional_line_uses_its_session_version(
    workspaces, monkeypatch, line, lookups, keeps
):
    ws = workspaces()
    await _run(ws, "cat /s3/f /s3/g")
    calls: list[str] = []
    store = ws.cache
    for name in ("fingerprints", "keep_fingerprints"):
        monkeypatch.setattr(
            store, name, _counted(calls, name, getattr(store, name))
        )
    code, _, err = await _run(ws, line)
    assert code == 0, err
    assert (calls.count("fingerprints"), calls.count("keep_fingerprints")) == (
        lookups,
        keeps,
    )


def _counted(
    calls: list[str], name: str, real: Callable[..., Awaitable[Any]]
) -> Callable[..., Awaitable[Any]]:
    async def counted(*args: Any) -> Any:
        calls.append(name)
        return await real(*args)

    return counted


@pytest.mark.asyncio
async def test_an_unconditional_sed_write_failure_reads_as_before(
    fake, workspaces
):
    # Only a stale-write refusal is sed's couldn't edit (exit 4).
    ws = workspaces(WritePolicy.UNCONDITIONAL)
    fake.before("put_object", _denied)
    code, _, err = await _run(ws, "sed -i s/o/O/ /s3/f /s3/g")
    assert (code, err.startswith("sed: can't read ")) == (1, True), err


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,key",
    [
        ("rm /s3/f", "f"),
        ("rm -f /s3/f", "f"),
        ("echo mine > /s3/f", "f"),
        ("cp /s3/g /s3/f", "f"),
        ("mv /s3/f /s3/new", "f"),
        ("mv /s3/g /s3/f", "f"),
        ("rm -r /s3/d", "d/a"),
    ],
)
async def test_live_session_refuses_peer_mutation(workspaces, fake, line, key):
    ws = workspaces()
    ws.create_session("a")
    ws.create_session("b")
    read = await ws.shell(f"cat /s3/{key}", session_id="a")
    assert await read.stdout_str() == SEED[key].decode()
    wrote = await ws.shell(f"echo peer > /s3/{key}", session_id="b")
    assert wrote.exit_code == 0
    for _ in range(2):
        refused = await ws.shell(line, session_id="a")
        assert refused.exit_code != 0
        assert STALE in await refused.stderr_str()
        assert fake.buckets["b"][key] == b"peer\n"
    refreshed = await ws.shell(f"cat /s3/{key}", session_id="a")
    assert await refreshed.stdout_str() == "peer\n"
    accepted = await ws.shell(line, session_id="a")
    assert accepted.exit_code == 0, await accepted.stderr_str()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "read",
    [
        "cat /s3/f",
        "head -n1 /s3/f",
        "grep one /s3/f",
        'x=$(cat /s3/f); echo "$x"',
        "(cat /s3/f)",
    ],
)
async def test_live_session_read_paths_and_eviction(workspaces, fake, read):
    ws = workspaces()
    ws.create_session("a")
    ws.create_session("b")
    await ws.shell("cat /s3/f", session_id="b")
    got = await ws.shell(read, session_id="a")
    assert await got.stdout_str() == "one\n"
    await ws.shell("echo peer > /s3/f", session_id="b")
    await ws.cache.clear()
    refused = await ws.shell("rm -f /s3/f", session_id="a")
    assert refused.exit_code == 1
    assert fake.buckets["b"]["f"] == b"peer\n"
    own = await ws.shell("echo latest > /s3/f", session_id="b")
    assert own.exit_code == 0, await own.stderr_str()


@pytest.mark.asyncio
async def test_live_session_direct_files_and_recreation(workspaces, fake):
    ws = workspaces()
    a = await ws.session("a")
    b = await ws.session("b")
    assert await a.vfs.read("/s3/f") == b"one\n"
    await b.vfs.write("/s3/f", b"peer\n")
    with pytest.raises(StaleWriteError):
        await a.vfs.unlink("/s3/f")
    await ws.close_session("a")
    fresh = await ws.session("a")
    await fresh.vfs.unlink("/s3/f")
    assert "f" not in fake.buckets["b"]


@pytest.mark.asyncio
async def test_live_session_symlink_read(workspaces, fake):
    ws = workspaces()
    ws.create_session("a")
    ws.create_session("b")
    assert (await ws.shell("ln -s /s3/f /ram/alias")).exit_code == 0
    await ws.shell("cat /ram/alias", session_id="a")
    await ws.shell("echo peer > /s3/f", session_id="b")
    result = await ws.shell("rm /s3/f", session_id="a")
    assert result.exit_code == 1
    assert fake.buckets["b"]["f"] == b"peer\n"


@pytest.mark.asyncio
async def test_live_session_policy_read_does_not_advance_agent(
    workspaces, fake
):
    ws = workspaces()
    ws.create_session("a")
    ws.create_session("b")
    await ws.shell("cat /s3/f", session_id="a")
    await ws.shell("echo peer > /s3/f", session_id="b")
    await ws.set_session_profile(
        "a",
        {
            "policy": {
                "pre_command": [
                    {
                        "script": ScriptSource(
                            "def pre_command(ctx):\n    open('/s3/f').read()\n"
                        ),
                        "runtime": "monty",
                    }
                ]
            },
        },
    )
    refused = await ws.shell("rm /s3/f", session_id="a")
    assert refused.exit_code == 1
    assert STALE in await refused.stderr_str()
    assert fake.buckets["b"]["f"] == b"peer\n"


@pytest.mark.asyncio
async def test_live_session_warm_read_keeps_its_exact_version(
    workspaces, fake, monkeypatch
):
    ws = workspaces()
    ws.create_session("a")
    ws.create_session("b")
    await ws.shell("cat /s3/f", session_id="b")
    sampled, release = asyncio.Event(), asyncio.Event()
    original = ws.cache.get_versioned

    async def paused(key):
        held = await original(key)
        caller = current_caller()
        if (
            key == "/s3/f"
            and caller.session is not None
            and caller.session.session_id == "a"
        ):
            sampled.set()
            await release.wait()
        return held

    monkeypatch.setattr(ws.cache, "get_versioned", paused)
    reading = asyncio.create_task(ws.shell("cat /s3/f", session_id="a"))
    try:
        await asyncio.wait_for(sampled.wait(), 5)
        assert (
            await ws.shell("echo peer > /s3/f", session_id="b")
        ).exit_code == 0
    finally:
        release.set()
    assert await (await reading).stdout_str() == "one\n"
    assert (await ws.shell("rm /s3/f", session_id="a")).exit_code == 1
    assert fake.buckets["b"]["f"] == b"peer\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, operation, completed",
    [
        ("rm -r /s3/d", "delete_objects", 0),
        ("rm -r /s3/d", "delete_objects", 1),
        ("mv /s3/d /s3/e", COPY, 0),
        ("mv /s3/d /s3/e", COPY, 1),
        ("rm /s3/d/b", "delete_object", 0),
    ],
)
async def test_failed_mutation_keeps_untouched_session_versions(
    fake, workspaces, line, operation, completed
):
    ws = workspaces()
    await _run(ws, "cat /s3/d/b")
    _theirs(fake, "d/b")
    fake.page_size = 1
    for _ in range(completed):
        fake.before(operation, lambda: None)
    fake.before(operation, _network_down)
    code, _, err = await _run(ws, line)
    assert code == 1 and "network down" in err, err
    code, _, err = await _run(ws, "rm /s3/d/b")
    assert code == 1 and STALE in err, err
    assert fake.buckets["b"]["d/b"] == b"theirs\n"
    await _run(ws, "cat /s3/d/b")
    assert (await _run(ws, "rm /s3/d/b"))[0] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy", [WritePolicy.CONDITIONAL, WritePolicy.UNCONDITIONAL]
)
async def test_missing_append_creation_cannot_erase_completed_append(
    fake, workspaces, policy
):
    a, b = workspaces(policy), workspaces(policy)
    waiting, release = asyncio.Event(), asyncio.Event()

    async def delayed_creation():
        waiting.set()
        await release.wait()

    fake.before(PUT, delayed_creation)
    pending = asyncio.create_task(_run(a, "printf 'line_a\\n' >> /s3/new_f"))
    try:
        await asyncio.wait_for(waiting.wait(), 5)
        result_b = await _run(b, "printf 'line_b\\n' >> /s3/new_f")
        assert result_b == (0, "", "")
        assert fake.buckets["b"]["new_f"] == b"line_b\n"
        release.set()
        result_a = await asyncio.wait_for(pending, 5)
        assert fake.buckets["b"]["new_f"] == b"line_b\n"
        assert result_a[0] != 0
        assert STALE in result_a[2]
    finally:
        release.set()
        await pending


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy", [WritePolicy.CONDITIONAL, WritePolicy.UNCONDITIONAL]
)
@pytest.mark.parametrize(
    "operation", ["append", "pwrite", "empty_pwrite", "truncate"]
)
async def test_missing_rewrite_refuses_a_competing_creation(
    fake, workspaces, policy, operation
):
    ws = workspaces(policy)
    fake.before(PUT, lambda: _theirs(fake, "new_f"))
    if operation == "truncate":
        code, _, err = await _run(ws, "truncate -s 5 /s3/new_f")
        assert code == 1 and STALE in err
    else:
        with pytest.raises(StaleWriteError):
            if operation == "append":
                await ws.vfs.append("/s3/new_f", b"ours\n")
            else:
                await ws.vfs.pwrite(
                    "/s3/new_f",
                    b"" if operation == "empty_pwrite" else b"ours\n",
                    0,
                )
    assert fake.buckets["b"]["new_f"] == b"theirs\n"
    assert [headers for op, headers in fake.requests if op == PUT] == [
        {"IfNoneMatch": "*"}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["md5sum", "sha256sum"])
@pytest.mark.parametrize("warm", [False, True])
async def test_live_session_checksum_keeps_observed_version(
    workspaces, fake, command, warm
):
    ws = workspaces()
    ws.create_session("a")
    ws.create_session("b")
    if warm:
        await ws.shell("cat /s3/f", session_id="b")
    fake.requests.clear()
    read = await ws.shell(f"{command} /s3/f", session_id="a")
    assert read.exit_code == 0, await read.stderr_str()
    if command == "md5sum" and not warm:
        assert not any(op == "get_object" for op, _ in fake.requests)
    assert (await ws.shell("echo peer > /s3/f", session_id="b")).exit_code == 0
    refused = await ws.shell("echo mine > /s3/f", session_id="a")
    assert refused.exit_code == 1
    assert STALE in await refused.stderr_str()
    assert fake.buckets["b"]["f"] == b"peer\n"


@pytest.mark.asyncio
async def test_workspace_cancel_after_copy_compensates_and_keeps_abort(
    fake, workspaces
):
    ws = workspaces()
    copy = fake.copy_object

    async def cancel_after_copy(**params):
        result = await copy(**params)
        current_caller().stop.set()
        return result

    fake.copy_object = cancel_after_copy
    with pytest.raises(MirageAbortError):
        await ws.shell("mv /s3/f /s3/new")
    assert fake.buckets["b"]["f"] == SEED["f"]
    assert "new" not in fake.buckets["b"]


@pytest.mark.asyncio
async def test_incomplete_move_cleanup_keeps_primary_error_and_refreshes_cache(
    fake, workspaces
):
    ws = workspaces()
    await _run(ws, "cat /s3/f")
    fake.before("delete_object", lambda: _theirs(fake, "f"))
    fake.before("delete_object", _denied)
    code, _, err = await _run(ws, "mv /s3/f /s3/new")
    assert code == 1
    assert err == (
        f"mv: cannot remove '/s3/f': {STALE}\n"
        "mv: rollback of '/s3/new' incomplete: Permission denied; "
        "destination may remain\n"
    )
    fake.requests.clear()
    code, out, _ = await _run(ws, "cat /s3/f /s3/new")
    assert (code, out) == (0, "theirs\none\n")
    assert [name for name, _ in fake.requests].count("get_object") == 2


_WORKSPACE_RECOVERY = [
    case
    for case in json.loads(
        (
            Path(__file__).parents[3]
            / "integ/fixtures/write/move_recovery.json"
        ).read_text()
    )["cases"]
    if "workspace" in case
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case", _WORKSPACE_RECOVERY, ids=[c["name"] for c in _WORKSPACE_RECOVERY]
)
async def test_shared_workspace_move_recovery(case, fake, workspaces):
    ws = workspaces()
    fake.before(
        "delete_object",
        _denied
        if case.get("source_code") == "AccessDenied"
        else lambda: _theirs(fake, "f"),
    )
    if case.get("replacement"):
        fake.before(
            "delete_object",
            lambda: fake.buckets["b"].__setitem__("new", b"external\n"),
        )
    elif case.get("cleanup_code"):
        fake.before("delete_object", _denied)
    expected = case["workspace"]
    assert await _run(ws, expected["command"]) == (
        expected["exit"],
        expected["stdout"],
        expected["stderr"],
    )
    actual = fake.buckets["b"].get("new")
    assert actual == (
        expected["destination"].encode()
        if expected["destination"] is not None
        else None
    )
    assert fake.buckets["b"]["f"] == (
        SEED["f"] if case.get("source_code") == "AccessDenied" else b"theirs\n"
    )
