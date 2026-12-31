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

from collections.abc import Awaitable, Callable
from functools import partial
from typing import Any, ParamSpec, TypeVar

try:
    from agno.tools import Toolkit
except ImportError as exc:
    raise ImportError(
        "`agno` not installed. Install with: pip install 'mirage-ai[agno]'"
    ) from exc

from mirage.bridge.sync import on_owner_loop
from mirage.runtime.types import CodeRuntime
from mirage.workspace.agent.constants import DEFAULT_READ_LIMIT
from mirage.workspace.agent.descriptions import (
    CODE_WAIT_DESCRIPTION,
    CODE_WAIT_INPUT,
)
from mirage.workspace.agent.operations import MirageToolOperations
from mirage.workspace.workspace import Session, Workspace

T = TypeVar("T")
P = ParamSpec("P")


class MirageToolkit(Toolkit):
    """Agno toolkit backed by a Mirage Workspace.

    Serves Mirage's shell and file tools as sync and async pairs. When
    the session can run sandboxed programs, ``code_execute`` starts them
    and ``code_wait`` collects output or stops them.

    Sync tools may run on worker threads, but refuse calls on the owner
    event-loop thread: await the corresponding async method there. Close
    the workspace when finished to drain the sync loop and pooled clients.

    Args:
        workspace (Workspace): The workspace to operate on.
        stale_write_protection (bool): False lets an agent overwrite a
            file that changed since it read it.
        session_id (str | None): The session the tools act as, with its
            profile; None is the workspace's default session.
    """

    def __init__(
        self,
        workspace: Workspace,
        stale_write_protection: bool = True,
        session_id: str | None = None,
        **kwargs: Any,
    ) -> None:
        self._ws = workspace
        self._sync_bridge = workspace._sync_bridge
        self._sync_bridge.attach()
        session = Session(workspace, session_id)
        self._ops = (
            session.tools
            if stale_write_protection
            else MirageToolOperations(session, stale_write_protection=False)
        )
        tools: list[Callable[..., Any]] = [
            self.shell,
            self.read,
            self.write,
            self.edit,
            self.ls,
            self.grep,
            self.glob,
            self.code_execute,
            self.code_wait,
        ]
        async_tools: list[tuple[Callable[..., Any], str]] = [
            (self.ashell, "shell"),
            (self.aread, "read"),
            (self.awrite, "write"),
            (self.aedit, "edit"),
            (self.als, "ls"),
            (self.agrep, "grep"),
            (self.aglob, "glob"),
            (self.acode_execute, "code_execute"),
            (self.acode_wait, "code_wait"),
        ]
        names = self._ops.names()
        super().__init__(
            name="mirage",
            tools=[t for t in tools if t.__name__ in names],
            async_tools=[(t, n) for t, n in async_tools if n in names],
            **kwargs,
        )
        self._code = self._ops.code_tool()
        schemas = {"code_wait": (CODE_WAIT_DESCRIPTION, CODE_WAIT_INPUT)}
        if self._code is not None:
            schemas[self._code.name] = (
                self._code.description,
                self._code.input_schema,
            )
        for name, (description, schema) in schemas.items():
            for registered in (self.functions, self.async_functions):
                if function := registered.get(name):
                    function.description = description
                    function.parameters = schema
                    function.skip_entrypoint_processing = True

    def _run(
        self, fn: Callable[P, Awaitable[T]], *args: P.args, **kwargs: P.kwargs
    ) -> T:
        return self._ws._run_sync(partial(fn, *args, **kwargs), fn.__name__)

    async def _call(self, name: str, arguments: dict[str, Any]) -> str:
        return (await self._ops.call(name, arguments)).text

    def shell(self, command: str) -> str:
        """Run a command line in the workspace's shell (cat, grep, find,
        pipes and redirects included) and return its output.

        Args:
            command (str): The command line to run.
        """
        return self._run(self.ashell, command)

    @on_owner_loop
    async def ashell(self, command: str) -> str:
        return await self._call("shell", {"command": command})

    def read(
        self, path: str, offset: int = 0, limit: int = DEFAULT_READ_LIMIT
    ) -> str:
        """Read a text file and return its lines numbered.

        Args:
            path (str): Absolute path of the file to read.
            offset (int): Line to start at, 0-based.
            limit (int): Most lines to return.
        """
        return self._run(self.aread, path, offset, limit)

    @on_owner_loop
    async def aread(
        self, path: str, offset: int = 0, limit: int = DEFAULT_READ_LIMIT
    ) -> str:
        return await self._call(
            "read", {"path": path, "offset": offset, "limit": limit}
        )

    def write(self, path: str, content: str) -> str:
        """Write a file, creating missing parent directories. An existing
        file must be read in full first, and the write fails if it changed
        since.

        Args:
            path (str): Absolute path of the file to write.
            content (str): The text to write.
        """
        return self._run(self.awrite, path, content)

    @on_owner_loop
    async def awrite(self, path: str, content: str) -> str:
        return await self._call("write", {"path": path, "content": content})

    def edit(
        self,
        path: str,
        old_string: str,
        new_string: str,
        replace_all: bool = False,
    ) -> str:
        """Replace a string in an existing file, refusing one that changed
        since it was last read (reading part of a file over 8 MiB does not
        count).

        Args:
            path (str): Absolute path of the file to edit.
            old_string (str): The exact text to replace.
            new_string (str): The text to put in its place.
            replace_all (bool): Replace every occurrence instead of
                exactly one.
        """
        return self._run(self.aedit, path, old_string, new_string, replace_all)

    @on_owner_loop
    async def aedit(
        self,
        path: str,
        old_string: str,
        new_string: str,
        replace_all: bool = False,
    ) -> str:
        return await self._call(
            "edit",
            {
                "path": path,
                "old_string": old_string,
                "new_string": new_string,
                "replace_all": replace_all,
            },
        )

    def ls(self, path: str) -> str:
        """List the files and directories at a path.

        Args:
            path (str): Absolute path of the directory to list.
        """
        return self._run(self.als, path)

    @on_owner_loop
    async def als(self, path: str) -> str:
        return await self._call("ls", {"path": path})

    def grep(
        self,
        pattern: str,
        path: str,
        ignore_case: bool = False,
        fixed_strings: bool = False,
        include: str | None = None,
        context: int | None = None,
        files_with_matches: bool = False,
        count: bool = False,
        max_count: int | None = None,
    ) -> str:
        """Search files recursively for a regular expression, as
        GNU grep -rn does.

        Args:
            pattern (str): Regular expression to search for.
            path (str): Absolute path of the file or directory to search.
            ignore_case (bool): Match case-insensitively (-i).
            fixed_strings (bool): Read pattern as a literal string (-F).
            include (str | None): Search only files whose name matches
                this glob (--include).
            context (int | None): Lines of context around each match (-C).
            files_with_matches (bool): Print only matching file names (-l).
            count (bool): Print only a count of matching lines (-c).
            max_count (int | None): Stop each file after this many
                matching lines (-m).
        """
        return self._run(
            self.agrep,
            pattern,
            path,
            ignore_case,
            fixed_strings,
            include,
            context,
            files_with_matches,
            count,
            max_count,
        )

    @on_owner_loop
    async def agrep(
        self,
        pattern: str,
        path: str,
        ignore_case: bool = False,
        fixed_strings: bool = False,
        include: str | None = None,
        context: int | None = None,
        files_with_matches: bool = False,
        count: bool = False,
        max_count: int | None = None,
    ) -> str:
        arguments: dict[str, Any] = {
            "pattern": pattern,
            "path": path,
            "ignore_case": ignore_case,
            "fixed_strings": fixed_strings,
            "files_with_matches": files_with_matches,
            "count": count,
        }
        if include is not None:
            arguments["include"] = include
        if context is not None:
            arguments["context"] = context
        if max_count is not None:
            arguments["max_count"] = max_count
        return await self._call("grep", arguments)

    def glob(self, pattern: str, path: str = "/") -> str:
        """Find files whose path matches a pattern such as **/*.py.

        Args:
            pattern (str): Pathname pattern; ** matches any number of
                directories.
            path (str): Directory a relative pattern is matched under.
        """
        return self._run(self.aglob, pattern, path)

    @on_owner_loop
    async def aglob(self, pattern: str, path: str = "/") -> str:
        return await self._call("glob", {"pattern": pattern, "path": path})

    def code_execute(
        self,
        code: str,
        runtime: CodeRuntime | None = None,
        yield_time_ms: int | None = None,
        max_output_tokens: int | None = None,
    ) -> str:
        """Run a program on the session's sandbox.

        Args:
            code (str): The program.
            runtime (CodeRuntime | None): Required when both sandboxes
                are available.
            yield_time_ms (int | None): Milliseconds to wait for completion.
            max_output_tokens (int | None): Approximate output budget.
        """
        return self._run(
            self.acode_execute, code, runtime, yield_time_ms, max_output_tokens
        )

    @on_owner_loop
    async def acode_execute(
        self,
        code: str,
        runtime: CodeRuntime | None = None,
        yield_time_ms: int | None = None,
        max_output_tokens: int | None = None,
    ) -> str:
        if self._code is None:
            raise KeyError("code_execute")
        arguments: dict[str, Any] = {"code": code}
        if runtime is not None:
            arguments["runtime"] = runtime
        if yield_time_ms is not None:
            arguments["yield_time_ms"] = yield_time_ms
        if max_output_tokens is not None:
            arguments["max_output_tokens"] = max_output_tokens
        return (await self._code.execute(arguments)).text

    def code_wait(
        self,
        cell_id: str,
        yield_time_ms: int | None = None,
        max_tokens: int | None = None,
        terminate: bool = False,
    ) -> str:
        """Collect new output or stop this session's running cell.

        Args:
            cell_id (str): ID returned by code_execute.
            yield_time_ms (int | None): Milliseconds to wait for completion.
            max_tokens (int | None): Approximate output budget.
            terminate (bool): Stop this cell.
        """
        return self._run(
            self.acode_wait, cell_id, yield_time_ms, max_tokens, terminate
        )

    @on_owner_loop
    async def acode_wait(
        self,
        cell_id: str,
        yield_time_ms: int | None = None,
        max_tokens: int | None = None,
        terminate: bool = False,
    ) -> str:
        if "code_wait" not in self._ops.names():
            raise KeyError("code_wait")
        result = await self._ops.code_wait(
            cell_id,
            yield_time_ms=yield_time_ms,
            max_tokens=max_tokens,
            terminate=terminate,
        )
        return result.text
