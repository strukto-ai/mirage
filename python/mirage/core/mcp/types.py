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

from typing import Literal

from mcp import types
from pydantic import BaseModel, ConfigDict


class SkillFile(BaseModel):
    """One file a skill's manifest names (SEP-2640).

    Args:
        uri (str): the file's URI, read with ``resources/read``.
        size (int | None): its byte size.
    """

    model_config = ConfigDict(extra="ignore")

    uri: str
    size: int | None = None


class Skill(BaseModel):
    """One skill ``skills/list`` answers (SEP-2640).

    Args:
        uri (str): its SKILL.md's URI.
        resources (list[SkillFile] | str): every file of the skill, or
            ``dynamic`` for a skill whose files the server does not list.
    """

    model_config = ConfigDict(extra="ignore")

    uri: str
    resources: list[SkillFile] | str = "dynamic"


class ListSkillsRequest(types.PaginatedRequest[Literal["skills/list"]]):
    """The skills extension's listing request."""

    method: Literal["skills/list"] = "skills/list"


class ListSkillsResult(types.PaginatedResult):
    """One page of ``skills/list``.

    Args:
        skills (list[Skill]): the page's skills.
    """

    skills: list[Skill] = []
