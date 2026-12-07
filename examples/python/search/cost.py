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

import math

from openai import AsyncOpenAI
from openai.types.responses import ResponseUsage

from .constants import CREDIT_USD, LONG_CONTEXT
from .types import Pricing, Run


def credits(verb: str, depth: str, count: int) -> int:
    """Tavily credits for a search of ``count`` queries or an extract of
    ``count`` URLs: each query costs 1, every 5 URLs cost 1, and
    ``advanced`` depth doubles either. A URL that fails costs nothing, so
    an extract counts as an upper bound.

    Args:
        verb (str): ``search`` or ``extract``.
        depth (str): the request's search or extract depth.
        count (int): the queries or URLs sent.
    """
    rate = 2 if depth == "advanced" else 1
    units = count if verb == "search" else math.ceil(count / 5)
    return rate * max(units, 1)


def request_cost(usage: ResponseUsage, pricing: Pricing) -> float:
    """What one request cost in US dollars, at the long-context prices
    when its input passes ``LONG_CONTEXT``.

    Args:
        usage (ResponseUsage): the request's usage.
        pricing (Pricing): the model's prices.
    """
    long = usage.input_tokens > LONG_CONTEXT
    price = pricing.long if long else pricing.short
    details = usage.input_tokens_details
    writes, reads = details.cache_write_tokens, details.cached_tokens
    tokens = (
        (usage.input_tokens - writes - reads) * price.input
        + writes * price.cache_write
        + reads * price.cache_read
        + usage.output_tokens * price.output
    )
    return tokens / 1e6


def run_cost(run: Run) -> float:
    """A run's model cost plus its Tavily credits at the pay-as-you-go
    rate, the judge left out.

    Args:
        run (Run): the run.
    """
    return run.model_usd + run.tavily_credits * CREDIT_USD


class TokenCounter:
    """Counts the tokens a text adds to a model's input: OpenAI's count of
    the text as one message, less its count of an empty message.

    Args:
        client (AsyncOpenAI): the OpenAI client.
        model (str): the model whose tokens to count.
    """

    def __init__(self, client: AsyncOpenAI, model: str) -> None:
        self.client = client
        self.model = model
        self.empty: int | None = None

    async def count(self, text: str) -> int:
        """The tokens ``text`` adds as a tool result.

        Args:
            text (str): the tool result.
        """
        if self.empty is None:
            self.empty = await self.message("")
        return await self.message(text) - self.empty

    async def message(self, text: str) -> int:
        """OpenAI's count of ``text`` as one input message.

        Args:
            text (str): the message.
        """
        reply = await self.client.responses.input_tokens.count(
            model=self.model, input=[{"role": "user", "content": text}]
        )
        return reply.input_tokens
