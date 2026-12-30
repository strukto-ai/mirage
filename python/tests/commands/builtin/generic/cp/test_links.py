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

from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


@pytest.mark.asyncio
async def test_a_link_reached_through_a_linked_directory_copies_as_a_link():
    # The table keys a link by its resolved directory, so `dl/al` stands
    # at `dir/al`; coreutils 9.7 copies the link itself.
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "cd /data && mkdir dir w && printf 'x\\n' > a.txt && "
        "ln -s ../a.txt dir/al && ln -s dir dl"
    )
    r = await ws.shell("cd /data && cp -P dl/al w/x && ls -F w")
    assert (r.exit_code, await r.materialize_stdout()) == (0, b"x@\n")


@pytest.mark.asyncio
async def test_recursive_copy_omits_hidden_links():
    ws = Workspace(
        {
            "/data": (RAMVFS(), MountMode.WRITE),
            "/other": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    await ws.shell(
        "mkdir -p /data/src/sec && echo visible > /data/src/a && "
        "ln -s a /data/src/public && ln -s /private/key /data/src/secret && "
        "ln -s /private/nested /data/src/sec/link"
    )
    ws.create_session(
        "agent",
        profile={"paths": {"hide": ["/data/src/secret", "/data/src/sec"]}},
    )
    result = await ws.shell("cp -rL /data/src /other/copy", session_id="agent")
    assert result.exit_code == 0
    assert await result.materialize_stderr() == b""
    copied = await ws.shell("ls -A /other/copy && cat /other/copy/public")
    assert await copied.materialize_stdout() == b"a\npublic\nvisible\n"
    assert not ws.namespace.is_link("/other/copy/secret")
    assert not ws.namespace.is_link("/other/copy/sec/link")
