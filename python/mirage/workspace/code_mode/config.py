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

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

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
