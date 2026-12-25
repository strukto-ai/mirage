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

from mirage.accessor.notion import NotionAccessor
from mirage.commands.cli.builtin.ntn.serde import serde_message
from mirage.commands.cli.builtin.ntn.util import (
    compact_json,
    first_text,
    notion_transport,
    rust_debug,
)
from mirage.commands.cli.constants import CLAP_EXIT
from mirage.commands.cli.refusal import clap_option, clap_usage
from mirage.commands.cli.walk import node_help
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.notion.client import notion_request
from mirage.core.render.json import compact_json_text
from mirage.io.memory import check_memory
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.shell.bytes import encode_text
from mirage.types import JsonValue, PathSpec

# Every byte below is probed against ntn 0.21.9. The exit codes are not
# one family: a body that arrived malformed is 1, while a line the CLI
# refuses to interpret at all is 5, and neither is argparse's 2.
BAD_DATA = "error: Invalid JSON from --data\n"
BAD_STDIN = "error: Invalid JSON from stdin\n"
EMPTY_DATA = (
    "error: --data requires a valid JSON value.\n"
    '  hint: Pass a JSON string such as `--data \'{"foo":"bar"}\'`, a file '
    "such as `--data @body.json`, or stdin with `--data @-`.\n"
)
INLINE_LEAD = "error: Failed to parse inline request input: "
INLINE_HINT = (
    "  hint: Use `Header:Value`, `name==value`, `path=value`, or "
    "`path:=json`.\n"
)
CONFLICT_LEAD = "error: Request body can come from only one source, but got: "
CONFLICT_HINT = (
    "  hint: Use only one of: stdin JSON, `--data`, or "
    "`path=value` / `path:=json` inputs.\n"
)
STDIN_SOURCE = "stdin JSON"
DATA_SOURCE = "--data"
INLINE_SOURCE = "inline body inputs"
BAD_BODY_EXIT = 1
REFUSAL_EXIT = 5
EMPTY_METHOD = (
    "error: Invalid HTTP method ``.\n  hint: Use a standard method such as "
    "GET, POST, PATCH, PUT, or DELETE.\n"
)

# DELETE is here because `DELETE /v1/blocks/{id}` is the only delete verb the
# public API has, so without it the one way to remove anything is unreachable
# from this CLI. It takes no body, which is why it is reached through `-X`
# rather than by a body source inferring it.
METHODS = frozenset({"GET", "POST", "PATCH", "PUT", "DELETE"})

# What one null an index pads an array with costs in the body sent: `null,`.
NULL_BYTES = len("null,")


@dataclass
class Padding:
    """The nulls one line's indexes have padded its body with so far.

    Every padding is checked together with the ones before it, since each
    alone fitting the room left says nothing of all of them together.
    Mirrors TypeScript's ``Padding``.

    Args:
        nulls (int): how many there are.
    """

    nulls: int = 0


class InlineRefusal(Exception):
    """One inline input the CLI could not interpret.

    Args:
        detail (str): the clause upstream puts after its fixed lead,
            already rendered.
    """

    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail


def assign(
    body: dict[str, JsonValue],
    path: str,
    value: JsonValue,
    padding: Padding,
) -> None:
    """Set a bracket path (`a[b][0][c]`) inside a request body.

    Args:
        body (dict[str, JsonValue]): the body being built.
        path (str): the assignment's left-hand side.
        value (JsonValue): the value to store at it.
        padding (Padding): the nulls the body is padded with so far.
    """
    head, _, tail = path.partition("[")
    keys = [head]
    for chunk in tail.split("[") if tail else []:
        keys.append(chunk.rstrip("]"))
    cursor: JsonValue = body
    for index, key in enumerate(keys[:-1]):
        step = keys[index + 1]
        numbered = step.isascii() and step.isdigit()
        blank: JsonValue = [] if step == "" or numbered else {}
        cursor = descend(cursor, key, blank, padding)
    place(cursor, keys[-1], value, padding)


def _json_kind(value: JsonValue) -> str:
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    return "null" if value is None else "object"


def _slot(
    cursor: JsonValue, key: str
) -> list[JsonValue] | dict[str, JsonValue]:
    """Check that one bracket step can go into a container, as upstream does.

    `[]` reaches the end of an array, `[3]` an index of one and any other
    key a key of an object, and stepping into the wrong kind of value is
    refused with upstream's words, the value shown as compact JSON. Only
    ASCII digits make an index (`[01]` is 1); ntn reads `[١]` and `[+1]`
    as keys.

    Args:
        cursor (JsonValue): the container the step goes into.
        key (str): the step's key, empty for the end.

    Returns:
        list[JsonValue] | dict[str, JsonValue]: the container.
    """
    numbered = key.isascii() and key.isdigit()
    access = "end" if key == "" else "index" if numbered else "key"
    if access == "key" and isinstance(cursor, dict):
        return cursor
    if access != "key" and isinstance(cursor, list):
        return cursor
    shown = compact_json_text(cursor)
    wanted = "object" if access == "key" else "array"
    raise InlineRefusal(
        f"attempted to access {access} of non-{wanted} "
        f"({_json_kind(cursor)}): {shown}"
    )


