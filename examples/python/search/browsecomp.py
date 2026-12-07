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

# QUERY_TEMPLATE, GRADER_TEMPLATE, the grader's system message, decrypt and
# the seed-0 sample come from openai/simple-evals at 5e623c2b40
# (browsecomp_eval.py and sampler/chat_completion_sampler.py; MIT, see
# licenses/third_party/simple-evals.txt).

import base64
import csv
import hashlib
import io
import random
import re

import aiohttp
from openai import AsyncOpenAI
from openai.types.shared import ReasoningEffort

from .constants import DATASET

GRADER_MODEL = "gpt-6-luna"
GRADER_EFFORT: ReasoningEffort = "medium"
GRADER_SYSTEM = "You are a helpful assistant."
SEED = 0

QUERY_TEMPLATE = """
{Question}

Your response should be in the following format:
Explanation: {{your explanation for your final answer}}
Exact Answer: {{your succinct, final answer}}
Confidence: {{your confidence score between 0% and 100% for your answer}}
""".strip()

GRADER_TEMPLATE = (
    "Judge whether the following [response] to [question] is correct or not "
    "based on the precise and unambiguous [correct_answer] below.\n\n"
    "[question]: {question}\n\n"
    "[response]: {response}\n\n"
    "Your judgement must be in the format and criteria specified below:\n\n"
    "extracted_final_answer: The final exact answer extracted from the "
    "[response]. Put the extracted answer as 'None' if there is no exact, "
    "final answer to extract from the response.\n\n"
    "[correct_answer]: {correct_answer}\n\n"
    "reasoning: Explain why the extracted_final_answer is correct or "
    "incorrect based on [correct_answer], focusing only on if there are "
    "meaningful differences between [correct_answer] and the "
    "extracted_final_answer. Do not comment on any background to the "
    "problem, do not attempt to solve the problem, do not argue for any "
    "answer different than [correct_answer], focus only on whether the "
    "answers match.\n\n"
    "correct: Answer 'yes' if extracted_final_answer matches the "
    "[correct_answer] given above, or is within a small margin of error for "
    "numerical problems. Answer 'no' otherwise, i.e. if there if there is "
    "any inconsistency, ambiguity, non-equivalency, or if the extracted "
    "answer is incorrect.\n\n\n"
    "confidence: The extracted confidence score between 0|\\%| and "
    "100|\\%| from [response]. Put 100 if there is no confidence score "
    "available."
)


def prompt_for(question: str) -> str:
    """A question in BrowseComp's query format.

    Args:
        question (str): the decrypted question.
    """
    return QUERY_TEMPLATE.format(Question=question)


def decrypt(ciphertext: str, password: str) -> str:
    """XOR a base64 field with the SHA-256 of the row's canary.

    Args:
        ciphertext (str): the base64 field.
        password (str): the row's canary string.
    """
    data = base64.b64decode(ciphertext)
    digest = hashlib.sha256(password.encode()).digest()
    key = digest * (len(data) // len(digest))
    key += digest[: len(data) % len(digest)]
    return bytes(a ^ b for a, b in zip(data, key)).decode()


async def load_rows(examples: int) -> list[tuple[int, dict[str, str]]]:
    """The questions simple-evals runs for ``examples``: a sample of the
    test set drawn with ``random.Random(0)``, each with its row number.

    Args:
        examples (int): how many questions to draw.
    """
    async with aiohttp.ClientSession() as http:
        async with http.get(DATASET) as response:
            response.raise_for_status()
            text = await response.text()
    rows = list(enumerate(csv.DictReader(io.StringIO(text))))
    return random.Random(SEED).sample(rows, examples)


async def judge(
    client: AsyncOpenAI, question: str, answer: str, response: str
) -> bool:
    """Grade a response with BrowseComp's grader prompt and simple-evals'
    system message, on a current model instead of its GPT-4.1.

    Args:
        client (AsyncOpenAI): the OpenAI client.
        question (str): the decrypted question.
        answer (str): the decrypted gold answer.
        response (str): the agent's final text.
    """
    prompt = GRADER_TEMPLATE.format(
        question=question, correct_answer=answer, response=response
    )
    reply = await client.responses.create(
        model=GRADER_MODEL,
        instructions=GRADER_SYSTEM,
        input=prompt,
        reasoning={"effort": GRADER_EFFORT},
    )
    match = re.search(r"correct: (yes|no)", reply.output_text)
    return match is not None and match.group(1) == "yes"


def exact_answer(response: str) -> str:
    """The ``Exact Answer:`` line of a response, or its last line.

    Args:
        response (str): the agent's final text.
    """
    match = re.search(r"Exact Answer:\s*(.+)", response)
    if match:
        return match.group(1).strip()
    lines = response.strip().splitlines()
    return lines[-1] if lines else ""
