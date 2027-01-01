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
import copy
from collections.abc import Callable, Iterable, Mapping
from dataclasses import replace

from pydantic import BaseModel, ValidationError

from mirage.commands.cli import graphql, openapi
from mirage.commands.cli import mcp as mcp_tools
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.specs import cli_spec_for
from mirage.commands.cli.types import CLI, StructuredSource
from mirage.commands.spec import SPECS
from mirage.concurrency.limiter import settle
from mirage.core.api.base import BackendClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.types import GraphQLSource
from mirage.core.mcp.config import MCPConfig
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.request import requires_cli
from mirage.machine.handle import MachineHandle
from mirage.secrets.summary import error_summary
from mirage.types import JsonValue
from mirage.utils.clock import Clock, SystemClock
from mirage.utils.constants import ABORT_JOIN_SECONDS
from mirage.workspace.lookup.constants import (
    JOB_BUILTINS,
    KEYWORDS,
    NAMESPACE_COMMANDS,
    SHELL_NAMES,
)
from mirage.workspace.tools.types import (
    CLIInstall,
    StructuredInstall,
    ToolInstall,
    ToolRegistration,
)


def tool_name(install: ToolInstall) -> str:
    return install.source_name or install.name


def source_of(install: ToolInstall) -> StructuredSource | None:
    return (
        install.cli.source
        if isinstance(install, CLIInstall)
        else install.source
    )


def command_for(
    source: StructuredSource, name: str, shell: bool
) -> CLI | None:
    if isinstance(source, MCPSource):
        return (
            mcp_tools.build_cli(replace(source, server=name))
            if shell
            else None
        )
    if isinstance(source, GraphQLSource):
        return graphql.build_cli(source) if shell else None
    if shell or any(requires_cli(op) for op in source.operations):
        return openapi.build_cli(source, shell=shell)
    return None


def check_source_name(name: str) -> None:
    if not name or any(ch.isspace() for ch in name):
        raise ValueError(
            f"invalid tool source name: {name!r} must be a single word"
        )
    if name in (".", "..") or "/" in name:
        raise ValueError(f"invalid tool source name: {name!r}")


def check_interfaces(
    name: str,
    shell: str | bool,
    code_mode: bool,
    mcp: bool,
) -> None:
    if not (shell or code_mode or mcp):
        raise ValueError(
            f"tools entry {name!r}: enable at least one of "
            "cli, mcp or code_mode in interfaces"
        )


class ToolRevision:
    """Identity of one set of registrations, shared by bound call views."""


class _Installs(dict[str, ToolInstall]):
    def __init__(self) -> None:
        super().__init__()
        self.revision = ToolRevision()


