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
from __future__ import annotations

import asyncio
import functools
import json
from collections.abc import Callable, Mapping, Sequence
from typing import Any, ClassVar

from mirage.commands.config import Context
from mirage.concurrency.limiter import settle
from mirage.core.render.json import ecma_json_text
from mirage.execution.types import MachineName
from mirage.runtime.config import RuntimeConfig, memory_limit
from mirage.runtime.constants import REMOTE
from mirage.runtime.errors import FunctionError
from mirage.runtime.files import RuntimeFiles
from mirage.runtime.mixin import CodeModeMixin
from mirage.runtime.python.base import PythonRuntime
from mirage.runtime.python.flags import unhonored_notice
from mirage.runtime.python.monty.config import MontyConfig, remote_url
from mirage.runtime.python.monty.execution import MontyExecution
from mirage.runtime.python.monty.fs import MontyFs
from mirage.runtime.python.monty.loader import load_monty_module
from mirage.runtime.types import (
    CommandRuntime,
    FilesystemOperation,
    FunctionCall,
    OutputFn,
    Program,
    RunResult,
    RuntimeReach,
)
from mirage.types import JsonValue


async def called(
    call: FunctionCall, /, *given: JsonValue, **named: JsonValue
) -> JsonValue:
    """One function call a program makes, as Python spells it: its
    arguments as one dict, as keywords, or both, a keyword winning. The
    function gets them as JSON reads them back, a tuple as a list and
    ``2.0`` as ``2``, as the TypeScript host hands them. An argument JSON
    cannot hold as it is, such as a set, a key that is not a string or a
    number that is not finite, raises ``TypeError``, and a call that
    fails raises ``RuntimeError``, the builtin Monty hands on with its
    message. ``call`` is positional-only, so a function may take an
    argument named ``call``.

    Args:
        call (FunctionCall): the function.
        *given (JsonValue): at most one dict of arguments.
        **named (JsonValue): arguments by name.
    """
    if len(given) > 1 or not all(isinstance(one, dict) for one in given):
        raise TypeError("takes one dict of arguments, or keywords")
    arguments: dict[str, JsonValue] = {}
    for one in given:
        assert isinstance(one, dict)
        arguments.update(one)
    arguments.update(named)
    try:
        text = ecma_json_text(arguments)
    except (TypeError, ValueError):
        raise TypeError("the value is not JSON serializable") from None
    sent: dict[str, JsonValue] = json.loads(text)
    try:
        return await call(sent)
    except FunctionError as error:
        raise RuntimeError(str(error)) from error


def _exit() -> None:
    raise SystemExit()


