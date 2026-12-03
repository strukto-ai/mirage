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

import logging
import re
from collections.abc import Callable
from typing import Any

from mirage.commands.spec.shell import SHELL_SPECS, parse_shell_options
from mirage.errors.constants import READ_FAILURES
from mirage.io import IOResult
from mirage.io.async_line_iterator import line_buffer
from mirage.io.memory import check_memory
from mirage.io.stream import materialize
from mirage.io.types import ByteSource
from mirage.policy import PolicyDenied
from mirage.shell.array import ShellArray, array_set
from mirage.shell.bytes import decode_text, encode_text
from mirage.shell.voice import shell_voice
from mirage.utils.quote import single_quote
from mirage.view.types import SessionView
from mirage.workspace.executor.builtins.shared import (
    builtin_usage,
    count_operand,
    fail,
    identifier_line,
    readonly_refusal,
    record_delimiter,
    require_view,
)
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.session import SessionState
from mirage.workspace.session.budget import env_limit
from mirage.workspace.session.state import (
    session_view,
    visible_arrays,
    visible_assocs,
)
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_DEFAULT_QUANTUM = 5000
# The bytes one array element's slot costs.
_SLOT = 8
# bash keeps each of -n, -O, -s and -c in an unsigned int.
_COUNT_MAX = 2**32 - 1