def _store(
    container: list[JsonValue] | dict[str, JsonValue],
    key: str,
    value: JsonValue,
    padding: Padding,
) -> None:
    """Store one value at a key, the end, or an index of a container.

    An index past the end pads the array with nulls first, as upstream
    does. Every slot it makes, with every one the line made before, is
    counted as the ``null,`` the body will carry against the workspace's
    memory budget before any is made, so neither one short word
    (``rows[100000000]=x``) nor many (``a[2000000]=x b[2000000]=x``) can
    build what the workspace has no room for.

    Args:
        container (list[JsonValue] | dict[str, JsonValue]): where it goes.
        key (str): the key, empty for the end, or an index.
        value (JsonValue): the value.
        padding (Padding): the nulls the body is padded with so far.

    Raises:
        MemoryExhausted: the padding does not fit.
    """
    if isinstance(container, dict):
        container[key] = value
    elif key == "":
        container.append(value)
    else:
        index = int(key)
        added = max(index + 1 - len(container), 0)
        check_memory(NULL_BYTES * (padding.nulls + added))
        container.extend([None] * added)
        padding.nulls += added
        container[index] = value


def descend(
    cursor: JsonValue, key: str, blank: JsonValue, padding: Padding
) -> JsonValue:
    """Walk one level into a body being built, creating the container.

    A step onto nothing or onto a null creates `blank` there, and an
    index past the end pads the array with nulls first, as upstream does.

    Args:
        cursor (JsonValue): the container to step into.
        key (str): the key or index at this level.
        blank (JsonValue): the container to create when absent.
        padding (Padding): the nulls the body is padded with so far.

    Returns:
        JsonValue: the container one level down.
    """
    container = _slot(cursor, key)
    if isinstance(container, dict):
        if container.get(key) is None:
            container[key] = blank
        return container[key]
    if key != "" and int(key) < len(container):
        if container[int(key)] is None:
            container[int(key)] = blank
        return container[int(key)]
    _store(container, key, blank, padding)
    return container[-1]


def place(
    cursor: JsonValue, key: str, value: JsonValue, padding: Padding
) -> None:
    """Store the leaf value of a bracket path.

    Args:
        cursor (JsonValue): the container to store into.
        key (str): the key or index to store at.
        value (JsonValue): the value.
        padding (Padding): the nulls the body is padded with so far.
    """
    _store(_slot(cursor, key), key, value, padding)


def classify(
    token: str,
    body: dict[str, JsonValue],
    params: dict[str, str],
    headers: dict[str, str],
    padding: Padding,
) -> None:
    """Sort one inline input into the body, query, or headers.

    Precedence is the upstream CLI's, and it is order-sensitive:
    ``path:=json`` beats ``name==value`` beats ``Header:Value`` beats
    ``path=value``, so a value containing one separator cannot be
    reclassified by another appearing later in it.

    Args:
        token (str): the raw argument.
        body (dict[str, JsonValue]): body accumulator.
        params (dict[str, str]): query accumulator.
        headers (dict[str, str]): header accumulator.
        padding (Padding): the nulls the body is padded with so far.
    """
    if ":=" in token:
        name, _, raw = token.partition(":=")
        # serde decides, not python's json: the two disagree about what
        # is valid (`NaN` parses here and not there) and never agree on
        # the wording, and this message is compared byte for byte.
        message = serde_message(raw)
        if message is not None:
            raise InlineRefusal(
                f"invalid JSON value in {rust_debug(token)}: {message}"
            )
        assign(body, name, json.loads(raw), padding)
        return
    if "==" in token:
        name, _, raw = token.partition("==")
        params[name] = raw
        return
    if ":" in token and "=" not in token.split(":", 1)[0]:
        name, _, raw = token.partition(":")
        headers[name] = raw
        return
    if "=" in token:
        name, _, raw = token.partition("=")
        assign(body, name, raw, padding)
        return
    raise InlineRefusal(f"unexpected input: {rust_debug(token)}")


def refusal(stderr: str, code: int) -> tuple[None, IOResult]:
    """One of upstream's own refusals, rendered.

    Args:
        stderr (str): the complete message, newline included.
        code (int): the exit status upstream pairs with it.
    """
    return None, IOResult(stderr=encode_text(stderr), exit_code=code)


