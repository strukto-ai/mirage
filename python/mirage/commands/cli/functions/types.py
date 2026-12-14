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
from dataclasses import dataclass

from mirage.types import JsonValue


@dataclass(frozen=True)
class ScriptFunction:
    """One function a script file defines, as the command it becomes.

    Args:
        name (str): the function's name in the file.
        description (str): its docstring, less the ``Args:`` section.
        input_schema (Mapping[str, JsonValue]): the JSON schema of its
            keyword arguments, read from its signature.
        awaits (bool): it is an ``async def``, so a call awaits it.
    """

    name: str
    description: str
    input_schema: Mapping[str, JsonValue]
    awaits: bool


@dataclass(frozen=True)
class FunctionsSource:
    """What a CLI is built from: a script file and the functions it
    defines.

    Args:
        source (str): the file's text, a Python program.
        functions (tuple[ScriptFunction, ...]): every public function at
            its top level, in the file's order.
    """

    source: str
    functions: tuple[ScriptFunction, ...]
