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

from mirage.accessor.mcp import MCPAccessor
from mirage.commands.cli.mcp.call import failed, listed, shown
from mirage.commands.cli.mcp.constants import GET_PROMPT, LIST_PROMPTS
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.io.types import IOResult
from mirage.shell.bytes import encode_text, lossy_text
from mirage.types import PathSpec


def prompt_leaves() -> tuple[CommandSpec, CommandSpec]:
    """The two subcommands a server's prompts become: one lists them and
    the arguments each takes, one fills a prompt and prints it."""
    return (
        CommandSpec(
            name=LIST_PROMPTS,
            description=(
                "List the server's prompts and the arguments each takes, one "
                "JSON object a line."
            ),
        ),
        CommandSpec(
            name=GET_PROMPT,
            description="Fill one prompt and print its messages.",
            arguments=(
                Argument("NAME", help="the prompt's name"),
                Argument(
                    "--arg",
                    action="append",
                    metavar="KEY=VALUE",
                    help="one argument of the prompt; repeat for each",
                ),
            ),
            allow_abbrev=False,
        ),
    )


async def list_prompts(
    accessor: MCPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Print every prompt as one compact JSON object a line, as the
    server lists them.

    Args:
        accessor (MCPAccessor): the install's server.
        paths (list[PathSpec]): unused.
        texts (list[str]): unused; the subcommand takes no operand.
        ctx (Context): the command context.
    """
    try:
        prompts = await accessor.list_prompts()
    except Exception as error:
        return failed(LIST_PROMPTS, error)
    return listed(
        [
            prompt.model_dump(mode="json", by_alias=True, exclude_none=True)
            for prompt in prompts
        ]
    ), IOResult()


async def get_prompt(
    accessor: MCPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Fill one prompt with its ``--arg`` pairs and print each message as
    its role, a colon and its content (text as it is, a binary block as a
    one-line note).

    Args:
        accessor (MCPAccessor): the install's server.
        paths (list[PathSpec]): unused.
        texts (list[str]): the prompt's name.
        ctx (Context): the command context.
    """
    arguments: dict[str, str] = {}
    for pair in FlagView(ctx.flags, ctx.spec).as_list("arg"):
        key, sep, value = pair.partition("=")
        if not sep or not key:
            message = (
                f"{GET_PROMPT}: --arg: expected KEY=VALUE, got '{pair}'\n"
            )
            return None, IOResult(exit_code=2, stderr=encode_text(message))
        arguments[lossy_text(key)] = lossy_text(value)
    try:
        result = await accessor.get_prompt(texts[0], arguments)
    except Exception as error:
        return failed(GET_PROMPT, error)
    lines = [
        f"{message.role}: {shown(message.content)}"
        for message in result.messages
    ]
    text = "\n".join(lines)
    out = text if not text or text.endswith("\n") else text + "\n"
    return out.encode(), IOResult()