def api_usage(ctx: Context, fl: FlagView, has_path: bool) -> str | None:
    spec = ctx.spec
    if spec is None:
        return None
    prog = f"{ctx.cli_name or 'ntn'} api"
    used: list[str] = []
    for name, _ in fl.occurrences("method", "data", "help", "notion_version"):
        dest = "--" + name.replace("_", "-")
        if dest in used:
            arg = next(opt for opt in spec.arguments if dest in opt.names)
            error = f"the argument '{clap_option(arg)}' cannot be used multiple times"
            usage = clap_usage(prog, spec)
            break
        used.append(dest)
    else:
        if has_path or used == ["--help"]:
            return None
        if not used:
            return node_help(prog, spec, spec.usage_style)
        error = "the following required arguments were not provided:\n  <PATH>"
        usage = clap_usage(prog, spec, used, operands=1)
    return f"error: {error}\n\n{usage}\n\nFor more information, try 'help'.\n"


async def api(
    accessor: NotionAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    invalid = api_usage(ctx, fl, bool(texts))
    if invalid is not None:
        return refusal(invalid, CLAP_EXIT)
    # clap reserves these words anywhere before the operand separator.
    literal = (
        len(ctx.argv) - ctx.argv.index("--") - 1 if "--" in ctx.argv else 0
    )
    for i in range(len(texts) - literal):
        if texts[i] == "ls" or (
            texts[i] == "help" and texts[i + 1 : i + 2] == ["ls"]
        ):
            return refusal(
                "error: ntn api ls requires the live OpenAPI index, "
                "unavailable in Mirage\n",
                CLAP_EXIT,
            )
        if texts[i] == "help" and ctx.spec is not None:
            help_text = node_help(
                f"{ctx.cli_name or 'ntn'} api", ctx.spec, ctx.spec.usage_style
            )
            return help_text.encode(), IOResult()
    if fl.as_bool("help") and ctx.spec is not None:
        if texts:
            return refusal(
                "error: endpoint help requires the live OpenAPI index, "
                "unavailable in Mirage\n",
                CLAP_EXIT,
            )
        # ntn 0.21.9 omits the installed name only for the help flag.
        return node_help(
            "api", ctx.spec, ctx.spec.usage_style
        ).encode(), IOResult()
    path = first_text(texts, "api path")

    # Upstream validates the three body sources in this order and only
    # then complains that more than one was given, so a malformed pipe
    # outranks a malformed --data, and both outrank the conflict. Probed
    # against ntn 0.21.9; the order is observable and worth keeping.
    piped = await materialize(ctx.stdin)
    stdin_text = piped.decode("utf-8", "replace")
    has_stdin = stdin_text.strip() != ""
    stdin_body: JsonValue = None
    if has_stdin:
        if serde_message(stdin_text) is not None:
            return refusal(BAD_STDIN, BAD_BODY_EXIT)
        stdin_body = json.loads(stdin_text)

    data = fl.as_str("data")
    has_data = data is not None
    data_body: JsonValue = None
    if data is not None:
        if data.strip() == "":
            return refusal(EMPTY_DATA, REFUSAL_EXIT)
        if serde_message(data) is not None:
            return refusal(BAD_DATA, BAD_BODY_EXIT)
        data_body = json.loads(data)

    inline: dict[str, JsonValue] = {}
    params: dict[str, str] = {}
    headers: dict[str, str] = {}
    padding = Padding()
    try:
        for token in texts[1:]:
            classify(token, inline, params, headers, padding)
    except InlineRefusal as caught:
        return refusal(
            f"{INLINE_LEAD}{caught.detail}\n{INLINE_HINT}", REFUSAL_EXIT
        )

    named = [
        name
        for name, given in (
            (STDIN_SOURCE, has_stdin),
            (DATA_SOURCE, has_data),
            (INLINE_SOURCE, bool(inline)),
        )
        if given
    ]
    if len(named) > 1:
        return refusal(
            f"{CONFLICT_LEAD}{', '.join(named)}.\n{CONFLICT_HINT}",
            REFUSAL_EXIT,
        )

    # A body source makes the call a POST even when what it carries is
    # empty: `--data {}` posts, and there is no object check anywhere,
    # so a list or a scalar goes out exactly as it was typed.
    body: JsonValue = None
    if has_stdin:
        body = stdin_body
    elif has_data:
        body = data_body
    elif inline:
        body = inline

    method = fl.as_str("method", "POST" if named else "GET").upper()
    if not method:
        return refusal(EMPTY_METHOD, REFUSAL_EXIT)
    if method not in METHODS:
        raise UsageError(f"unsupported method: {method}")
    route = path if path.startswith("/") else f"/{path}"
    route = route[3:] if route.startswith("/v1/") else route
    line = notion_transport(accessor, ctx)
    # `name==value` is a query parameter whatever the method is, so it
    # rides alongside the body rather than being dropped the moment the
    # call stops being a GET, which sends no body.
    result = await notion_request(
        line,
        method,
        route,
        body,
        extra_headers=headers or None,
        params=params or None,
    )
    return compact_json(result), IOResult()
