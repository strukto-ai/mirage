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

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, TypeAlias

import aiohttp

from mirage.types import JsonValue


@dataclass(frozen=True, slots=True)
class ApiResponse:
    """Decoded response plus the wire metadata pagination needs."""

    data: Any
    status: int
    headers: Mapping[str, str]


@dataclass(frozen=True, slots=True)
class RetryPolicy:
    """Which statuses retry and where the wait between attempts comes from.

    Args:
        statuses (frozenset[int]): response statuses worth retrying.
        max_retries (int): retries allowed after the first attempt.
        max_backoff (float): ceiling on every inter-attempt wait, whether
            the server asked for it or the exponential fallback chose it.
        delay_source (str): "header" reads Retry-After and falls back to
            exponential backoff (Graph's convention); "body" reads a JSON
            ``retry_after`` field and falls back to 1s (Discord's).
        retry_transport (bool): also retry connection-level failures and
            timeouts, which never carry a response; the wait for those is
            the exponential backoff.
        retryable (Callable[[int, str], bool] | None): a veto over a listed
            status, given the status and the body text, for an API whose
            one status means two things. Airtable answers both "slow
            down" and "monthly quota spent" with a 429, and only the
            first is worth waiting for; a vetoed response maps through
            ``error_of`` at once. None retries every listed status.
        min_delays (Mapping[int, float]): per-status floor under the wait,
            for an API that documents a penalty window: after a 429,
            Airtable refuses every request for 30 seconds, so a shorter
            backoff only spends the retries inside the window.
            ``max_backoff`` still caps the result.
    """

    statuses: frozenset[int] = frozenset()
    max_retries: int = 0
    max_backoff: float = 30.0
    delay_source: Literal["header", "body"] = "header"
    retry_transport: bool = False
    retryable: Callable[[int, str], bool] | None = None
    min_delays: Mapping[int, float] = field(default_factory=dict)


# How a >= 400 API response and its body text become the backend's own
# exception; the engine here calls it, each backend supplies one.
ErrorOf: TypeAlias = Callable[[aiohttp.ClientResponse, str], Exception]

ReadMode = Literal[
    "json", "none", "bytes", "bytes_response", "text", "location", "response"
]

# Asks a service a question that changes nothing: what the answer depends on,
# and what sends the request and reads its answer decoded or as text
# (``CommandAnswers.ask``).
AskFn: TypeAlias = Callable[
    [JsonValue, Callable[[Literal["json", "text"]], Awaitable[Any]]],
    Awaitable[Any],
]
