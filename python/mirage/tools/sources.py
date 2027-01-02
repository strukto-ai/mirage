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

from typing import Unpack

from mirage.tools.base import Tool
from mirage.tools.types import ToolOptions


class CLITool(Tool):
    """A built-in or registered CLI."""

    def __init__(self, name: str, **options: Unpack[ToolOptions]) -> None:
        super().__init__(**options)
        self.source = {"cli": name}


class MCPTool(Tool):
    """An HTTP MCP server. Omit auth for public endpoints."""

    def __init__(self, url: str, **options: Unpack[ToolOptions]) -> None:
        super().__init__(**options)
        self.source = {"mcp": url}


class OpenAPITool(Tool):
    """An OpenAPI document."""

    def __init__(self, spec: str, **options: Unpack[ToolOptions]) -> None:
        super().__init__(**options)
        self.source = {"openapi": spec}


class GraphQLTool(Tool):
    """A GraphQL document of named operations, or an endpoint whose queries
    and mutations each become one."""

    def __init__(self, source: str, **options: Unpack[ToolOptions]) -> None:
        super().__init__(**options)
        self.source = {"graphql": source}
