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

import json
from collections.abc import Awaitable, Callable
from datetime import timedelta
from typing import Any
from urllib.parse import urljoin

from clock import GatewayClock
from constants import WRITE_SECONDS
from mocks.errors import ToolRefusal
from wire import connected

# A call of one of the benchmark's tools: the role it is made as, the tool
# and its arguments, for what the tool answers.
CallTool = Callable[[str, str, dict[str, Any]], Awaitable[dict[str, Any]]]


class ToolGateway:
    """The env gateway's tools, called as the person whose CLI wrote, so a
    CLI's write is a tool call like any other: it sets off the tasks'
    triggers, and the role's locks hold for it.

    Args:
        clock (GatewayClock): the gateway's clock, which says where the
            gateway is.
    """

    def __init__(self, clock: GatewayClock) -> None:
        self.clock = clock

    async def __call__(
        self, user: str, tool: str, args: dict[str, Any]
    ) -> dict[str, Any]:
        """What a tool answers.

        Args:
            user (str): the agent-env role to call it as.
            tool (str): the tool.
            args (dict[str, Any]): its arguments.

        Raises:
            ToolRefusal: the tool, or the gateway, refused the call.
        """
        if self.clock.url is None:
            raise ConnectionError("the gateway has not said where it is")
        url = urljoin(self.clock.url, "/mcp")
        async with connected(
            url, user, timedelta(seconds=WRITE_SECONDS)
        ) as session:
            result = await session.call_tool(tool, args)
        text = next((p.text for p in result.content if p.type == "text"), "")
        if result.isError:
            raise ToolRefusal(text)
        return json.loads(text)
