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


from dataclasses import dataclass, field

from mirage.types import JsonValue


@dataclass(frozen=True)
class ConnectionProvider:
    """The credential and public settings each consumer may use.

    A missing mount means the provider supports tools only. An empty tuple
    means a mount needs no settings besides the connection.
    """

    credential: str
    cli: str | None = None
    mount: tuple[str, ...] | None = None
    tool: tuple[str, ...] = ()
    endpoints: tuple[str, ...] = ()


@dataclass(frozen=True)
class Connection:
    """Credentials a trusted host supplies to matching tools and mounts."""

    type: str
    fields: dict[str, JsonValue] = field(repr=False)