class ToolRegistry:
    """Installed tools sharing one namespace and lifecycle.

    Fully separate from the mount registry: a CLI exists because it was
    installed (YAML ``tools:`` section or ``register_cli``), never
    because storage was mounted. Install is fail-loud: a bad name, a
    colliding name, or a config the spec's ``config_model`` rejects
    raises at install time, so a workspace that loads has only valid
    entries.

    The lifecycle is host-side only, and must stay that way: install and
    uninstall are called by the program embedding mirage, never by a
    line the agent types, so an agent cannot take away the tools it was
    given. Do not add an ``install``/``uninstall`` shell builtin. What
    an agent can do is shadow a head word with a shell function, which
    is bash's own rule, reversible with ``unset -f``, bypassable with
    ``command <name>``, and visible through ``type -a``. Pinning a head
    word against that belongs in the policy layer's ``pre_command``,
    since it is a per-deployment call rather than a property of the
    registry.

    Args:
        peers (Callable[[], Iterable[BackendClient]]): the mounts' clients,
            which a new install's client may share an account with.
        clock (Clock | None): the workspace's clock, which each install's
            client reads time and waits on; None is the system clock.

    ``machines`` holds the workspace's machines by name, for an MCP
    server whose command one of them runs; the workspace sets it.
    """

    def __init__(
        self,
        peers: Callable[[], Iterable[BackendClient]] = tuple,
        clock: Clock | None = None,
    ) -> None:
        self._installs = _Installs()
        self._invoked: CLIInstall | None = None
        self.machines: Mapping[str, MachineHandle] = {}
        self._peers = peers
        self._clock: Clock = clock if clock is not None else SystemClock()
        self._clocks_bound = False
        self._retiring: dict[int, asyncio.Task[None]] = {}
        self._shutdown = asyncio.Event()

    def check_name(self, name: str, kind: str = "CLI") -> None:
        """Check the shared namespace used by command policies.

        Args:
            name (str): the head word.
            kind (str): the kind of registration in a diagnostic.

        Raises:
            ValueError: not a single word, or it collides with a shell
                builtin, a keyword or a general command.
        """
        if not name or any(ch.isspace() for ch in name):
            raise ValueError(f"{kind} name {name!r} must be a single word")
        if name in SHELL_NAMES or name in JOB_BUILTINS:
            raise ValueError(
                f"{kind} name {name!r} collides with a shell builtin"
            )
        # A reserved word never reaches dispatch (the parser consumes it),
        # so an install under one would be unreachable rather than wrong.
        if name in KEYWORDS:
            raise ValueError(f"{kind} name {name!r} is a shell keyword")
        if name in NAMESPACE_COMMANDS or name in SPECS:
            raise ValueError(
                f"{kind} name {name!r} collides with a general command"
            )

    def install_entries(self, entries: Mapping[str, ToolRegistration]) -> None:
        """Install prepared entries synchronously during setup or a live update.

        Args:
            entries (Mapping[str, ToolRegistration]): installs by source name.
        """
        for name, entry in entries.items():
            spec = entry["spec"]
            config = entry.get("config")
            interfaces = entry.get("interfaces")
            alias = interfaces.alias if interfaces else name
            shell = (
                interfaces.shell
                if interfaces
                else not isinstance(spec, MCPSource)
            )
            mcp = interfaces.mcp if interfaces else isinstance(spec, MCPSource)
            if isinstance(spec, str):
                cli = cli_spec_for(spec)
            elif isinstance(spec, CLI):
                cli = spec
            else:
                command = command_for(spec, name, shell)
                if command is None:
                    self.install_source(
                        alias,
                        spec,
                        config or {},
                        source_name=name,
                        code_mode=interfaces.code_mode if interfaces else True,
                        mcp=mcp,
                    )
                    continue
                cli = command
            self.install(
                alias,
                cli,
                config,
                code_mode=interfaces.code_mode if interfaces else None,
                mcp=mcp,
                shell_enabled=shell,
                source_name=name,
            )

    async def extend(
        self,
        entries: Mapping[str, ToolRegistration],
        changed: Callable[[], None],
    ) -> None:
        """Apply the entire batch and check policies before yielding.

        Args:
            entries (Mapping[str, ToolRegistration]): resolved registrations.
            changed (Callable[[], None]): validate the updated command trees.
        """
        before = set(self._installs)
        try:
            self.install_entries(entries)
            changed()
        except BaseException:
            failed = ToolRegistry()
            for name in self._installs.keys() - before:
                failed._installs[name] = self._installs.pop(name)
            self._installs.revision = ToolRevision()
            await failed.close()
            raise

    def install(
        self,
        name: str,
        spec: CLI,
        config: Mapping[str, JsonValue] | BaseModel | None = None,
        *,
        code_mode: bool | None = None,
        mcp: bool = False,
        shell_enabled: bool = True,
        source_name: str | None = None,
    ) -> CLIInstall:
        """Install a CLI under a head word.

        Args:
            name (str): head word to install under. Must be a single
                word and must not collide with another installed CLI, a
                shell builtin, or a general command (a runtime capture
                of the same name is fine: the policy steers per line).
            spec (CLI): the program tree.
            config (Mapping[str, JsonValue] | BaseModel | None):
                installation config: a mapping, validated through the
                spec's ``config_model``, or an instance of that model or
                of a subclass of it, narrowed to the model's fields.
            code_mode (bool | None): expose functions in Code Mode. Programs
                require opt-in. Other CLIs are available by default.
            mcp (bool): expose its operations as individual MCP tools.
            shell_enabled (bool): make its command available in the shell.
            source_name (str | None): original tool key for an aliased command.
        """
        if code_mode is None:
            code_mode = spec.program is None
        if source_name is None and isinstance(spec.source, MCPSource):
            source_name = spec.source.server
        self._check_install(
            name, code_mode, mcp, kind="CLI", source_name=source_name
        )
        if not isinstance(shell_enabled, bool):
            raise ValueError(f"CLI {name!r}: shell must be a boolean")
        check_interfaces(name, shell_enabled, code_mode, mcp)
        validated = self._validate_config(name, spec, config)
        install = CLIInstall(
            name=name,
            cli=spec,
            config=validated,
            client=self._prepared(spec.client(validated), spec.source),
            shell_enabled=shell_enabled,
            source_name=source_name if source_name != name else None,
            code_mode=code_mode,
            mcp=mcp,
        )
        self._register(install)
        return install

    def install_source(
        self,
        name: str,
        source: StructuredSource,
        config: Mapping[str, JsonValue] | BaseModel | None,
        *,
        code_mode: bool = True,
        mcp: bool | None = None,
        source_name: str | None = None,
    ) -> StructuredInstall:
        if mcp is None:
            mcp = isinstance(source, MCPSource)
        kind = "MCP server" if isinstance(source, MCPSource) else "tool"
        self._check_install(
            name, code_mode, mcp, kind=kind, source_name=source_name
        )
        check_interfaces(name, False, code_mode, mcp)
        validated: MCPConfig | GraphQLConfig | OpenAPIConfig
        client: BackendClient
        try:
            if isinstance(source, MCPSource):
                validated = MCPConfig.model_validate(config)
                client = self._prepared(mcp_tools.MCPClient(validated), source)
            elif isinstance(source, GraphQLSource):
                from mirage.core.graphql.client import (  # noqa: PLC0415 - cold start
                    GraphQLClient,
                )

                validated = GraphQLConfig.model_validate(config)
                client = GraphQLClient(validated)
            else:
                from mirage.core.openapi.client import (  # noqa: PLC0415 - cold start
                    OpenAPIClient,
                )

                validated = OpenAPIConfig.model_validate(config)
                client = OpenAPIClient(validated)
        except ValidationError as exc:
            raise ValueError(
                f"{kind} {name!r}: {error_summary(exc)}"
            ) from None
        install = StructuredInstall(
            name=name,
            source_name=source_name if source_name != name else None,
            source=source,
            config=validated,
            client=client,
            code_mode=code_mode,
            mcp=mcp,
        )
        self._register(install)
        return install

    def machine_for(self, config: MCPConfig) -> MachineHandle | None:
        """The machine that runs an MCP server's command; None for a
        server reached by URL or a machine the workspace does not have.

        Args:
            config (MCPConfig): the server's config.
        """
        if config.machine is None:
            return None
        return self.machines.get(config.machine)

    def _prepared(
        self, client: BackendClient, source: StructuredSource | None
    ) -> BackendClient:
        """``client``, given the machine its MCP server's command runs on
        and what the server said it speaks as its tools were listed.

        Args:
            client (BackendClient): a new install's client.
            source (StructuredSource | None): what the install was made of.
        """
        if isinstance(client, mcp_tools.MCPClient):
            client.machine = self.machine_for(client.config)
            if isinstance(source, MCPSource):
                client.discover = source.discover
        return client

    def _check_install(
        self,
        name: str,
        code_mode: bool,
        mcp: bool,
        *,
        kind: str,
        source_name: str | None = None,
    ) -> None:
        if name in self._installs:
            raise ValueError(f"{kind} name {name!r} is already installed")
        key = source_name if source_name is not None else name
        check_source_name(key)
        if self.by_source(key) is not None:
            raise ValueError(f"tool {key!r} is already installed")
        self.check_name(name, kind)
        if not isinstance(code_mode, bool):
            raise ValueError(f"{kind} {name!r}: code_mode must be a boolean")
        if not isinstance(mcp, bool):
            raise ValueError(f"{kind} {name!r}: mcp must be a boolean")

    def _register(self, install: ToolInstall) -> None:
        install.client.join(
            [*self._peers(), *(i.client for i in self._installs.values())]
        )
        if self._clocks_bound:
            install.client.bind_clock(self._clock, id(install))
        self._installs[install.name] = install
        self._installs.revision = ToolRevision()

    def _validate_config(
        self,
        name: str,
        spec: CLI,
        config: Mapping[str, JsonValue] | BaseModel | None,
    ) -> BaseModel | dict[str, JsonValue] | None:
        """Validate an installation config against the spec's model.

        An instance of the spec's own ``config_model`` is taken as it is,
        since pydantic validated it when it was built. An instance of a
        subclass (a mount config such as ``GoogleDriveConfig`` handed to
        ``gws``) is narrowed to the fields ``config_model`` declares:
        kept whole, its extra fields would ride into every snapshot and
        copy, whose reinstall validates them as a mapping and refuses
        them. A subclass field the caller set is refused as an unknown
        key, as the mapping arm and the TypeScript twin refuse it, so a
        setting the CLI cannot honor is never dropped silently. Any other
        value that is not a mapping is refused by type, rather than
        having its iteration read as a list of unknown keys.

        Args:
            name (str): installed head word, for error attribution.
            spec (CLI): the program tree carrying ``config_model``.
            config (Mapping[str, JsonValue] | BaseModel | None): a raw
                config mapping, or an instance of ``config_model`` or
                of a subclass of it.
        """
        model = spec.config_model
        if model is not None and isinstance(config, model):
            if type(config) is model:
                return config
            unknown = config.model_fields_set - model.model_fields.keys()
            if unknown:
                names = ", ".join(sorted(unknown))
                raise ValueError(f"CLI {name!r}: unknown config keys: {names}")
            config = {
                field: getattr(config, field) for field in model.model_fields
            }
        if config is not None and not isinstance(config, Mapping):
            expected = (
                "a mapping"
                if model is None
                else f"a mapping or a {model.__name__}"
            )
            raise ValueError(
                f"CLI {name!r}: config must be {expected}, "
                f"got {type(config).__name__}"
            )
        if spec.script is not None:
            # A script spec has no config_model: the mapping passes
            # through as-is for the program to consume.
            return dict(config) if config else None
        if model is None:
            if config:
                raise ValueError(
                    f"CLI {name!r}: config given but "
                    f"{spec.spec.name!r} declares no config_model"
                )
            return None
        # Unknown keys fail loud (a typo'd YAML key must not be
        # silently ignored) unless the model itself opts into extras.
        if model.model_config.get("extra") != "allow":
            unknown = set(config or {}) - set(model.model_fields)
            if unknown:
                names = ", ".join(sorted(unknown))
                raise ValueError(f"CLI {name!r}: unknown config keys: {names}")
        # By field name, the spelling the unknown-key check and a narrowed
        # subclass instance both use, so an aliased field still installs.
        try:
            return model.model_validate(dict(config or {}), by_name=True)
        except ValidationError as exc:
            # An account CLI's config is where a fetched credential
            # lands, the same as a mount's, and the create route answers
            # `str(e)` as its 400 detail: pydantic's own rendering would
            # hand the refused value back. Field and type only, chain
            # cut, the way `build_vfs` reports its config class.
            raise ValueError(f"CLI {name!r}: {error_summary(exc)}") from None

    def bind_clocks(self) -> None:
        """Hand every install's client the workspace clock, once the
        workspace is built; an install made later takes it at once. Each
        install holds on its own, so removing one leaves another that
        shares its client holding.

        Raises:
            ValueError: another workspace holds a client on another
                clock; nothing stays bound.
        """
        try:
            for install in self._installs.values():
                install.client.bind_clock(self._clock, id(install))
        except BaseException:
            self.release_clocks()
            raise
        self._clocks_bound = True

    def release_clocks(self) -> None:
        """Let go of the workspace clock on every install's client, as
        the workspace closes or fails to come to be."""
        self._clocks_bound = False
        for install in self._installs.values():
            install.client.release_clock(id(install))

    async def uninstall(
        self, name: str, changed: Callable[[], None] | None = None
    ) -> None:
        """Remove an installed CLI now and close its client once the
        lines running on it and their output streams are done; its head
        word stops resolving (127) at once. After removal, cancellation
        waits for the client to close before its caller can release the
        connection.

        Args:
            name (str): installed head word.
            changed (Callable[[], None] | None): announce removal before
                waiting for active calls and output streams.
        """
        install = self._installs.pop(name, None)
        if install is None:
            raise KeyError(f"CLI name {name!r} is not installed")
        self._installs.revision = ToolRevision()
        identity = id(install)
        closing = asyncio.create_task(_retire(install, self._shutdown))
        self._retiring[identity] = closing
        try:
            if changed is not None:
                changed()
            await asyncio.shield(closing)
        except asyncio.CancelledError:
            await settle(closing)
            raise
        finally:
            if closing.done():
                self._retiring.pop(identity, None)

    async def close(self) -> None:
        """Close every install's client, including the ones still
        being removed, as the workspace closes; one failed close does not
        skip the rest.

        The workspace cancels its lines before this runs, so a line still
        on an install is unwinding: it gets ``ABORT_JOIN_SECONDS`` to
        finish before its client goes, rather than meeting a closed
        client mid-request, and no longer, so one that never settles
        cannot hold the workspace open. Each close is a tracked task, as
        a removal is, so a caller cancelled mid-close leaves it running
        and a retried close waits for it.
        """
        shutdown, self._shutdown = self._shutdown, asyncio.Event()
        shutdown.set()
        installs = list(self._installs.values())
        self._installs.clear()
        self._installs.revision = ToolRevision()
        for install in installs:
            self._retiring[id(install)] = asyncio.create_task(
                _close_after_grace(install)
            )
        closing = list(self._retiring.items())
        results = await asyncio.gather(
            *(asyncio.shield(task) for _, task in closing),
            return_exceptions=True,
        )
        for identity, task in closing:
            if task.done():
                self._retiring.pop(identity, None)
        failures = [r for r in results if isinstance(r, BaseException)]
        if failures:
            raise (
                failures[0]
                if len(failures) == 1
                else BaseExceptionGroup("CLI close failed", failures)
            )

    def for_call(self, install: CLIInstall) -> "ToolRegistry":
        """Bind a tool's literal command to its original install, even if hidden.

        Args:
            install (CLIInstall): the exact registration bound to the call.
        """
        view = copy.copy(self)
        view._invoked = install
        return view

    @property
    def invoked_name(self) -> str | None:
        """The head reserved for this tool call, even after removal."""
        return self._invoked.name if self._invoked is not None else None

    def get(self, name: str) -> CLIInstall | None:
        """Look up an installation by head word.

        Args:
            name (str): candidate head word.
        """
        install = self._installs.get(name)
        if self._invoked is not None and self._invoked.name == name:
            return self._invoked if install is self._invoked else None
        if isinstance(install, CLIInstall) and install.shell_enabled:
            return install
        return None

    def by_source(self, name: str) -> ToolInstall | None:
        return next(
            (i for i in self._installs.values() if tool_name(i) == name), None
        )

    def registration(self, name: str) -> ToolInstall | None:
        """Look up a command or a native server without copying the catalog.

        Args:
            name (str): registration name.
        """
        return self._installs.get(name)

    @property
    def revision(self) -> ToolRevision:
        return self._installs.revision

    def registrations(self) -> dict[str, ToolInstall]:
        """Snapshot of every tool registration."""
        return dict(self._installs)

    def items(self) -> dict[str, CLIInstall]:
        """Snapshot of the installed CLIs keyed by head word."""
        return {
            name: install
            for name, install in self._installs.items()
            if isinstance(install, CLIInstall) and install.shell_enabled
        }

    def names(self) -> frozenset[str]:
        """The installed head words."""
        return frozenset(self.items())


async def _retire(install: ToolInstall, shutdown: asyncio.Event) -> None:
    idle = asyncio.create_task(install.activity.wait())
    stopping = asyncio.create_task(shutdown.wait())
    try:
        done, _ = await asyncio.wait(
            {idle, stopping}, return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        idle.cancel()
        stopping.cancel()
        await asyncio.gather(idle, stopping, return_exceptions=True)
    try:
        if idle in done:
            await install.client.close()
        else:
            await _close_after_grace(install)
    finally:
        install.client.release_clock(id(install))


async def _close_after_grace(install: ToolInstall) -> None:
    idle = asyncio.ensure_future(install.activity.wait())
    try:
        await asyncio.wait({idle}, timeout=ABORT_JOIN_SECONDS)
    finally:
        idle.cancel()
        await asyncio.gather(idle, return_exceptions=True)
    try:
        await install.client.close()
    finally:
        install.client.release_clock(id(install))
