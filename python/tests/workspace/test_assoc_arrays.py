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

import json
from pathlib import Path

import pytest

from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

FIXTURE = (
    Path(__file__).resolve().parents[3]
    / "integ/fixtures/shell/declarations.json"
)
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", CASES, ids=lambda case: case["id"])
async def test_assoc_case(case):
    ws = Workspace({"data": RAMVFS()})
    try:
        result = await ws.shell(case["command"])
        assert await result.stdout_str() == case["stdout"]
        assert await result.stderr_str(errors="strict") == case["stderr"]
        assert result.exit_code == case["exit"]
    finally:
        await ws.close()