async def handle_mapfile(
    args: list[str],
    session: SessionState,
    stdin: ByteSource | None,
    execute_fn: Callable[..., Any],
    state: SessionView | None = None,
    cmd: str = "mapfile",
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Read input into an indexed array, one element per line.

    bash's surface, pinned on 5.2.37: `-d C` splits on `C` instead of
    newline (empty `C` is NUL), `-t` strips the delimiter from each
    element (kept otherwise, and a last record with no delimiter is
    stored as it came), `-n N` stops after N records (0 for all), `-O I`
    starts storing at index I and leaves the array's other elements
    alone (without it the array is emptied first), `-s N` skips the
    first N records, `-C CB` with `-c Q` evaluates `CB INDEX ELEMENT`
    after every Q-th element stored (Q defaults to 5000). `-u 0` is the
    input this shell has and any other descriptor is refused as bash
    refuses one it never opened. The array is `MAPFILE` when no name is
    given; a scalar of that name becomes an array, an associative one is
    refused, and only the first name is read.

    Args:
        args (list[str]): the words after the builtin.
        session (SessionState): shell session state.
        stdin (ByteSource | None): the input source.
        execute_fn (Callable): the executor's nested eval, for `-C`.
        state (SessionView | None): the gated session view.
        cmd (str): `mapfile` or `readarray`, for diagnostics.
    """
    parse = parse_shell_options(SHELL_SPECS["mapfile"], args)
    if parse.invalid is not None:
        token = (
            parse.invalid
            if parse.invalid.startswith("--")
            else f"-{parse.invalid}"
        )
        return fail(
            cmd,
            f"{shell_voice()}{cmd}: {token}: invalid option\n{builtin_usage(cmd)}",
            2,
        )
    if parse.needs_value is not None:
        return fail(
            cmd,
            f"{shell_voice()}{cmd}: -{parse.needs_value}: option requires an "
            f"argument\n{builtin_usage(cmd)}",
            2,
        )
    flags = parse.flags
    delim = record_delimiter(str(flags["d"]) if "d" in flags else None)
    limit = 0
    origin = 0
    skip = 0
    quantum = _DEFAULT_QUANTUM
    for key, label, target in (
        ("n", "line count", "limit"),
        ("O", "array origin", "origin"),
        ("s", "line count", "skip"),
        ("c", "callback quantum", "quantum"),
    ):
        if key not in flags:
            continue
        value = count_operand(str(flags[key]))
        if value is None or value > _COUNT_MAX or (key == "c" and value == 0):
            return fail(
                cmd,
                f"{shell_voice()}{cmd}: {flags[key]}: invalid {label}\n",
                1,
            )
        if target == "limit":
            limit = value
        elif target == "origin":
            origin = value
        elif target == "skip":
            skip = value
        else:
            quantum = value
    if "u" in flags and str(flags["u"]) != "0":
        return fail(
            cmd,
            f"{shell_voice()}{cmd}: {flags['u']}: invalid file descriptor: "
            "Bad file descriptor\n",
            1,
        )
    strip = bool(flags.get("t"))
    callback = str(flags["C"]) if "C" in flags else None
    name = parse.operands[0] if parse.operands else "MAPFILE"
    if _IDENTIFIER.fullmatch(name) is None:
        return fail(cmd, identifier_line(cmd, name) + "\n", 1)
    view = require_view(state)
    if view.is_readonly(name):
        return readonly_refusal(cmd, name)
    if name in visible_assocs(session):
        return fail(
            cmd, f"{shell_voice()}{cmd}: {name}: not an indexed array\n", 1
        )

    buffer = line_buffer(stdin) if stdin is not None else None

    existing = visible_arrays(session).get(name)
    arr = (
        existing.copy()
        if existing is not None and "O" in flags
        else ShellArray()
    )
    index = origin
    stored = 0
    seen = 0
    # The array's bytes, a slot for each element and what it keeps in
    # it, so neither -O appends nor empty records grow it past the
    # workspace's max_memory a few lines at a time.
    held = sum(_SLOT + len(encode_text(v)) for v in arr.elements.values())
    # Only a fresh array grows with every record: -O over elements, or a
    # callback, may replace them with shorter ones.
    max_env = env_limit() if callback is None and not arr.elements else None
    outputs: list[bytes] = []
    errors: list[bytes] = []
    while buffer is not None and (limit == 0 or stored < limit):
        try:
            data, found = await buffer.read_until(delim)
        except READ_FAILURES as exc:
            # bash takes a failed read as the end of the input and says
            # nothing (`mapfile x < dir`, `mapfile x <&-`).
            logger.debug("%s: input ended on a failed read: %s", cmd, exc)
            break
        if not found and not data:
            break
        seen += 1
        if seen <= skip:
            continue
        record = data + delim if found and not strip else data
        text = decode_text(record.partition(b"\0")[0])
        if callback is not None and (stored + 1) % quantum == 0:
            # bash runs the callback before the record lands, on the
            # array as read so far, and keeps what the callback did to
            # it. The record is data, not source: bash single-quotes it
            # in the callback line, so a record reading `x; rm f`
            # arrives as one argument rather than running a second
            # command.
            try:
                await view.set(name, arr)
            except PolicyDenied as exc:
                return fail(cmd, f"{exc.strerror}\n", 1)
            io = await execute_fn(
                f"{callback} {index} {single_quote(text)}",
                session_id=session.session_id,
            )
            out = await materialize(io.stdout)
            if out:
                outputs.append(out)
            err = await materialize(io.stderr)
            if err:
                errors.append(err)
            arr = visible_arrays(session).get(name, ShellArray()).copy()
            held = sum(
                _SLOT + len(encode_text(v)) for v in arr.elements.values()
            )
        replaced = arr.elements.get(index)
        held += len(record) + (
            _SLOT if replaced is None else -len(encode_text(replaced))
        )
        check_memory(held)
        array_set(arr, index, text)
        stored += 1
        index += 1
        # Once the values alone pass max_env the write refuses whatever
        # follows, so the rest is not read.
        values = held - _SLOT * len(arr.elements)
        over = max_env is not None and values > max_env
        if not found or over:
            break
    try:
        await view.set(name, arr)
    except PolicyDenied as exc:
        return fail(cmd, f"{exc.strerror}\n", 1)
    stdout = b"".join(outputs) or None
    stderr = b"".join(errors) or None
    return (
        stdout,
        IOResult(stderr=stderr),
        ExecutionNode(command=cmd, exit_code=0),
    )


async def mapfile_builtin(call: BuiltinCall) -> Result:
    """The ``mapfile`` / ``readarray`` arm.

    Args:
        call (BuiltinCall): the invocation; the head word is what the
            diagnostics name.
    """
    return await handle_mapfile(
        list(call.argv.args),
        call.context.session,
        call.stdin,
        call.execute_fn,
        session_view(
            call.context.session,
            diagnostics=call.context.frame.diagnostics,
        ),
        cmd=str(call.argv.name),
    )
