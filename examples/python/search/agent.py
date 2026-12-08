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

from openai import AsyncOpenAI
from openai.types.responses import ResponseFunctionToolCall, ResponseInputParam

from mirage.types import JsonValue

from .constants import EFFORT, LAST_TURN, MAX_OUTPUT_TOKENS
from .cost import TokenCounter, request_cost
from .types import Arm, Pricing, Run, Step


async def solve(
    client: AsyncOpenAI,
    model: str,
    pricing: Pricing | None,
    counter: TokenCounter,
    arm: Arm,
    prompt: str,
    max_turns: int,
    run: Run,
) -> str:
    """Let the model work one question through one arm's tools. Each
    request after the first sends only the new tool results and chains to
    the last response.

    Args:
        client (AsyncOpenAI): the OpenAI client.
        model (str): the agent's model.
        pricing (Pricing | None): its prices, if known.
        counter (TokenCounter): counts each tool result's tokens.
        arm (Arm): the arm's prompt, tools and executor.
        prompt (str): the question in BrowseComp's query format.
        max_turns (int): model requests allowed for this question.
        run (Run): the counters to fill.
    """
    items: ResponseInputParam = [{"role": "user", "content": prompt}]
    previous: str | None = None
    for turn in range(1, max_turns + 1):
        last = turn == max_turns
        if last and turn > 1:
            items.append({"role": "developer", "content": LAST_TURN})
        reply = await client.responses.create(
            model=model,
            instructions=arm.system,
            input=items,
            tools=arm.tools,
            tool_choice="none" if last else "auto",
            parallel_tool_calls=arm.parallel_tool_calls,
            reasoning={"effort": EFFORT},
            max_output_tokens=MAX_OUTPUT_TOKENS,
            previous_response_id=previous,
        )
        previous, items = reply.id, []
        run.turns += 1
        usage = reply.usage
        if usage is not None:
            details = usage.input_tokens_details
            run.input_tokens += usage.input_tokens
            run.cache_writes += details.cache_write_tokens
            run.cached_tokens += details.cached_tokens
            run.output_tokens += usage.output_tokens
            run.reasoning_tokens += (
                usage.output_tokens_details.reasoning_tokens
            )
            run.peak_context = max(run.peak_context, usage.input_tokens)
            run.contexts.append(usage.input_tokens)
            if pricing is not None:
                run.model_usd += request_cost(usage, pricing)
        if reply.status == "incomplete":
            incomplete = reply.incomplete_details
            reason = incomplete.reason if incomplete else None
            run.error = f"incomplete response on turn {turn}: {reason}"
            return reply.output_text
        calls = [
            item
            for item in reply.output
            if isinstance(item, ResponseFunctionToolCall)
        ]
        if not calls:
            return reply.output_text
        for call in calls:
            args: dict[str, JsonValue] = json.loads(call.arguments)
            text, is_error = await arm.call(call.name, args)
            tokens = await counter.count(text)
            run.tool_calls += 1
            run.tool_tokens += tokens
            run.steps.append(Step(turn, call.name, args, tokens, is_error))
            items.append(
                {
                    "type": "function_call_output",
                    "call_id": call.call_id,
                    "output": f"Error: {text}" if is_error else text,
                }
            )
    return ""
