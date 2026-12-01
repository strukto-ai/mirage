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

from enum import Enum
from typing import Any

from pydantic import BaseModel, ConfigDict, field_validator

from mirage.cache.staged.constants import STAGED_LIMIT
from mirage.utils.size import parse_limit


class CacheType(str, Enum):
    RAM = "ram"
    REDIS = "redis"


class CacheConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: CacheType = CacheType.RAM
    limit: str | int = "32MB"
    max_drain_bytes: int | None = None
    # The bytes the units of the workspace may hold at once on its
    # ``write: staged`` mounts, outside the read cache's ``limit``.
    staged_limit: str | int = STAGED_LIMIT

    @field_validator("type")
    @classmethod
    def _v_type(cls, v: CacheType) -> CacheType:
        built = cls.model_fields["type"].default
        if v != built:
            raise ValueError(
                f"{cls.__name__} builds a {built.value!r} cache, "
                f"not {v.value!r}; the class picks the store"
            )
        return v

    @field_validator("limit", mode="before")
    @classmethod
    def _v_limit(cls, v: Any) -> Any:
        parse_limit(v, "limit")
        return v

    @field_validator("staged_limit", mode="before")
    @classmethod
    def _v_staged_limit(cls, v: Any) -> Any:
        parse_limit(v, "staged_limit")
        return v


class RedisCacheConfig(CacheConfig):
    type: CacheType = CacheType.REDIS
    limit: str | int = "512MB"
    url: str = "redis://localhost:6379/0"
    # None scopes the keys to the workspace; a prefix shares them with
    # every workspace that names it.
    key_prefix: str | None = None
