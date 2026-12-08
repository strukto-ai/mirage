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

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from openai.types.responses import FunctionToolParam

from mirage.types import JsonValue


@dataclass(frozen=True)
class Price:
    """US dollars per million tokens of one model at one context length.

    Args:
        input (float): uncached input.
        cache_write (float): input written to the 30-minute cache.
        cache_read (float): input read from the cache.
        output (float): output, reasoning included.
    """

    input: float
    cache_write: float
    cache_read: float
    output: float


@dataclass(frozen=True)
class Pricing:
    """A model's prices for short and long requests.

    Args:
        short (Price): a request of at most ``LONG_CONTEXT`` input tokens.
        long (Price): a longer one.
    """

    short: Price
    long: Price


@dataclass
class Step:
    turn: int
    tool: str
    input: dict[str, JsonValue]
    tokens: int
    error: bool


@dataclass
class CodeCall:
    turn: int
    tool: str
    input: dict[str, JsonValue]
    chars: int
    error: bool


@dataclass
class Run:
    index: int
    topic: str
    arm: str
    turns: int = 0
    tool_calls: int = 0
    tavily_credits: int = 0
    tool_tokens: int = 0
    input_tokens: int = 0
    cache_writes: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0
    peak_context: int = 0
    model_usd: float = 0.0
    seconds: float = 0.0
    answer: str = ""
    correct: bool = False
    error: str = ""
    contexts: list[int] = field(default_factory=list)
    steps: list[Step] = field(default_factory=list)
    code_calls: list[CodeCall] = field(default_factory=list)


@dataclass
class Arm:
    system: str
    tools: list[FunctionToolParam]
    call: Callable[[str, dict[str, JsonValue]], Awaitable[tuple[str, bool]]]
    parallel_tool_calls: bool = True
