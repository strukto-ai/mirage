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
from collections.abc import Sequence
from pathlib import Path
from typing import Any, ClassVar

from mirage.commands.config import Context
from mirage.io.memory import memory_room
from mirage.runtime.config import HomeConfig, RuntimeConfig, resolve_home
from mirage.runtime.constants import sdk_install_hint
from mirage.runtime.files import RuntimeFiles
from mirage.runtime.js.base import JsRuntime
from mirage.runtime.js.quickjs.execution import (
    cwd_preamble,
    module_source,
    printed_source,
)
from mirage.runtime.js.quickjs.functions import (
    FunctionCalls,
    functions_preamble,
)
from mirage.runtime.js.quickjs.node import node_preamble
from mirage.runtime.mixin import CodeModeMixin
from mirage.runtime.types import (
    CommandRuntime,
    FilesystemOperation,
    OutputFn,
    Program,
    RunResult,
    RuntimeReach,
)
from mirage.runtime.wasm import WasiFiles, WasmExecution
from mirage.runtime.wasm.loader import wasmtime

QUICKJS_HOME_ENV = "MIRAGE_QUICKJS_HOME"

_WASM_NAME = "qjs-wasi.wasm"

_BUILD_HINT = (
    f"the quickjs runtime needs a {_WASM_NAME} module: download a WASI "
    "build of quickjs-ng from "
    "https://github.com/quickjs-ng/quickjs/releases, and point the "
    "machine's `home` (yaml `machines: {js: {provider: in_process, runtime: "
    f"quickjs, home: ...}}}}`) or the {QUICKJS_HOME_ENV} environment variable "
    "at the directory containing it"
)


class QuickJsRuntime(JsRuntime[WasmExecution], CodeModeMixin):
    """Run JavaScript on a WASI quickjs-ng under wasmtime, in-process.

    A modern JS engine (ES2023 syntax, ES modules, `JSON`, regex,
    `Promise`, top-level await) inside a wasm sandbox, with Node's common
    APIs laid over its own (``shim.js``: fs, path, process, Buffer,
    ``require``, the timers, node's console): no npm, no network. The
    `std`/`os` globals are exposed (quickjs-ng `--std`), so scripts read
    stdin with `std.in.readAsString()` and reach files with
    `std.open`/`os.readdir`.
    The engine's filesystem imports are intercepted, so that file I/O
    routes through the workspace dispatch — the same cache, write modes,
    and session narrowing as shell commands — with no FUSE mount and no
    extra setup. Without an injected dispatch the run sees an empty
    filesystem; the `node`/`js` command resolves script files through
    the workspace before the run either way.

    Each run gets its own epoch-interruption engine (via the shared
    wasm runtime), so a cancelled run traps it and reclaims the
    thread; a limit timeout stops the engine instead of leaking it.

    The module comes from the config `home` (the yaml entry's
    ``config`` block ends up here) or the MIRAGE_QUICKJS_HOME
    environment variable.
    """

    name = "quickjs"
    # The engine is a WASI guest whose `std.open`/`os.readdir` suspend
    # into the workspace bridge: guest I/O has no way around the gate.
    reach: RuntimeReach = "workspace"
    filesystem: ClassVar[tuple[FilesystemOperation, ...]] = (
        "read",
        "write",
        "list",
        "stat",
    )

    config_cls: ClassVar[type[RuntimeConfig]] = HomeConfig
    config: HomeConfig

    def __init__(
        self,
        captures: Sequence[str] | None = None,
        config: HomeConfig | dict[str, Any] | None = None,
    ) -> None:
        if wasmtime is None:
            raise ImportError(
                sdk_install_hint(
                    "quickjs", "the 'quickjs' extra", "select another runtime"
                )
            )
        super().__init__(captures, config)
        root = resolve_home(self.config, QUICKJS_HOME_ENV)
        if not root:
            raise FileNotFoundError(_BUILD_HINT)
        self._wasm = Path(root) / _WASM_NAME
        if not self._wasm.is_file():
            raise FileNotFoundError(
                f"no {_WASM_NAME} under {root}; {_BUILD_HINT}"
            )

    async def open_engine(self) -> WasmExecution:
        return WasmExecution(self._wasm, "js")

    async def close_engine(self, engine: WasmExecution) -> None:
        await engine.close()

    async def version(
        self, env: dict[str, str], output: OutputFn, errors: OutputFn
    ) -> RunResult:
        engine = await self.engine()
        said = bytearray()

        async def keep(data: bytes) -> None:
            said.extend(data)

        exit_code = await engine.run(
            ["qjs", "--version"],
            None,
            list(env.items()),
            WasiFiles(),
            keep,
            errors,
        )
        if exit_code == 0:
            version = said.decode().strip()
            await output(f"JavaScript (quickjs-ng {version})\n".encode())
        elif said:
            await output(bytes(said))
        return RunResult(exit_code=exit_code)

    async def interpret(
        self,
        engine: WasmExecution,
        program: Program,
        ctx: Context,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        # --std exposes the std/os globals (stdin via std.in); -m selects
        # ES-module mode for .mjs sources, and --script names classic mode
        # for the rest, since qjs takes -e source for a module unless told
        # (a sloppy `x = 5` then fails strict). Trailing args become
        # scriptArgs.
        argv = [
            "qjs",
            "--std",
            "-m" if ctx.flags.get("module") else "--script",
        ]
        # A named program takes scriptArgs[0], the slot qjs fills with a
        # script's path when it runs a file; unnamed -e leaves the args
        # alone, so the js command keeps its spelling.
        #
        # `--` is load-bearing: unlike CPython's -c, qjs's -e does NOT end
        # its option parsing, so a program argument that spells a qjs
        # switch is read as one. Without it, `node - -e prog` runs prog
        # instead of the piped program (a second -e wins) and `node - -m`
        # silently flips module mode. qjs consumes the `--` itself and
        # starts scriptArgs after it, and the -e branch still wins over
        # any filename (quickjs-ng v0.15.1 qjs.c).
        named = [program.prog] if program.prog else []
        cwd = ctx.cwd
        source = program.code
        # Node's globals go first, so the program no longer starts the
        # source. The program is evaluated on its own, so its errors name
        # its own lines and columns, and a script's directive prologue
        # still controls strict mode; modules are already strict.
        if ctx.flags.get("print"):
            source = printed_source(source)
        elif ctx.flags.get("module"):
            source = module_source(source)
        else:
            source = (
                f"std.evalScript({json.dumps(source)}, "
                "{ backtrace_barrier: true });"
            )
        script = program.script_path.virtual if program.script_path else None
        placement = ctx.runtime or CommandRuntime()
        functions = placement.functions
        source = (
            functions_preamble(list(functions), placement.code_mode) + source
        )
        source = (
            node_preamble(
                ["node", *([script] if script else []), *program.args],
                script,
            )
            + source
        )
        if cwd.virtual != "/":
            source = cwd_preamble(cwd) + source
        argv += ["-e", source, "--", *named, *program.args]
        fs = WasiFiles(files=RuntimeFiles.of(ctx, self._binding))
        room = memory_room()
        calls = FunctionCalls(
            functions,
            placement.stored,
            placement.catalog,
            room,
            placement.budget,
            placement.code_control,
        )
        try:
            exit_code = await engine.run(
                argv=argv,
                stdin=program.stdin,
                env=list((ctx.env or {}).items()),
                fs=fs,
                output=calls.track(output),
                errors=calls.track(errors),
                max_memory=room,
                ask=calls.answer,
            )
        finally:
            await calls.close()
        return RunResult(exit_code=exit_code)
