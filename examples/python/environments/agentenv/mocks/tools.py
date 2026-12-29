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

import functools
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from agentenv_protocol import tool as mcp_tool
from mcp.server.fastmcp.utilities.func_metadata import FuncMetadata
from mcp.types import CallToolResult, TextContent
from mocks.errors import ToolRefusal

logger = logging.getLogger(__name__)


class TextArguments(FuncMetadata):
    """A tool's arguments, each optional text as its caller sent it, where
    FastMCP would read one that looks like JSON as what it says."""

    def pre_parse_json(self, data: dict[str, Any]) -> dict[str, Any]:
        """The arguments with the others' JSON read.

        Args:
            data (dict[str, Any]): the arguments as they came.
        """
        text = {
            field.alias or name
            for name, field in self.arg_model.model_fields.items()
            if field.annotation == (str | None)
        }
        rest = {k: v for k, v in data.items() if k not in text}
        return {**data, **super().pre_parse_json(rest)}


def tool(**listed: Any) -> Callable:
    """A tool whose refusal is the service's own answer, with nothing
    before it.

    Args:
        **listed (Any): what ``agentenv_protocol.tool`` takes.
    """

    def served(call: Callable[..., Awaitable[Any]]) -> Callable:
        @functools.wraps(call)
        async def answered(*args: Any, **kwargs: Any) -> Any:
            try:
                return await call(*args, **kwargs)
            except ToolRefusal as exc:
                logger.debug("%s refused (%s)", call.__name__, exc)
                said = TextContent(type="text", text=str(exc))
                return CallToolResult(content=[said], isError=True)

        return mcp_tool(**listed)(answered)

    return served
