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

from typing import Any, Literal, TypedDict

from pydantic import StrictBool

from mirage.auth.types import Auth


class ToolSource(TypedDict, total=False):
    """Exactly one provider and its reference. ``graphql`` is a document of
    named operations, or the endpoint whose queries and mutations each become
    one."""

    cli: str
    script: str
    functions: str
    mcp: str | dict[str, Any]
    graphql: str
    openapi: str | dict[str, Any]
    program: str


class ToolInterfaces(TypedDict, total=False):
    cli: str | StrictBool
    mcp: StrictBool
    code_mode: StrictBool


class ToolOptions(TypedDict, total=False):
    """Settings shared by the SDK tool constructors."""

    auth: Auth | None
    connection: str
    config: dict[str, Any]
    interfaces: ToolInterfaces
    machine: str
    runtime: str | None


class ToolSpec(ToolOptions):
    """The dictionary form of a live SDK registration."""

    source: ToolSource | Literal["mcp", "openapi", "graphql"]
