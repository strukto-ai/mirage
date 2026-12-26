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

from typing import Any, Unpack

from mirage.auth.types import Auth
from mirage.commands.spec.types import Argument
from mirage.tools.types import ToolOptions, ToolSource
from mirage.types import JsonValue


class Tool:
    """A workspace tool. Override execute for a host-defined command.

    Positional arguments arrive as text. Declare arguments for named inputs
    in the tool schema. A command is treated as a writer by default.
    """

    source: ToolSource | None = None
    description: str = ""
    arguments: tuple[Argument, ...] = (Argument("args", nargs="*"),)
    write: bool = True

    def __init__(self, **options: Unpack[ToolOptions]) -> None:
        self.options = options

    @property
    def auth(self) -> Auth | None:
        return self.options.get("auth")

    async def execute(self, *args: Any) -> JsonValue:
        """Return text or a JSON value for the positional arguments."""
        raise NotImplementedError
