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
from typing import Any, NotRequired, TypedDict

from mirage.policy.types import Occurrence


@dataclass(frozen=True, slots=True)
class FunctionSite:
    """Where a function was defined, for the source it was defined as.

    The body is parsed again from that source at every call, so its own
    rows and offsets start at zero; the site puts them back where the
    definition stood. A site whose source no longer matches the table (a
    checkout, a stored session) is not the function's.

    Args:
        source (str): the definition the site was recorded for.
        mark (tuple[int, int]): the parse and row the body reads aliases
            at, as an alias mark.
        origin (Occurrence | None): the definition's place on its line,
            which the body's approvals stand under; None outside a line.
        aliases (Mapping[str, str] | None): the aliases the body runs,
            as its definition saw them (``alias_view``); None to read
            them as they are when it runs.
        name (str): what the body's diagnostics name as their source:
            the file it was sourced from, else ``environment``.
        row (int): the row the definition starts on as its text was
            typed, which the body's ``$LINENO`` counts from.
        lines (tuple[tuple[int, int] | None, ...] | None): for a
            definition inside a body bash prints again (``$( )``), the
            line each node of the body is numbered by and ends on, in
            order, from the definition's own (``site_lines``); None for
            the rows as typed.
    """

    source: str
    mark: tuple[int, int]
    origin: Occurrence | None
    aliases: Mapping[str, str] | None = None
    name: str = "environment"
    row: int = 0
    lines: tuple[tuple[int, int] | None, ...] | None = None


class RuleJSON(TypedDict):
    reason: str
    decision: NotRequired[str]
    paths: list[str]
    at: NotRequired[str]
    mount: NotRequired[str]
    commands: NotRequired[list[str]]


class TreeJSON(TypedDict):
    mount: str
    commands: dict[str, Any]
    inline: NotRequired[bool]


class ScriptJSON(TypedDict):
    profile: str
    language: str
    source: str
    runtime: str
    config: NotRequired[dict[str, Any]]
    env: NotRequired[dict[str, str | dict[str, Any]]]


class DecisionJSON(TypedDict):
    id: str
    session_id: str
    command: str
    argv: list[str]
    cwd: str
    paths: list[str]
    reason: str
    rule: RuleJSON
    outcome: str | None
    scope: str
    note: str
