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

from mirage.core.posix.constants import GREP
from mirage.core.posix.search import files_containing
from mirage.types import PathSpec


def _scope(vfs_path: str = "") -> PathSpec:
    virtual = f"/s/{vfs_path}".rstrip("/")
    return PathSpec(virtual=virtual, directory=virtual, vfs_path=vfs_path)


@pytest.mark.asyncio
async def test_grep_quotes_the_text_and_scope():
    run = AsyncMock(return_value=(1, b"", b""))
    await files_containing(run, "data", "it's", _scope("a b"), True)
    run.assert_awaited_once_with(
        "env LC_ALL=C grep --dereference-recursive --devices=skip -lF "
        r"""--null -e "$(printf '\377\376\n\376\377')" """
        "-i -e 'it'\\''s' -- 'data/a b'"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("root", "under", "scope", "out", "want"),
    [
        (
            "/",
            "",
            "'/'",
            b"/a.txt\0/sub/c.txt\0",
            ["/s/a.txt", "/s/sub/c.txt"],
        ),
        ("data", "sub", "'data/sub'", b"data/sub/c.txt\0", ["/s/sub/c.txt"]),
        ("/srv/data/", "", "'/srv/data'", b"/srv/data/x\0", ["/s/x"]),
        ("data", "", "'data'", b"", []),
    ],
)
async def test_files_containing_names_what_grep_lists(
    root, under, scope, out, want
):
    run = AsyncMock(return_value=(0 if out else 1, out, b""))
    hits = await files_containing(run, root, "hello", _scope(under), False)
    assert hits is not None
    assert [hit.virtual for hit in hits] == want
    run.assert_awaited_once_with(f"{GREP} -e 'hello' -- {scope}")


# Only a clean run answers: a file grep could not read (exit 2, which the
# walk then reports), a grep refusing an option (busybox exits 1 for one),
# text where names belong, output cut short, a signal, and a name outside
# the root or not UTF-8 all leave every file to be read.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        (2, b"/data/a.txt\0", b""),
        (1, b"", b"grep: unrecognized option\n"),
        (1, b"This account is not available.\n", b""),
        (0, b"/data/a.txt\0/data/b", b""),
        (143, b"/data/a.txt\0", b""),
        (0, b"/elsewhere/a\0", b""),
        (0, b"/data/\xff\0", b""),
    ],
)
async def test_files_containing_leaves_an_unclean_run_to_the_scan(answer):
    run = AsyncMock(return_value=answer)
    hits = await files_containing(run, "/data", "hello", _scope(), False)
    assert hits is None
