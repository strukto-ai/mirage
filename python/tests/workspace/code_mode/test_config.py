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

from mirage import CodeModeLimits, Workspace
from mirage.config import WorkspaceConfig


@pytest.mark.asyncio
async def test_config_and_snapshot_preserve_code_mode_limits() -> None:
    source = WorkspaceConfig.model_validate(
        {
            "mounts": {},
            "code_mode": "claude_code",
            "code_mode_limits": {"max_calls": 8, "max_request_bytes": 200},
        }
    )
    ws = Workspace(**source.to_workspace_kwargs())
    try:
        expected = CodeModeLimits(max_calls=8, max_request_bytes=200)
        assert ws.code_mode == "claude_code"
        assert ws.code_mode_limits == expected
        assert ws.code_mode_limits.max_total_request_bytes == 8388608
        assert (await ws.session("agent")).code_mode_limits == expected
        copied = await ws.copy()
        try:
            assert copied.code_mode == "claude_code"
            assert copied.code_mode_limits == expected
        finally:
            await copied.close()
    finally:
        await ws.close()


def test_constructor_rejects_invalid_code_mode_and_unknown_limits() -> None:
    with pytest.raises(ValueError, match="code_mode"):
        Workspace({}, code_mode="other")
    with pytest.raises(ValueError, match="unknown"):
        Workspace({}, code_mode_limits={"unknown": 10})


@pytest.mark.parametrize("bad", [0, -1, True, "12", 1.5, 2**53, None])
def test_rejects_non_positive_or_unsafe_counts(bad):
    with pytest.raises(ValueError):
        WorkspaceConfig.model_validate(
            {"mounts": {}, "code_mode_limits": {"max_calls": bad}}
        )
    with pytest.raises(ValueError):
        Workspace({}, code_mode_limits={"max_calls": bad})