class MontyRuntime(PythonRuntime[MontyExecution], CodeModeMixin):
    """Run Python code on the Monty sandboxed interpreter.

    Code executes in Monty's Rust interpreter, inside a pooled worker
    subprocess: no host filesystem, environment, or network access, and
    an interpreter crash costs a worker rather than this process. File
    I/O and `os.environ` are serviced through the injected workspace
    dispatch, so the code sees the workspace mounts and nothing else.
    Command-line arguments are exposed as the `argv` global (`argv[0]`
    is the script name) and piped input as the `stdin` global (bytes,
    None when nothing was piped). Monty implements a Python subset;
    host-only features (`sys.stdin`, `sys.argv`, third-party imports)
    are unavailable; supported stdlib modules are listed under "Python
    subset" in docs/home/setup/runtime/monty.mdx. The parser refuses
    class inheritance, method decorators and `yield` — use the `wasi`
    or `local` runtime for a program that needs those.

    `external_lookup` is the host functions the code may call by name,
    empty unless the one who built the runtime hands it some, as a
    policy does for its own programs. `shared` runs it on the process's
    shared worker pool; a policy's own runtime keeps a pool of its own,
    since its programs judge the reads runs on the shared pool make and
    must not wait behind them.

    A ``url``, or a Logfire ``api_key`` that names its region, runs the
    interpreter on that remote Monty server instead, on a pool of the
    install's own, and its file and environment calls still come back
    through the workspace dispatch.
    """

    name = "monty"
    version_suffix = " (monty)"
    # The pooled worker subprocess exists for crash isolation, not
    # host access: the interpreter inside it has no host filesystem,
    # environment, or network entry point, and its file I/O is serviced only
    # through the workspace dispatch, so nothing goes around the gate.
    reach: RuntimeReach = "workspace"
    filesystem: ClassVar[tuple[FilesystemOperation, ...]] = (
        "read",
        "write",
        "list",
        "stat",
    )
    # No import system to resolve a module with, so `-m` has nothing to
    # run; the refusal names this runtime rather than inventing a
    # "No module named" that would imply a search happened.
    runs_modules: ClassVar[bool] = False

    config_cls: ClassVar[type[RuntimeConfig]] = MontyConfig
    config: MontyConfig

    def __init__(
        self,
        captures: Sequence[str] | None = None,
        config: MontyConfig | dict[str, Any] | None = None,
    ) -> None:
        load_monty_module()
        super().__init__(captures, config)
        self._max_memory = memory_limit(self.config.max_memory)
        self._url = remote_url(self.config)
        self.external_lookup: Mapping[str, Callable[..., Any]] = {}
        self.shared = True

    @property
    def machine(self) -> MachineName | None:
        """The ``remote`` machine of its entry's name when it runs on a
        remote server, else the ``in_process`` one."""
        if self._url is None:
            return super().machine
        return MachineName(REMOTE, self.name)

    def _execution(self, shared: bool = False) -> MontyExecution:
        return MontyExecution(
            self._max_memory,
            shared=shared,
            url=self._url,
            api_key=self.config.api_key,
        )

    async def open_engine(self) -> MontyExecution:
        return self._execution(self.shared)

    async def close_engine(self, engine: MontyExecution) -> None:
        await engine.close()

    async def interpret(
        self,
        engine: MontyExecution,
        program: Program,
        ctx: Context,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        """Run one program, reporting any switch this engine cannot honor.

        Monty implements a Python subset with no ``compile``, no
        ``warnings`` and no ``sys.path``, so the interpreter-init
        switches have nothing to act on here even though every
        real-CPython engine honors them. The notice rides on stderr,
        ahead of what the program writes there, and the program's own
        exit code stands.

        Args:
            engine (MontyExecution): the install's worker pool.
            program (Program): the source and argv to run.
            ctx (Context): the run's context.
            output (OutputFn): receives stdout as it is printed.
            errors (OutputFn): receives stderr as it is printed.
        """
        notice = unhonored_notice(ctx.flags, self.name)
        if notice:
            await errors(notice)
        # A nested call must not queue behind a parent holding this pool.
        nested = ctx.processes is not None and ctx.processes.depth > 0
        execution = self._execution() if nested else engine
        files = RuntimeFiles.of(ctx, self._binding)
        placement = ctx.runtime or CommandRuntime()
        pending: set[asyncio.Task[Any]] = set()
        ended = False
        fs = MontyFs(files, ctx.env or {})
        control = placement.code_control
        budget = placement.budget

        def notify(value: JsonValue) -> None:
            message = (
                value if isinstance(value, str) else ecma_json_text(value)
            )
            if not message.strip():
                raise TypeError("notify expects non-empty text")
            if control is not None:
                control("notify", message)

        async def invoke(
            name: str, /, *given: JsonValue, **named: JsonValue
        ) -> JsonValue:
            if ended:
                raise asyncio.CancelledError
            task = asyncio.current_task()
            assert task is not None

            async def dispatch(
                arguments: Mapping[str, JsonValue],
            ) -> JsonValue:
                if budget is not None:
                    budget.admit(
                        name,
                        len(ecma_json_text(arguments).encode()),
                        len(pending),
                    )
                pending.add(task)
                await fs.before_call()
                value = await placement.functions[name](arguments)
                if budget is not None:
                    budget.reply(name, len(ecma_json_text(value).encode()))
                return value

            try:
                return await called(dispatch, *given, **named)
            finally:
                pending.discard(task)

        def stop_functions() -> None:
            nonlocal ended
            ended = True
            for task in pending:
                task.cancel()

        callbacks: dict[str, Callable[..., Any]] = {}
        for name in placement.functions:
            callback = functools.partial(invoke, name)
            setattr(callback, "__name__", name)
            callbacks[name] = callback
        try:
            return await execution.run(
                program,
                ctx.cwd,
                fs,
                output,
                errors,
                {
                    **callbacks,
                    "tools": callbacks,
                    **(
                        {"notify": notify, "exit": _exit}
                        if placement.code_mode == "codex"
                        else {}
                    ),
                    "store": placement.stored.store,
                    "load": placement.stored.load,
                    # External names include those read through eval().
                    **(
                        {"ALL_TOOLS": placement.catalog()}
                        if placement.catalog is not None
                        else {}
                    ),
                    **self.external_lookup,
                },
                stop_functions=stop_functions,
                control=(control or (lambda *_: None))
                if placement.code_mode == "codex"
                else None,
            )
        except asyncio.CancelledError:
            if files is not None:
                await settle(asyncio.create_task(files.abort()))
            raise
        finally:
            if pending:
                await settle(asyncio.gather(*pending, return_exceptions=True))
            if execution is not engine:
                await execution.close()
