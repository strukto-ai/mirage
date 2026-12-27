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
from dataclasses import dataclass

from mirage.types import JsonValue


@dataclass(frozen=True, slots=True)
class CodeSource:
    code: str
    yield_time_ms: int | None
    max_output_tokens: int | None


def checked_number(key: str, value: JsonValue) -> int:
    """Validate a wire integer before starting or observing a cell."""
    if type(value) is not int or not 0 <= value <= 9007199254740991:
        raise ValueError(f"{key} must be a nonnegative safe integer")
    return value


def parse_source(
    code: str,
    *,
    raw_js: bool,
    yield_time_ms: int | None,
    max_output_tokens: int | None,
) -> CodeSource:
    """Read the optional first-line directive on a Codex JavaScript module."""
    first, _, rest = code.partition("\n")
    if raw_js and first.lstrip().startswith("// @exec:"):
        try:
            options = json.loads(first.lstrip().removeprefix("// @exec:"))
        except (ValueError, RecursionError):
            raise ValueError("invalid @exec JSON") from None
        if not isinstance(options, dict) or options.keys() - {
            "yield_time_ms",
            "max_output_tokens",
        }:
            raise ValueError(
                "expected @exec options yield_time_ms or max_output_tokens"
            )
        if not rest.strip():
            raise ValueError("expected JavaScript after @exec")
        for key, value in options.items():
            if key == "yield_time_ms":
                requested = checked_number(key, value)
                yield_time_ms = (
                    requested
                    if yield_time_ms is None
                    else min(requested, checked_number(key, yield_time_ms))
                )
            elif key == "max_output_tokens" and max_output_tokens is None:
                max_output_tokens = checked_number(key, value)
            else:
                raise ValueError(f"duplicate {key}")
        code = rest
    return CodeSource(
        code,
        None
        if yield_time_ms is None
        else checked_number("yield_time_ms", yield_time_ms),
        None
        if max_output_tokens is None
        else checked_number("max_output_tokens", max_output_tokens),
    )
