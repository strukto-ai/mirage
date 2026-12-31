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

from mirage.context import Caller
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.mount import Mount


@pytest.mark.asyncio
async def test_a_path_is_bounded_by_the_mount_that_owns_it():
    ws = Workspace({"/data": Mount(RAMVFS(), mode=MountMode.READ)})
    try:
        caller = Caller()
        owned = boundary_for(
            ws.namespace, ws.namespace.try_mount_for("/data/f"), caller
        )
        assert (owned.prefix, owned.mode) == ("/data/", MountMode.READ)
        assert owned.policies is ws.policies
        assert owned.caller is caller
        above = boundary_for(ws.namespace, None, caller)
        assert (above.prefix, above.mode) == ("", MountMode.WRITE)
    finally:
        await ws.close()
