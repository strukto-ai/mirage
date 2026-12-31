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

from mirage.policy import (
    Policies,
    PolicyDenied,
)
from mirage.types import (
    MountMode,
    PathSpec,
)
from mirage.utils.stat_view import ident
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.dispatched import mocked_dispatcher, structure_only
from tests.fixtures.dispatched_ops import (
    DenyLocked,
    path_of,
)


@pytest.mark.asyncio
async def test_structure_fallback_still_clears_admission():
    # A path with no owning mount can still answer readdir/stat from
    # namespace structure. That synthetic answer must pass the same
    # gates as a backend one, or "no mount here" is a policy bypass.
    policies = Policies()
    policies.add(DenyLocked())
    dispatcher, _ = mocked_dispatcher(policies)
    structure_only(dispatcher)
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("readdir", path_of("/data/locked/inner"))
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("stat", path_of("/data/locked/inner"))


@pytest.mark.asyncio
async def test_structure_fallback_serves_when_no_policy_objects():
    dispatcher, _ = mocked_dispatcher(Policies())
    structure_only(dispatcher)
    result, _ = await dispatcher.dispatch(
        "readdir", path_of("/data/locked/inner")
    )
    assert result == ["/data/locked/inner/deep"]


@pytest.mark.asyncio
async def test_a_structure_answer_still_clears_the_sessions_hides(
    scoped_session,
):
    # The synthetic answer passes the session's view as well as the
    # policy chain: it is produced above every backend, so a path the
    # profile hides would otherwise be served by the one code path that
    # asks no mount anything.
    dispatcher, _ = mocked_dispatcher(Policies())
    structure_only(dispatcher)
    result, _ = await dispatcher.dispatch(
        "readdir", path_of("/data/locked/inner")
    )
    assert result == ["/data/locked/inner/deep"]
    with pytest.raises(FileNotFoundError):
        await dispatcher.dispatch("readdir", path_of("/data/locked/other"))


@pytest.mark.asyncio
async def test_a_stat_names_the_device_of_the_mount_serving_it():
    # The id a runtime reports as st_dev: one per mount, the namespace's
    # own for a directory no mount serves, and a link's is its mount's.
    ws = Workspace(
        {"/base/": RAMVFS(), "/base/inner/": RAMVFS(), "/far/deep/": RAMVFS()},
        mode=MountMode.WRITE,
    )
    await ws.shell("echo hi > /base/f.txt")
    await ws.shell("ln -s /base/inner /base/lnk")

    async def dev(path: str, **kwargs: bool) -> int | None:
        row, _ = await ws.dispatch(
            "stat", PathSpec.from_str_path(path), **kwargs
        )
        return row.dev

    assert await dev("/base/f.txt") == ident("/base/")
    assert await dev("/base") == ident("/base/")
    assert await dev("/base/inner") == ident("/base/inner/")
    assert await dev("/far") == ident("/")
    assert await dev("/base/lnk", nofollow=True) == ident("/base/")
    assert await dev("/base/lnk") == ident("/base/inner/")
    tree, _ = await ws.dispatch(
        "read_tree", PathSpec.from_str_path("/base"), nofollow=True
    )
    assert {row.dev for row in tree.values()} == {ident("/base/")}
