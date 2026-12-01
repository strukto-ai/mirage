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

from pydantic import BaseModel, ConfigDict, Field, field_validator

from mirage.utils.size import parse_limit

PAGE = 65536
INITIAL = 100


class AstGrepConfig(BaseModel):
    """Memory available to the Rust engine on this CLI installation."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    max_memory: int = Field(default=16 * 1024**2, ge=INITIAL * PAGE, le=2**32)

    @field_validator("max_memory", mode="before")
    @classmethod
    def _size(cls, value: str | int | float) -> int:
        return parse_limit(value, "max_memory")
