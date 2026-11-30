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

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.builtin.general.hostname import USAGE


@pytest.mark.asyncio
async def test_a_display_option_with_a_name_is_the_usage_block():
    with Workspace({"/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        result = await ws.shell("hostname -s box")
        assert (result.exit_code, result.stdout) == (255, b"")
        assert await result.stderr_str() == USAGE


# Setting the name, from an operand or from -F, is the refusal an
# unprivileged user gets.
@pytest.mark.asyncio
async def test_setting_the_name_is_refused_as_for_an_unprivileged_user():
    with Workspace({"/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        result = await ws.shell(
            "hostname box; echo rc=$?; hostname -F /etc/hostname; echo rc=$?"
        )
        assert (result.exit_code, result.stdout) == (0, b"rc=1\nrc=1\n")
        assert (
            await result.stderr_str()
            == "hostname: you must be root to change the host name\n" * 2
        )
