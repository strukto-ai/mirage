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

from mirage import CodeModeLimits, Workspace, WorkspaceSettings
from mirage.config import WorkspaceConfig


@pytest.mark.asyncio
async def test_settings_merge_reset_notify_and_snapshot() -> None:
    source = WorkspaceConfig.model_validate(
        {
            "mounts": {},
            "code_mode": "claude_code",
            "code_mode_limits": {"max_calls": 8, "max_request_bytes": 200},
        }
    )
    ws = Workspace(**source.to_workspace_kwargs())
    try:
        notices: list[int] = []
        ws.on_tools_changed(
            lambda: notices.append(ws.code_mode_limits.max_calls)
        )
        assert ws.code_mode == "claude_code"
        assert ws.code_mode_limits.max_calls == 8
        assert ws.code_mode_limits.max_total_request_bytes == 8388608
        changed = await ws.update_settings(
            code_mode=None,
            code_mode_limits={"max_calls": None, "max_concurrent_calls": 5},
        )
        assert changed == WorkspaceSettings(
            code_mode_limits=CodeModeLimits(
                max_request_bytes=200, max_concurrent_calls=5
            )
        )
        assert notices == [256]
        assert await ws.update_settings() == changed
        with pytest.raises(ValueError):
            await ws.update_settings(
                code_mode="claude_code", code_mode_limits={"bad": 12}
            )
        assert await ws.get_settings() == changed
        assert notices == [256]
        copied = await ws.copy()
        try:
            assert await copied.get_settings() == changed
            assert (
                await copied.update_settings(code_mode_limits=None)
                == WorkspaceSettings()
            )
            assert await ws.get_settings() == changed
        finally:
            await copied.close()
    finally:
        await ws.close()
    with pytest.raises(RuntimeError, match="closed"):
        await ws.update_settings(code_mode_limits=None)


@pytest.mark.parametrize("bad", [0, -1, True, "12", 1.5, 2**53, None])
def test_rejects_non_positive_or_unsafe_counts(bad):
    with pytest.raises(ValueError):
        WorkspaceConfig.model_validate(
            {"mounts": {}, "code_mode_limits": {"max_calls": bad}}
        )
