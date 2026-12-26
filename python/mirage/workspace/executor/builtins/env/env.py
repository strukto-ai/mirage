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

from collections.abc import Callable
from typing import Any

from mirage.commands.quote import quote_text
from mirage.context import (
    is_program_invocation,
    reset_caller,
    set_program_invocation,
)
from mirage.io.types import ByteSource
from mirage.rs.session import ShellVars
from mirage.shell.bytes import encode_text, is_utf8
from mirage.shell.console import JobConsole
from mirage.shell.constants import BIN_PREFIX
from mirage.shell.join import shell_join
from mirage.shell.variable import ShellVar
from mirage.workspace.executor.builtins.env.constants import ENV_HELP_HINT
from mirage.workspace.executor.builtins.shared import fail, ok
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.session import SessionState
from mirage.workspace.session.session import vars_from_env
from mirage.workspace.session.state import env_snapshot
from mirage.workspace.types import ExecutionNode


def _env_error(message: str) -> Result:
    return fail("env", f"{message}\n{ENV_HELP_HINT}", 125)


def env_child(
    args: list[str], session: SessionState
) -> tuple[list[str], dict[str, str], bool, bool] | str:
    """What ``env`` runs and the environment it runs it in, read off its
    words: the command's words, the environment (the session's sorted by
    name, then ``_`` as env's path when the shell runs it, as bash hands
    every program it runs; each ``NAME=VALUE`` replacing its name in place
    or adding it last), whether ``-i`` cleared it and whether ``-0`` was
    given; or the message for words env refuses.

    Args:
        args (list[str]): words after the ``env`` name.
        session (SessionState): the session env starts from.
    """
    ignore_env = False
    null = False
    unset: list[str] = []
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == "--":
            i += 1
            break
        if tok in ("-i", "--ignore-environment"):
            ignore_env = True
            i += 1
            continue
        if tok in ("-0", "--null"):
            null = True
            i += 1
            continue
        if tok == "-":
            # GNU: "a mere - implies -i".
            ignore_env = True
            i += 1
            continue
        if tok == "--unset":
            if i + 1 >= len(args):
                return "env: option '--unset' requires an argument"
            unset.append(args[i + 1])
            i += 2
            continue
        if tok.startswith("--unset="):
            unset.append(tok[len("--unset=") :])
            i += 1
            continue
        if tok.startswith("--"):
            return f"env: unrecognized option '{tok}'"
        if tok.startswith("-") and len(tok) > 1:
            j = 1
            consumed_next = False
            while j < len(tok):
                ch = tok[j]
                if ch == "i":
                    ignore_env = True
                elif ch == "0":
                    null = True
                elif ch == "u":
                    rest = tok[j + 1 :]
                    if rest:
                        unset.append(rest)
                    elif i + 1 < len(args):
                        unset.append(args[i + 1])
                        consumed_next = True
                    else:
                        return "env: option requires an argument -- 'u'"
                    break
                else:
                    return f"env: invalid option -- '{ch}'"
                j += 1
            i += 2 if consumed_next else 1
            continue
        break

    base = {} if ignore_env else env_snapshot(session)
    if not ignore_env and not is_program_invocation(session):
        base.pop("_", None)
        base["_"] = f"{BIN_PREFIX}/env"
    for name in unset:
        base.pop(name, None)
    while i < len(args) and "=" in args[i] and not args[i].startswith("="):
        key, _, value = args[i].partition("=")
        base[key] = value
        i += 1
    return args[i:], base, ignore_env, null


def env_vars(
    session: SessionState, base: dict[str, str]
) -> dict[str, ShellVar]:
    """The session's variables as ``env``'s command sees them.

    Only the scalars are replaced: bash puts no array in a child's
    environment. A still-unfetched managed entry is
    a scalar in waiting, so it is replaced too: surviving the swap
    would let the inner line fetch and read a name `-i` or `-u` just
    cleared. A name that is not UTF-8 is left out: a session's names are
    text.

    Args:
        session (SessionState): the session env runs in.
        base (dict[str, str]): the command's environment.
    """
    return {
        name: var
        for name, var in session.vars.items()
        if not isinstance(var.value, str) and var.managed is None
    } | vars_from_env({k: v for k, v in base.items() if is_utf8(k)})


async def handle_env(
    execute_fn: Callable[..., Any],
    args: list[str],
    session: SessionState,
    stdin: ByteSource | None = None,
    sink: JobConsole | None = None,
) -> Result:
    """Run the ``env`` builtin (print environment or run a command).

    Usage: ``env [-i] [-u NAME]... [NAME=VALUE]... [command [arg]...]``.
    With no command it prints the (optionally modified) environment,
    the session's sorted by name (mirage's pinned order where bash's
    follows its hash table), terminated per entry by newline or NUL
    (``-0``). With a command it runs it under the modified environment,
    forwarding stdin, then restores the session environment. The command
    writes where the statement writes, as it runs, since env execs it
    onto its own descriptors: ``env yes | head -n1`` ends once head has
    read its line, and its stderr keeps its place among its stdout
    (``2>&1``). Missing commands fail like GNU with the shell's own exit
    127.

    Args:
        execute_fn (Callable): shell evaluator for the inner command.
        args (list[str]): words after the ``env`` name.
        session (SessionState): shell session state.
        stdin (ByteSource | None): piped input forwarded to the command.
        sink (JobConsole | None): where the statement writes, and so the
            command; None returns its output.
    """
    child = env_child(args, session)
    if isinstance(child, str):
        return _env_error(child)
    command, base, ignore_env, null = child
    if command and null:
        return _env_error("env: cannot specify --null (-0) with command")
    if not command:
        sep = "\0" if null else "\n"
        out = encode_text("".join(f"{k}={v}{sep}" for k, v in base.items()))
        return ok("env", out)

    saved = session.vars
    session.vars = ShellVars.of(
        env_vars(session, base), session.ids.random_u32
    )
    # The command gets its own copy of the functions `export -f` marked,
    # empty under `-i`: they are part of bash's environment, as its
    # `BASH_FUNC_NAME%%` entries.
    exported = session.exported_functions
    session.exported_functions = set() if ignore_env else set(exported)
    # env execs its command, so a builtin that is also a program answers
    # as the program, and one it cannot run is reported in env's words.
    token = set_program_invocation(session, f"env: '{quote_text(command[0])}'")
    try:
        io = await execute_fn(
            shell_join(command),
            session_id=session.session_id,
            stdin=stdin,
            sink=sink,
        )
    finally:
        reset_caller(token)
        session.vars = saved
        session.exported_functions = exported
    return io.stdout, io, ExecutionNode(command="env", exit_code=io.exit_code)


async def env_builtin(call: BuiltinCall) -> Result:
    """The ``env`` arm.

    Args:
        call (BuiltinCall): the invocation.
    """
    return await handle_env(
        call.execute_fn,
        list(call.argv.args),
        call.context.session,
        call.stdin,
        call.sink,
    )
