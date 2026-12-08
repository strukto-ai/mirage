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

from openai.types.shared import ReasoningEffort

from mirage.commands.cli.builtin.tvly import TVLY
from mirage.types import JsonValue

from .types import Price, Pricing

DATASET = (
    "https://openaipublic.blob.core.windows.net/simple-evals/"
    "browse_comp_test_set.csv"
)
TAVILY_MCP = "https://mcp.tavily.com/mcp/"
MCP_TOOLS = ("tavily_search", "tavily_extract")
SHELL_TOOLS = ("shell",)
TVLY_VERBS = ("search", "extract")
MODEL = "gpt-6-luna"
EFFORT: ReasoningEffort = "max"
MAX_OUTPUT_TOKENS = 64_000
NETWORK: dict[str, list[str]] = {"allowed_domains": ["api.tavily.com"]}
WORKSPACE = "/workspace"
TMP = "/tmp"
ENV = {"HOME": WORKSPACE}
PROFILE = "search"
PROFILES: dict[str, dict[str, JsonValue]] = {
    PROFILE: {
        "cwd": WORKSPACE,
        "commands": {
            "tvly": {
                "*": "allow",
                **{
                    verb.name: "deny"
                    for verb in TVLY.spec.subcommands
                    if verb.name not in TVLY_VERBS
                },
            }
        },
    }
}
CREDIT_USD = 0.008
LONG_CONTEXT = 272_000
PRICES = {
    "gpt-6-luna": Pricing(
        Price(0.10, 0.125, 0.01, 0.50), Price(0.20, 0.25, 0.02, 0.75)
    ),
    "gpt-6.1-terra": Pricing(
        Price(1.00, 1.25, 0.05, 5.00), Price(2.00, 2.50, 0.10, 7.50)
    ),
    "gpt-6.2-sol": Pricing(
        Price(2.00, 2.50, 0.10, 10.00), Price(4.00, 5.00, 0.20, 15.00)
    ),
    "gpt-6.2-astra": Pricing(
        Price(8.00, 10.00, 0.40, 40.00), Price(16.00, 20.00, 0.80, 60.00)
    ),
}

CLI_SYSTEM = f"""You research questions in a virtual terminal, through the \
shell tool. Its tvly command is your only way to the web:

  tvly search "query" ["query" ...] [--max-results N] [--include-domains a.org,b.com]
  tvly extract URL [URL ...] [--query "what to look for"]

A search takes up to 5 queries and --max-results up to 20; tvly --help, \
tvly search --help and tvly extract --help list every option.

How to work:
- Fan out: send independent queries together, in one command or several tvly \
commands joined with & and wait.
- Read in batches: read several pages at once, and pass --query to get only \
the passages you need.

It starts in {WORKSPACE}, which is also HOME, and files there last for the \
whole task."""

MCP_SYSTEM = """You research questions with Tavily's tools, tavily_search \
and tavily_extract. They are your only way to the web.

How to work:
- Fan out: send independent queries together, in several tool calls in one \
turn.
- Read in batches: read several pages at once, and pass query to get only the \
passages you need."""

JINA_TOOLS = ("search_web", "read_url")
JINA_MCP = f"https://mcp.jina.ai/v1?include_tools={','.join(JINA_TOOLS)}"
JINA_NETWORK: dict[str, list[str]] = {"allowed_domains": ["mcp.jina.ai"]}

JINA_CLI_SYSTEM = f"""You research questions in a virtual terminal, through \
the shell tool. Its jina command is your only way to the web:

  jina search-web --query "q1" [--query "q2" ...] [--num N] [--tbs qdr:y]
  jina read-url --url URL [--url URL2 ...] [--question "what to find"] [--topk N]

Repeat --query or --url to send up to 5 in one command; jina search-web \
--help and jina read-url --help list every option.

How to work:
- Fan out: send independent queries together, in one command or several jina \
commands joined with & and wait.
- Read in batches: read several pages at once, and pass --question to get \
only the passages you need.

It starts in {WORKSPACE}, which is also HOME, and files there last for the \
whole task."""

JINA_MCP_SYSTEM = """You research questions with Jina's tools, search_web \
and read_url. They are your only way to the web.

How to work:
- Fan out: send independent queries together, in one call or several tool \
calls in one turn.
- Read in batches: read several pages at once, and pass question to get only \
the passages you need."""

JINA_MCP_ONE_CALL_SYSTEM = """You research questions with Jina's tools, \
search_web and read_url. They are your only way to the web. Each turn takes \
one tool call, and its query or url can list up to 5.

How to work:
- Fan out: send independent queries together, up to 5 in one search_web call.
- Read in batches: read several pages at once, up to 5 in one read_url call, \
and pass question to get only the passages you need."""

LAST_TURN = (
    "This is your last turn: no more tool calls. Give your final answer "
    "now, in the format the question asks for."
)
