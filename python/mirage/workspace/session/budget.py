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

from collections.abc import Awaitable, Iterable
from contextvars import ContextVar
from typing import TypeVar

from mirage.shell.bytes import encode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.errors import ExitSignal
from mirage.shell.variable import ShellValue
from mirage.utils.sanitize import byte_length
from mirage.workspace.session.constants import ENV_EXHAUSTED_STATUS
from mirage.workspace.session.session import SessionState

T = TypeVar("T")

# The running workspace's max_env, None outside a line or for no cap.
_limits: ContextVar[int | None] = ContextVar("mirage_env_limit", default=None)


async def run_with_env_limit(limit: int | None, call: Awaitable[T]) -> T:
    """``call`` awaited under a workspace's max_env, which every write to
    a session's shell state is checked against. Mirrors TypeScript's
    ``runWithEnvLimit``.

    Args:
        limit (int | None): the workspace's max_env in bytes, None for no
            cap.
        call (Awaitable[T]): the line.
    """
    token = _limits.set(limit)
    try:
        return await call
    finally:
        _limits.reset(token)


def env_limit() -> int | None:
    """The running workspace's max_env, None for no cap."""
    return _limits.get()


def entry_bytes(name: str, value: ShellValue | None) -> int:
    """The bytes one name and its value hold: a variable, a function and
    its body, or an alias and its text. An array element counts one byte
    more, so an empty one is not free.

    Args:
        name (str): the name.
        value (ShellValue | None): the value, None for none.
    """
    if value is None:
        held = 0
    elif isinstance(value, str):
        held = byte_length(value)
    elif isinstance(value, dict):
        held = sum(
            byte_length(k) + byte_length(v) + 1 for k, v in value.items()
        )
    else:
        held = sum(byte_length(v) + 1 for v in value.elements.values())
    return byte_length(name) + held


def args_bytes(args: Iterable[str]) -> int:
    """The bytes a list of positional parameters holds, one more for
    each, so an empty one is not free.

    Args:
        args (Iterable[str]): the parameters.
    """
    return sum(byte_length(arg) + 1 for arg in args)


def positional_bytes(session: SessionState) -> int:
    """The bytes a session's positional parameters hold, measured once
    per list: ``set_positional_params`` replaces the list rather than
    change it, so a frame or a write reads the count again without
    walking every parameter.

    Args:
        session (SessionState): the session.
    """
    held = session._positional_held
    if held is None or held[0] is not session.positional_args:
        held = (session.positional_args, args_bytes(session.positional_args))
        session._positional_held = held
    return held[1]


def frames_bytes(call_stack: CallStack) -> int:
    """The bytes the frames on a call stack hold in positional
    parameters, which :func:`env_bytes` does not count.

    Args:
        call_stack (CallStack): the running function and sourced frames.
    """
    return sum(args_bytes(args) for args in call_stack.positionals())


def saves_bytes(session: SessionState) -> int:
    """The bytes the records running prefix assignments set aside hold.

    Args:
        session (SessionState): the session.
    """
    return sum(
        entry_bytes(n, var.value)
        for saved in session._prefix_saves
        for n, var in saved.items()
        if var is not None
    )


def outside_bytes(session: SessionState) -> int:
    """The bytes a session's shell state holds beside its variables: its
    functions, aliases and positional parameters, names and values, and
    the records a running prefix assignment set aside.

    Args:
        session (SessionState): the session.
    """
    return (
        sum(entry_bytes(n, body) for n, body in session.functions.items())
        + sum(entry_bytes(n, text) for n, text in session.aliases.items())
        + positional_bytes(session)
        + saves_bytes(session)
    )


def env_bytes(session: SessionState) -> int:
    """The bytes a session's shell state holds: its variables and
    :func:`outside_bytes`.

    Args:
        session (SessionState): the session.
    """
    return session.vars.shell.held() + outside_bytes(session)


def check_env_fits(
    session: SessionState, limit: int | None, added: int = 0
) -> None:
    """Refuse a session whose shell state is past max_env before it runs a
    line: what the workspace's ``env``, a profile's ``env`` or a snapshot
    gave it, which no write grew.

    Args:
        session (SessionState): the session about to start.
        limit (int | None): the workspace's max_env, None for no cap.
        added (int): bytes the session gains before it starts, such as
            the workspace's ``env`` entries a stored record lacks.

    Raises:
        ValueError: the session holds more than ``limit`` bytes.
    """
    held = env_bytes(session) + added
    if limit is not None and held > limit:
        raise ValueError(
            f"session {session.session_id!r} starts with {held} bytes of "
            f"shell state, past max_env of {limit} bytes"
        )


def env_exhausted(size: int, limit: int, said: bytes = b"") -> ExitSignal:
    """The end of a shell that would hold more than max_env.

    Bash fails as it does when it cannot allocate, a fatal error, and the
    message says the bound is a setting, so an agent does not take it for
    a broken shell.

    Args:
        size (int): the bytes that did not fit.
        limit (int): max_env.
        said (bytes): what a substitution whose value did not fit wrote
            to stderr first.
    """
    message = (
        f"bash: xmalloc: cannot allocate {size} bytes (past max_env of "
        f"{limit} bytes, a mirage workspace setting)\n"
    )
    return ExitSignal(ENV_EXHAUSTED_STATUS, stderr=said + encode_text(message))


def check_env(
    session: SessionState, before: int, after: int, held: int = 0
) -> None:
    """Refuse a write that grows a session's shell state past max_env
    (:func:`env_exhausted`). A write that does not grow passes unchecked.

    Args:
        session (SessionState): the session written.
        before (int): the bytes the entry held before the write.
        after (int): the bytes it holds after.
        held (int): bytes the session holds outside what
            :func:`env_bytes` counts, such as a function's own
            positional parameters.

    Raises:
        ExitSignal: the write would pass max_env.
    """
    limit = env_limit()
    if limit is None or after <= before:
        return
    if env_bytes(session) + held - before + after > limit:
        raise env_exhausted(after, limit)
