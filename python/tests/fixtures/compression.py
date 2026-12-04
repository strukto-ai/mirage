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

from mirage import RAMVFS, MountMode, Workspace


def compression_cases(command: str):
    """Load (shell line, stdout, stderr, exit code) cases for a compressor.

    Args:
        command (str): name of the shared command fixture.
    """
    fixtures = Path(__file__).resolve().parents[3] / "integ/fixtures/commands"
    groups = json.loads((fixtures / f"{command}.json").read_text())
    return [
        pytest.param(*case, id=f"{group['name']}: {case[0]}")
        for group in groups
        for case in group["cases"]
    ]


async def check_case(line: str, stdout: str, stderr: str, code: int) -> None:
    """Run one shell line against a fresh writable RAM mount.

    Args:
        line (str): shell input.
        stdout (str): expected standard output.
        stderr (str): expected standard error.
        code (int): expected exit code.
    """
    workspace = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    try:
        result = await workspace.shell(line)
        assert await result.stdout_str() == stdout
        assert await result.stderr_str() == stderr
        assert result.exit_code == code
    finally:
        await workspace.close()
