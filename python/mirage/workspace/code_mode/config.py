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

from collections.abc import Mapping
from typing import Annotated, Any, TypedDict

from pydantic import BaseModel, ConfigDict, Field

from mirage.runtime.constants import CODE_MODE
from mirage.runtime.types import CodeMode

LimitValue = Annotated[int, Field(strict=True, gt=0, le=2**53 - 1)]


class CodeModeLimits(BaseModel):
    """Budgets shared by a program's tool calls, in counts and bytes."""

    model_config = ConfigDict(
        extra="forbid", frozen=True, hide_input_in_errors=True
    )

    max_concurrent_calls: LimitValue = 32
    max_calls: LimitValue = 256
    max_request_bytes: LimitValue = 1024**2
    max_response_bytes: LimitValue = 1024**2
    max_total_request_bytes: LimitValue = 8 * 1024**2
    max_total_response_bytes: LimitValue = 8 * 1024**2


class CodeModeLimitsPatch(BaseModel):
    """An omitted limit stays in force. Null restores the default."""

    model_config = CodeModeLimits.model_config

    max_concurrent_calls: LimitValue | None = None
    max_calls: LimitValue | None = None
    max_request_bytes: LimitValue | None = None
    max_response_bytes: LimitValue | None = None
    max_total_request_bytes: LimitValue | None = None
    max_total_response_bytes: LimitValue | None = None


class SettingsUpdate(TypedDict, total=False):
    code_mode: CodeMode | None
    code_mode_limits: CodeModeLimits | Mapping[str, int | None] | None


class WorkspaceSettingsPatch(BaseModel):
    """The settings a running or stopped workspace can change."""

    model_config = CodeModeLimits.model_config

    code_mode: CodeMode | None = None
    code_mode_limits: CodeModeLimitsPatch | None = None

    def apply(self, config: Mapping[str, Any]) -> dict[str, Any]:
        """Merge only the requested fields into the unresolved document.

        Args:
            config (Mapping[str, Any]): the current settings or saved config.
        """
        merged = dict(config)
        for key, value in self.model_dump(exclude_unset=True).items():
            if value is None:
                merged.pop(key, None)
            elif key == "code_mode_limits":
                limits = dict(merged.get(key) or {})
                for name, limit in value.items():
                    if limit is None:
                        limits.pop(name, None)
                    else:
                        limits[name] = limit
                if limits:
                    merged[key] = limits
                else:
                    merged.pop(key, None)
            else:
                merged[key] = value
        return merged


class WorkspaceSettings(BaseModel):
    """Effective Code Mode settings. This projection contains no credentials."""

    model_config = ConfigDict(
        extra="forbid",
        frozen=True,
        hide_input_in_errors=True,
        json_schema_serialization_defaults_required=True,
    )

    code_mode: CodeMode = CODE_MODE
    code_mode_limits: CodeModeLimits = Field(default_factory=CodeModeLimits)

    @classmethod
    def from_config(cls, config: Mapping[str, Any]) -> "WorkspaceSettings":
        return cls.model_validate(
            {
                key: config[key]
                for key in cls.model_fields
                if config.get(key) is not None
            }
        )
