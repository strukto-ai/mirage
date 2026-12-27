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

from unittest.mock import AsyncMock

import pytest

from mirage.core.posix.fs.checksum import checksum

SHA256 = "a" * 64


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("algorithm", "tool", "digest"),
    [
        ("md5", "md5sum", "0" * 32),
        ("sha1", "sha1sum", "1" * 40),
        ("sha224", "sha224sum", "2" * 56),
        ("sha256", "sha256sum", SHA256),
        ("sha384", "sha384sum", "3" * 96),
        ("sha512", "sha512sum", "5" * 128),
    ],
)
async def test_the_digest_is_what_the_hosts_sum_prints(
    algorithm, tool, digest
):
    run = AsyncMock(return_value=(0, f"{digest}  -\n".encode(), b""))
    assert await checksum(run, "data/a b.txt", algorithm) == digest
    run.assert_awaited_once_with(f"{tool} < 'data/a b.txt'")


@pytest.mark.asyncio
async def test_an_algorithm_with_no_tool_is_read_without_a_command():
    run = AsyncMock()
    assert await checksum(run, "x", "blake2b") is None
    run.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        (1, b"", b"sha256sum: -: Is a directory\n"),
        (1, b"", b"sh: data/x: No such file or directory\n"),
        (0, f"{SHA256}  -\n".encode(), b"warning\n"),
        (0, f"{SHA256} *-\n".encode(), b""),
        (0, f"{SHA256}  -".encode(), b""),
        (0, f"{SHA256[:-1]}  -\n".encode(), b""),
        (0, f"{SHA256[:-1]}G  -\n".encode(), b""),
        (0, f"{SHA256.upper()}  -\n".encode(), b""),
        (143, f"{SHA256}  -\n".encode(), b""),
    ],
)
async def test_anything_but_one_digest_leaves_the_read(answer):
    run = AsyncMock(return_value=answer)
    assert await checksum(run, "x", "sha256") is None
