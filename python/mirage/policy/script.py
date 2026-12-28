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

import asyncio
import contextlib
import dataclasses
import json
import logging
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from enum import Enum
from typing import Any

from pydantic import BaseModel, ValidationError

from mirage.commands.config import Context
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.io.types import IOResult, OpReport
from mirage.policy.base import Policy
from mirage.policy.constants import (
    CTX_ENV,
    DEFAULT_ASK_REASON,
    DEFAULT_DENY_REASON,
    PROGRAM_FLAGS,
    PROGRAM_MEMORY,
    PROGRAM_RUNTIMES,
)
from mirage.policy.mixin import SessionScopedMixin
from mirage.policy.types import (
    VALIDITY,
    Answer,
    Ask,
    CommandContext,
    CommandResultContext,
    Deny,
    ExecuteResultContext,
    NetworkContext,
    NetworkResultContext,
    PolicyCaller,
    ProfileScript,
    Route,
    RouteContext,
    SessionScriptsQuery,
    VfsContext,
    VfsResultContext,
    WorkspaceContext,
)
from mirage.runtime.binding import WorkspaceBinding, answer_of
from mirage.runtime.constants import SCRIPT_EVAL_TIMEOUT
from mirage.runtime.language import LanguageRuntime
from mirage.runtime.python.monty.execution import compile_error
from mirage.runtime.python.monty.runtime import MontyRuntime
from mirage.runtime.resolver import MountResolver
from mirage.runtime.script import script_engine
from mirage.runtime.types import DispatchFn
from mirage.secrets.errors import SecretsError
from mirage.secrets.sources import resolve_config_secrets
from mirage.secrets.types import ResolvedSource
from mirage.types import JsonObject, JsonValue, PathSpec

logger = logging.getLogger(__name__)

# The live handles every context carries, which a program reads as
# data instead: the session as its cwd, env and profile, the files as
# the mounts they show and through the program's own open(). A command's
# grammar and its read of the line are the profile rules' own and are
# left out.
_LIVE = frozenset({"session", "vfs", "read", "grammar", "select_lines"})

# What CPython and monty both start the report of an uncaught error with.
_TRACEBACK = "Traceback (most recent call last):\n"

# What CPython prints between two errors, one of which led to the other.
_CHAINED = (
    "\nDuring handling of the above exception, another exception occurred:\n",
    "\nThe above exception was the direct cause of the following exception:\n",
)


def _caller_data(caller: PolicyCaller | None) -> JsonValue:
    """A context's caller as a program reads it: the facts a policy
    reads of it, its session's id and working directory.

    Args:
        caller (PolicyCaller | None): who makes the call.
    """
    if caller is None:
        return None
    session = caller.session
    return {
        "session": (
            None
            if session is None
            else {"session_id": session.session_id, "cwd": session.cwd}
        ),
        "account": caller.account,
    }


