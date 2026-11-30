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

from collections.abc import AsyncIterator, Callable

import pytest
import pytest_asyncio

from mirage import Mount, MountMode, Workspace, WritePolicy
from mirage.cache.file.config import CacheConfig
from mirage.types import ReadPolicy, ReadSpec
from mirage.vfs.s3 import S3VFS, S3Config
from tests.e2e.s3_mock import (
    MultiBucketS3Client,
    MultiBucketSession,
    patch_s3_session,
)

STALE = "changed since it was read; read it again before writing"
SEED = {"f": b"one\n", "g": b"gee\n"}


@pytest.fixture
def fake():
    session = MultiBucketSession({"b": dict(SEED)})
    with patch_s3_session(session):
        yield session._client


@pytest_asyncio.fixture
async def workspaces(fake) -> AsyncIterator[Callable[..., Workspace]]:
    built: list[Workspace] = []

    def make(
        cache: CacheConfig | None = None, read: ReadSpec | None = None
    ) -> Workspace:
        ws = Workspace(
            {
                "/s3": Mount(
                    S3VFS(S3Config(bucket="b", region="us-east-1")),
                    mode=MountMode.WRITE,
                    write=WritePolicy.STAGED,
                    read=read,
                )
            },
            mode=MountMode.WRITE,
            cache=cache,
        )
        built.append(ws)
        return ws

    yield make
    for ws in built:
        await ws.close()


async def _run(ws: Workspace, line: str) -> tuple[int, str, str]:
    r = await ws.shell(line)
    return r.exit_code, await r.stdout_str(), await r.stderr_str()


def _theirs(fake: MultiBucketS3Client, key: str = "f") -> None:
    fake.buckets["b"][key] = b"theirs\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("cache", [None, CacheConfig()], ids=["bare", "cache"])
async def test_a_write_over_a_change_since_its_read_lands_nothing(
    fake, workspaces, cache
):
    ws = workspaces(cache)
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    _theirs(fake)
    assert await _run(ws, "echo mine > /s3/f") == (
        1,
        "",
        f"bash: line 1: /s3/f: {STALE}\n",
    )
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
async def test_one_moved_file_keeps_its_whole_unit_from_landing(
    fake, workspaces
):
    ws = workspaces()
    assert (await _run(ws, "cat /s3/f /s3/g"))[0] == 0
    _theirs(fake)
    code, _, err = await _run(
        ws, "echo mine | tee /s3/g /s3/new /s3/f > /dev/null"
    )
    assert (code, STALE in err) == (1, True)
    assert fake.buckets["b"]["f"] == b"theirs\n"
    assert fake.buckets["b"]["g"] == b"gee\n"
    assert "new" not in fake.buckets["b"]


@pytest.mark.asyncio
async def test_a_file_the_session_never_read_is_overwritten(fake, workspaces):
    ws = workspaces()
    _theirs(fake)
    assert await _run(ws, "echo mine > /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_file_the_session_found_missing_must_still_be_missing(
    fake, workspaces
):
    ws = workspaces()
    assert (await _run(ws, "cat /s3/new"))[0] == 1
    _theirs(fake, "new")
    code, _, err = await _run(ws, "echo mine > /s3/new")
    assert (code, STALE in err) == (1, True)
    assert fake.buckets["b"]["new"] == b"theirs\n"


@pytest.mark.asyncio
async def test_reading_the_file_again_lets_the_write_land(fake, workspaces):
    ws = workspaces()
    assert (await _run(ws, "cat /s3/f"))[0] == 0
    _theirs(fake)
    assert await _run(ws, "cat /s3/f") == (0, "theirs\n", "")
    assert await _run(ws, "sed -i s/theirs/mine/ /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_refused_landing_drops_the_cached_copy(fake, workspaces):
    """The cache serves without revalidating here, so only the refusal's
    own drop lets the next read see the newer file; the refusal keeps the
    version it lost on, so a retry without a read is refused again."""
    ws = workspaces(
        CacheConfig(), ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600)
    )
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    _theirs(fake)
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    assert (await _run(ws, "echo mine > /s3/f"))[0] == 1
    assert (await _run(ws, "echo mine > /s3/f"))[0] == 1
    assert await _run(ws, "cat /s3/f") == (0, "theirs\n", "")
    assert await _run(ws, "echo mine > /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_unit_appending_lands_after_what_the_store_has_by_then(
    fake, workspaces
):
    # An append depends on no version: the bytes it adds land after what
    # the store holds when the unit ends.
    ws = workspaces()
    assert (await _run(ws, "cat /s3/f"))[0] == 0
    _theirs(fake)
    assert await _run(ws, "echo more >> /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"theirs\nmore\n"


@pytest.mark.asyncio
async def test_a_batch_write_call_lands_whole_or_not_at_all(fake, workspaces):
    # One call is one unit: a file that moved since the session read it
    # fails every file of the call, and none lands.
    ws = workspaces()
    assert await ws.vfs.read("/s3/f") == b"one\n"
    _theirs(fake)
    outcomes = await ws.vfs.batch_write(
        [("/s3/g", b"mine\n"), ("/s3/f", b"mine\n")]
    )
    assert [type(o).__name__ for o in outcomes] == ["StaleWriteError"] * 2
    assert fake.buckets["b"]["g"] == b"gee\n"
    assert fake.buckets["b"]["f"] == b"theirs\n"
    assert await ws.vfs.read("/s3/f") == b"theirs\n"
    assert await ws.vfs.batch_write([("/s3/f", b"mine\n")]) == [None]
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_write_past_the_staged_limit_is_edquot(fake, workspaces):
    # Writes up to the limit are held and land; the one past it fails as
    # a write past a quota does.
    ws = workspaces(CacheConfig(limit=0, staged_limit=8))
    code, _, err = await _run(
        ws, "printf 1234 | tee /s3/a > /dev/null; printf 123456789 > /s3/b"
    )
    assert code == 1
    assert err == "bash: line 1: /s3/b: Disk quota exceeded\n"
    assert fake.buckets["b"]["a"] == b"1234"
    assert "b" not in fake.buckets["b"]
