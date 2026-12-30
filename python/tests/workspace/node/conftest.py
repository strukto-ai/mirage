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

import pytest_asyncio

from mirage import Workspace
from mirage.policy.match import Outcome
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from tests.fixtures.judged_lines import (
    PROFILE,
    SEALED,
    answering,
    inline_workspace,
)


@pytest_asyncio.fixture()
async def ws():
    workspace = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles={"r": PROFILE}
    )
    await workspace.shell("mkdir -p /data/prod")
    await workspace.vfs.write("/data/prod/x.txt", b"x\n")
    await workspace.vfs.write("/data/a.txt", b"a\n")
    await workspace.vfs.write("/data/secret.txt", b"s\n")
    workspace.create_session("s", profile="r")
    yield workspace
    await workspace.close()


@pytest_asyncio.fixture()
async def sealed():
    workspace = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, profiles={"r": SEALED}
    )
    await workspace.shell("mkdir -p /data/prod")
    await workspace.vfs.write("/data/prod/x.txt", b"x\n")
    await workspace.vfs.write("/data/a.txt", b"a\n")
    workspace.create_session("s", profile="r")
    yield workspace
    await workspace.close()


@pytest_asyncio.fixture()
async def inline():
    workspace = await inline_workspace(answering([], Outcome.ALLOW))
    yield workspace
    await workspace.close()