def _plain(value: Any) -> JsonValue:
    """A value as a program reads it: JSON-shaped data, bytes as text,
    a path as its virtual spelling, a model or record as its fields
    (the live handles left out).

    Args:
        value (Any): what a context holds.
    """
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, bytes):
        return value.decode(errors="replace")
    if isinstance(value, Enum):
        return _plain(value.value)
    if isinstance(value, PathSpec):
        return value.virtual
    if isinstance(value, BaseModel):
        return _plain(value.model_dump())
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {
            f.name: (
                _caller_data(getattr(value, f.name))
                if f.name == "caller"
                else _plain(getattr(value, f.name))
            )
            for f in dataclasses.fields(value)
            if f.name not in _LIVE
        }
    if isinstance(value, tuple) and hasattr(value, "_asdict"):
        return _plain(value._asdict())
    if isinstance(value, Mapping):
        return {str(key): _plain(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_plain(item) for item in value]
    return str(value)


def script_context(
    ctx: CommandContext
    | RouteContext
    | VfsContext
    | WorkspaceContext
    | NetworkContext,
) -> JsonObject:
    """A policy context as a program reads it: every field a coded
    policy reads, under the same name, as plain data.

    The live handles become data: the session its ``cwd``, ``env`` and
    ``profile``, the files the ``mounts`` the session sees, which are
    otherwise the program's own ``open()``, reading as the session. Each
    of a line's ``commands`` also holds the ``env`` it runs with, its own
    ``NAME=value`` prefix included.

    Args:
        ctx (CommandContext | RouteContext | VfsContext |
            WorkspaceContext | NetworkContext): the context a method was
            handed, a ``post_`` one included.
    """
    data = _plain(ctx)
    assert isinstance(data, dict)
    if isinstance(ctx, WorkspaceContext):
        return data
    if isinstance(ctx, RouteContext):
        commands = data["commands"]
        assert isinstance(commands, list)
        for command, entry in zip(ctx.commands, commands, strict=True):
            assert isinstance(entry, dict)
            entry["env"] = (
                dict(command.session.snapshot())
                if command.session is not None
                else {}
            )
    session, vfs = ctx.session, ctx.vfs
    if session is not None:
        data["cwd"] = session.cwd()
        data["env"] = dict(session.snapshot())
        data["profile"] = session.profile() or ""
    else:
        data.setdefault("cwd", "/")
        data["env"] = {}
        data["profile"] = ""
    data["mounts"] = (
        [
            root
            for root in vfs.submounts("/")
            if root != "/" and vfs.is_mount(root)
        ]
        if vfs is not None
        else []
    )
    return data


# The letters a string literal's prefix may carry (r, b, u, f and t).
_PREFIX = frozenset("rRbBuUfFtT")


def _string_end(source: str, start: int) -> int:
    """Where the string literal whose quote is at ``start`` ends: past
    its closing quote, or at the newline that cuts a one-line string
    short. An f- or t-string's replacement fields are skipped as code,
    strings nested in them included (``_field_end``).

    Args:
        source (str): the program.
        start (int): the index of the literal's opening quote.
    """
    head = start
    while head > 0 and source[head - 1] in _PREFIX:
        head -= 1
    prefix = source[head:start].lower()
    if head > 0 and (source[head - 1].isalnum() or source[head - 1] == "_"):
        prefix = ""
    fields = "f" in prefix or "t" in prefix
    char = source[start]
    quote = char * 3 if source.startswith(char * 3, start) else char
    end = start + len(quote)
    while end < len(source):
        if source.startswith(quote, end):
            return end + len(quote)
        if source[end] == "\n" and len(quote) == 1:
            return end
        if source[end] == "\\":
            # An escape takes the character after it, but not an
            # f-string's brace, which still opens a field.
            end += 1 if fields and source.startswith("{", end + 1) else 2
        elif fields and source.startswith("{{", end):
            end += 2
        elif fields and source[end] == "{":
            end = _field_end(source, end + 1)
        else:
            end += 1
    return len(source)


def _field_end(source: str, start: int) -> int:
    """Where an f-string's replacement field whose code starts at
    ``start`` ends: past the brace that closes it. Its expression is
    code, strings and comments skipped; a ``!`` conversion or ``:``
    format spec at its top level is text (``_spec_end``).

    Args:
        source (str): the program.
        start (int): the index just past the field's opening brace.
    """
    depth = 0
    end = start
    while end < len(source):
        char = source[end]
        if char in "'\"":
            end = _string_end(source, end)
            continue
        if char == "#":
            end = source.find("\n", end)
            if end == -1:
                return len(source)
            continue
        if depth == 0 and (
            char == ":" or (char == "!" and not source.startswith("!=", end))
        ):
            return _spec_end(source, end + 1)
        if char in "([{":
            depth += 1
        elif char in ")]}":
            if depth == 0:
                return end + 1
            depth -= 1
        end += 1
    return len(source)


def _spec_end(source: str, start: int) -> int:
    """Where a replacement field whose conversion or format spec starts
    at ``start`` ends: past the brace that closes it. The spec is text,
    so a fill such as ``[`` or ``'`` opens nothing; only a nested
    field's braces count.

    Args:
        source (str): the program.
        start (int): the index just past the field's ``!`` or ``:``.
    """
    end = start
    while end < len(source):
        if source[end] == "{":
            end = _field_end(source, end + 1)
        elif source[end] == "}":
            return end + 1
        else:
            end += 1
    return len(source)


def _unquoted(source: str) -> str:
    """``source`` with every string literal and comment blanked to spaces,
    its newlines kept, so a definition shown in a docstring is not read
    as the program's own.

    Args:
        source (str): the program.
    """
    out = list(source)
    i = 0
    while i < len(source):
        char = source[i]
        if char == "#":
            end = source.find("\n", i)
            end = len(source) if end == -1 else end
        elif char in "'\"":
            end = _string_end(source, i)
        else:
            i += 1
            continue
        for k in range(i, end):
            if out[k] != "\n":
                out[k] = " "
        i = end
    return "".join(out)


def program_source(source: str, method: str) -> str:
    """The program a runtime runs at one method: the source as written,
    then a call to the function it defines for the method at its top
    level (``def pre_command(ctx)``, or ``async def``), with the
    context, printing what it returns as the answer.

    The call is appended, so the program's own lines keep their numbers
    in a traceback. A definition inside a string or a comment is not the
    program's (``_unquoted``).

    Args:
        source (str): the program.
        method (str): the method it answers at.

    Raises:
        ValueError: the program defines no function for the method, as
            a clause about "script".
    """
    found = re.search(
        rf"^(async[ \t]+)?def[ \t]+{method}[ \t]*\(",
        _unquoted(source),
        re.MULTILINE,
    )
    if found is None:
        raise ValueError(f"script defines no {method}(ctx)")
    call = f'{method}(_mirage_json.loads(_mirage_os.environ["{CTX_ENV}"]))'
    if found.group(1):
        call = f"await {call}"
    return (
        f"{source}\n"
        "import json as _mirage_json, os as _mirage_os\n"
        f"print(_mirage_json.dumps({call}))\n"
    )


async def check_program(source: str, methods: Sequence[str]) -> None:
    """Whether a policy program can answer at each method it is given,
    found without running it: monty parses and compiles it once
    (``compile_error``), and it defines each one's function at its top
    level (``program_source``), so a typo is refused where the program is
    written rather than as a deny on every line it judges. Given no
    method, only the parse. Mirrors the TypeScript ``checkProgram``.

    Args:
        source (str): the program.
        methods (Sequence[str]): the methods it answers at.

    Raises:
        ValueError: it cannot, as a clause about "script" naming the
            line.
        ImportError: the ``monty`` extra is not installed.
    """
    # The parse first: a program indented whole defines no function at
    # its top level, but its indent is what to fix.
    refused = await compile_error(source)
    if refused is not None:
        at = "" if refused.line is None else f" at line {refused.line}"
        raise ValueError(f"script has an error{at}: {refused.message}")
    for method in methods:
        program_source(source, method)


def script_action(output: bytes, method: str) -> Deny | Ask | Route | None:
    """The answer a policy program's function returned at one method,
    as ``program_source`` printed it.

    ``null`` (the function returned ``None``) is no opinion. Anything
    else is one JSON answer (``Answer``): ``{"kind": "deny", "reason":
    ...}``, ``{"kind": "ask", "reason": ...}``, or at ``pre_execute``
    and ``pre_command`` ``{"kind": "route", "machine": ..., "reason":
    ...}``, naming a machine, its reason optional. A deny or an ask
    without a reason carries the document's default one.

    Args:
        output (bytes): what the program wrote to stdout.
        method (str): the method it answered at.

    Raises:
        ValueError: the output is not an answer the method may give. The
            message is a clause about "script", for the caller to prefix
            with whose policy it is.
    """
    text = output.decode(errors="replace").strip()
    if not text or text == "null":
        return None
    try:
        answer = Answer.model_validate_json(text)
    except ValidationError as exc:
        raise ValueError(
            f"script must return an answer at {method}, "
            f'{{"kind": "deny" | "ask" | "route", ...}}, or None'
        ) from exc
    if answer.kind not in VALIDITY[method]:
        raise ValueError(f"script cannot answer {answer.kind} at {method}")
    if answer.kind == Deny.kind:
        return Deny(answer.reason or DEFAULT_DENY_REASON)
    if answer.kind == Ask.kind:
        return Ask(answer.reason or DEFAULT_ASK_REASON)
    return Route(answer.machine, answer.reason or "")


class ScriptPolicy(Policy, SessionScopedMixin):
    """Each profile's policy programs, run at every method a profile
    names them for: the ``pre_`` four before an action, the ``post_``
    four after it, where a program may deny or ask, never route.

    The scripted twin of ``PermissionsPolicy``, registered right after
    it: where that policy evaluates the document's declarative rules,
    this one runs the profile's programs. A profile names, per method,
    a list of programs and the runtime each runs on; they are asked in
    order, up to the first deny, and their answers reach the chain as
    one tuple, each read as if its own policy had said it: an Ask from
    one program and a Route from another both stand, and two routes
    that disagree refuse the line. A method with no program is silence
    and costs nothing. It reads the session's programs through the narrow
    ``SessionScriptsQuery`` by the session id the entry point put in the
    context.

    A program runs as any program does on its runtime: in the session's
    cwd, with the context as JSON (``script_context``) in ``CTX_ENV``
    and on stdin, and the call to the function it defines for the method
    appended (``program_source``), which prints what the function returns
    on stdout as its answer (``script_action``).
    Beside ``CTX_ENV`` it is passed only its entry's own ``env``, a
    pointer read from the workspace's sources on the entry's first run
    and kept: the session's variables are in the context, so none the
    agent sets changes how the program starts, and on wasi it runs with
    ``-P`` (``PROGRAM_FLAGS``), so no file the agent writes stands in
    for a module it imports. Every failure fails closed: a program that
    defines no function for the method, exits non-zero, runs past the
    timeout, returns something else, or names a runtime that cannot be
    built refuses the action with a reason naming the profile, and is
    logged. The workspace's
    ``route_policy`` program runs here too (``run``), outside any
    profile.

    The runtime is the policy's own, built from the name and settings
    the profile gives, shared across sessions and never the agent's,
    and capped at ``PROGRAM_MEMORY`` unless the settings name a
    ``max_memory``. It is wired to the workspace's files the way an
    agent's runtime is, so a program reads what an operand holds as the
    session reads it: a hidden path is absent and a write is refused. A
    read from a program clears the dispatcher like any other, except this
    policy's own ``pre_vfs``: the policy is the one asking, and judging
    its own read would re-enter the run waiting on it. Runs on one
    runtime are serialized; runs on two runtimes go at once.

    A program on monty may also call the host's ``external_lookup``
    functions by name, sync or async, with plain data in and out; one
    that raises raises in the program. Its runs go at once: monty runs
    each on a worker of its own, and a function may be slow or reach the
    workspace again. No other runtime sees them.

    Args:
        sessions (SessionScriptsQuery): the session manager, answering
            ``scripts_of(session_id)``.
        dispatch (DispatchFn | None): the workspace's op dispatch, the
            entry point a program's ``open()`` reads the mounts through;
            None for a ScriptPolicy outside a workspace, whose programs
            see no file.
        resolver (MountResolver | None): the live mount routing table
            the dispatch is attached with. Travels with ``dispatch``:
            one without the other is refused.
        external_lookup (Mapping[str, Callable[..., Any]] | None): the
            functions a program on monty may call, by name; None for
            none.
        secret_sources (Callable[[], Awaitable[Mapping[str,
            ResolvedSource]]] | None): the workspace's declared secret
            sources, which an ``env`` pointer is read from; None reads
            each from its source's ambient defaults.

    Raises:
        ValueError: ``dispatch`` and ``resolver`` were not given
            together.
    """

    def __init__(
        self,
        sessions: SessionScriptsQuery,
        dispatch: DispatchFn | None = None,
        resolver: MountResolver | None = None,
        external_lookup: Mapping[str, Callable[..., Any]] | None = None,
        secret_sources: Callable[[], Awaitable[Mapping[str, ResolvedSource]]]
        | None = None,
    ) -> None:
        if (dispatch is None) != (resolver is None):
            raise ValueError(
                "a script policy's dispatch and resolver travel together"
            )
        self._sessions = sessions
        self._dispatch = dispatch
        self._resolver = resolver
        self._external_lookup = dict(external_lookup or {})
        self._secret_sources = secret_sources
        self._envs: dict[str, asyncio.Task[dict[str, str]]] = {}
        self._engines: dict[
            tuple[str, str], tuple[LanguageRuntime[Any], asyncio.Lock | None]
        ] = {}

    async def pre_execute(
        self, ctx: RouteContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        return await self._judge("pre_execute", ctx)

    async def pre_command(
        self, ctx: CommandContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        return await self._judge("pre_command", ctx)

    async def pre_vfs(
        self, ctx: VfsContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        if current_caller().policy_read:
            return None
        return await self._judge("pre_vfs", ctx)

    async def pre_network(
        self, ctx: NetworkContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        return await self._judge("pre_network", ctx)

    async def post_network(
        self, ctx: NetworkResultContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        return await self._judge("post_network", ctx)

    async def post_execute(
        self, ctx: ExecuteResultContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        return await self._judge("post_execute", ctx)

    async def post_command(
        self, ctx: CommandResultContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        return await self._judge("post_command", ctx)

    async def post_vfs(
        self, ctx: VfsResultContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        if current_caller().policy_read:
            return None
        return await self._judge("post_vfs", ctx)

    async def pre_workspace(
        self, ctx: WorkspaceContext
    ) -> tuple[Deny | Ask | Route, ...] | None:
        return await self._judge("pre_workspace", ctx)

    async def wants_for(self, method: str, session_id: str) -> bool:
        """Whether this session's profile names a program at ``method``.

        Args:
            method (str): the method in python spelling.
            session_id (str): the session the entry point serves.
        """
        return bool(self._sessions.scripts_of(session_id).get(method))

    async def run(
        self,
        entry: ProfileScript,
        method: str,
        ctx: CommandContext | RouteContext | VfsContext,
    ) -> Deny | Ask | Route | None:
        """One program's answer at one method, outside any profile: the
        workspace's ``route_policy``.

        Args:
            entry (ProfileScript): the program.
            method (str): the method it answers at.
            ctx (CommandContext | RouteContext | VfsContext): its
                context.

        Raises:
            ValueError: the program failed: it exited non-zero, ran past
                the timeout, printed something else, or names a runtime
                that cannot be built. The message says what, as a clause
                for the caller to prefix with whose program it is.
        """
        payload = json.dumps(script_context(ctx))
        try:
            return await self._run(
                entry, method, payload, await self._cwd(ctx)
            )
        except ValueError as exc:
            raise ValueError(_clause(exc)) from exc

    async def close(self) -> None:
        """Close every runtime a program ran on."""
        engines = list(self._engines.values())
        self._engines.clear()
        for engine, _ in engines:
            await engine.close()

    async def _judge(
        self,
        method: str,
        ctx: CommandContext
        | RouteContext
        | VfsContext
        | WorkspaceContext
        | NetworkContext,
    ) -> tuple[Deny | Ask | Route, ...] | None:
        """Every program the session's profile names at one method, each
        answer in order, up to the first deny.

        Args:
            method (str): the method the entry point fired.
            ctx (CommandContext | RouteContext | VfsContext |
                WorkspaceContext | NetworkContext): its context.
        """
        session_id = (
            "" if isinstance(ctx, WorkspaceContext) else ctx.session_id
        )
        programs = self._sessions.scripts_of(session_id).get(method, ())
        if not programs:
            return None
        payload = json.dumps(script_context(ctx))
        cwd = await self._cwd(ctx)
        answers: list[Deny | Ask | Route] = []
        for entry in programs:
            try:
                answer = await self._run(entry, method, payload, cwd)
            except ValueError as exc:
                answer = _failed(entry, _clause(exc))
            if answer is not None:
                answers.append(answer)
            if isinstance(answer, Deny):
                break
        return tuple(answers) or None

    async def _cwd(
        self,
        ctx: CommandContext
        | RouteContext
        | VfsContext
        | WorkspaceContext
        | NetworkContext,
    ) -> str:
        """The directory a program starts in: the session's, or ``/``
        once the session's has gone, since a runtime that enters it
        first (wasi) cannot start in a directory that is not there.

        Args:
            ctx (CommandContext | RouteContext | VfsContext |
                WorkspaceContext | NetworkContext): the method's context.
        """
        if isinstance(ctx, WorkspaceContext):
            return "/"
        cwd = ctx.session.cwd() if ctx.session is not None else "/"
        if (
            cwd != "/"
            and ctx.vfs is not None
            and not await ctx.vfs.exists(cwd)
        ):
            return "/"
        return cwd

    async def _run(
        self,
        entry: ProfileScript,
        method: str,
        payload: str,
        cwd: str,
    ) -> Deny | Ask | Route | None:
        """One program at one method.

        Args:
            entry (ProfileScript): the program.
            method (str): the method it answers at.
            payload (str): the context as JSON.
            cwd (str): the directory it starts in.

        Raises:
            ValueError: the program failed, as a clause about "script".
        """
        source = program_source(entry.script.source, method)
        engine, lock = self._engine(entry)
        try:
            env = await self._env(entry)
            ctx = Context(
                flags={"c": source, **PROGRAM_FLAGS.get(entry.runtime, {})},
                cwd=PathSpec.from_str_path(cwd),
                env={**env, CTX_ENV: payload},
                stdin=payload.encode(),
            )
            async with lock or contextlib.nullcontext():
                result = await asyncio.wait_for(
                    answer_of(
                        lambda output, errors: engine.execute(
                            [], [], ctx, output=output, errors=errors
                        )
                    ),
                    timeout=SCRIPT_EVAL_TIMEOUT,
                )
        except TimeoutError as exc:
            raise ValueError(
                f"script timed out after {SCRIPT_EVAL_TIMEOUT:g}s"
            ) from exc
        if result.exit_code != 0:
            stderr = _loggable(result.stderr.decode(errors="replace"))
            logger.error(
                "policy program on %s exited %d\n%s",
                entry.runtime,
                result.exit_code,
                stderr[-2000:],
            )
            raise ValueError(f"script exited {result.exit_code}")
        return script_action(result.stdout, method)

    def _engine(
        self, entry: ProfileScript
    ) -> tuple[LanguageRuntime[Any], asyncio.Lock | None]:
        """The policy's own runtime for one program and the lock its runs
        take, built on first use and shared by every program naming the
        same runtime and settings: two runs on one runtime would
        interleave. A monty runtime handed the external functions takes
        no lock, since each of its runs has a worker of its own.

        Args:
            entry (ProfileScript): the program.

        Raises:
            ValueError: the runtime is not one a policy program runs on,
                or cannot be built here.
        """
        if entry.runtime not in PROGRAM_RUNTIMES:
            raise ValueError(
                f"script names runtime {entry.runtime!r}; a policy program "
                f"runs on {' or '.join(sorted(PROGRAM_RUNTIMES))}"
            )
        config = {"max_memory": PROGRAM_MEMORY[entry.runtime], **entry.config}
        key = (entry.runtime, json.dumps(config, sort_keys=True))
        built = self._engines.get(key)
        if built is None:
            engine = script_engine(entry.script, entry.runtime, config)
            if self._dispatch is not None and self._resolver is not None:
                engine.bind(WorkspaceBinding(self._reading, self._resolver))
            lock: asyncio.Lock | None = asyncio.Lock()
            if isinstance(engine, MontyRuntime):
                # A program judges reads that runs on the shared pool make,
                # so it must not queue behind them for a worker.
                engine.shared = False
            if self._external_lookup and isinstance(engine, MontyRuntime):
                engine.external_lookup = self._external_lookup
                lock = None
            built = (engine, lock)
            self._engines[key] = built
        return built

    async def _env(self, entry: ProfileScript) -> dict[str, str]:
        """One program's ``env`` with every pointer read: one read per
        program, shared by the runs waiting on it and kept once it
        answers, given the program's timeout and retried by the next run
        after it fails or runs out of time.

        Args:
            entry (ProfileScript): the program.

        Raises:
            ValueError: a source could not answer, as a clause about
                "script".
        """
        key = json.dumps(
            [
                entry.profile,
                entry.runtime,
                entry.script.source,
                _plain(entry.env),
            ],
            sort_keys=True,
        )
        task = self._envs.get(key)
        if task is None:
            task = asyncio.ensure_future(
                asyncio.wait_for(
                    self._read_env(entry), timeout=SCRIPT_EVAL_TIMEOUT
                )
            )
            self._envs[key] = task
        try:
            return await asyncio.shield(task)
        finally:
            if task.done() and (task.cancelled() or task.exception()):
                if self._envs.get(key) is task:
                    del self._envs[key]

    async def _read_env(self, entry: ProfileScript) -> dict[str, str]:
        """One read of a program's ``env`` pointers.

        Args:
            entry (ProfileScript): the program.

        Raises:
            ValueError: a source could not answer, as a clause about
                "script".
        """
        sources = (
            await self._secret_sources()
            if self._secret_sources is not None
            else None
        )
        try:
            read = await resolve_config_secrets(entry.env, sources, "env")
        except SecretsError as exc:
            raise ValueError(f"script {exc}") from exc
        return {name: str(value) for name, value in read.items()}

    async def _reading(
        self,
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[Any, IOResult]:
        """The entry point the policy's runtime reads through: the
        workspace's dispatch, with the op marked as the policy's own for
        as long as it runs, so ``pre_vfs`` above lets it through.

        Args:
            name (str): the function the runtime asked for.
            path (PathSpec): the resolved virtual path.
            report (OpReport | None): the caller's accounting, which a
                runtime never passes.
            **kwargs (Any): the op's own arguments.
        """
        assert self._dispatch is not None
        # The policy's own read: its pre_vfs and post_vfs let it through,
        # since the policy is the one asking and judging its own read
        # would re-enter the run that is waiting on it.
        token = bind_caller(current_caller().changed({"policy_read": True}))
        try:
            return await self._dispatch(name, path, report=report, **kwargs)
        finally:
            reset_caller(token)


def _loggable(stderr: str) -> str:
    """What a program that failed wrote to stderr, as the log may hold it:
    its own lines, then where the error that ended it was raised and the
    error's type.

    The rest of a traceback can quote what the program was judging: the
    error's message (``int(ctx["output"])``), and the text a SyntaxError
    shows (``ast.literal_eval(ctx["output"])``). Of errors that led to one
    another it names the first and says that another followed: the first
    one's message can hold anything, a traceback of its own included.

    Args:
        stderr (str): all the program wrote.
    """
    said, traceback, rest = stderr.partition(_TRACEBACK)
    # An exception group draws its traceback behind a bar.
    bar = "  | " if said.endswith("Exception Group ") else ""
    more = ", then another error" if any(c in rest for c in _CHAINED) else ""
    for line in rest.split("\n"):
        line = line.removeprefix(bar)
        if line.startswith('  File "'):
            traceback += f"{line}\n"
        elif not line.startswith(" "):
            kind = re.split(r"[\s:]", line, maxsplit=1)[0]
            return said + traceback + kind + more
    return said + traceback


def _failed(entry: ProfileScript, detail: str) -> Deny:
    """The fail-closed refusal: one wording, logged.

    Args:
        entry (ProfileScript): the program that failed.
        detail (str): what went wrong, as the clause after
            "policy".
    """
    reason = f"profile {entry.profile!r} policy {detail}"
    logger.error("%s", reason)
    return Deny(reason)


def _clause(exc: Exception) -> str:
    """An error's message as the clause after "policy": the runtime
    builder and the answer reader both speak of "script", which is the
    program's generic name, and the profile's word for its program is
    policy.

    Args:
        exc (Exception): the refusal.
    """
    message = str(exc)
    return (
        message[len("script ") :] if message.startswith("script ") else message
    )
