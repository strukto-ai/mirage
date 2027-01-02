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

import importlib
import logging
import tempfile
from collections import Counter
from collections.abc import Mapping
from contextlib import AbstractAsyncContextManager
from dataclasses import replace
from pathlib import Path, PurePosixPath
from typing import Any, Protocol, cast, get_args

from pydantic import BaseModel

from mirage.auth.input import validate_http_auth_input
from mirage.cache.file.config import CacheConfig
from mirage.cache.file.entry import CacheEntry
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.file.utils import token_or_none
from mirage.commands.cli.functions.build import functions_cli
from mirage.commands.cli.graphql.constants import NAME as GRAPHQL_NAME
from mirage.commands.cli.mcp.constants import NAME as MCP_NAME
from mirage.commands.cli.mcp.types import MCPSource, MCPTool
from mirage.commands.cli.openapi.constants import NAME as OPENAPI_NAME
from mirage.commands.cli.specs import cli_spec_for, known_cli_names
from mirage.commands.cli.types import CLI, StructuredSource
from mirage.commands.spec.types import CommandSpec
from mirage.concurrency.limiter import run_blocking
from mirage.core.disk.utils import open_regular
from mirage.core.graphql.types import GraphQLOperation, GraphQLSource
from mirage.core.history.constants import HISTORY_PREFIX
from mirage.core.openapi.types import (
    OpenAPIBinding,
    OpenAPIOperation,
    OpenAPISource,
)
from mirage.execution.job import JobHandle, JobState, JobTable
from mirage.execution.line.types import Line, LineState
from mirage.execution.process.config import ProcessPermissions
from mirage.execution.process.table import ProcessTable
from mirage.execution.process.types import Process, ProcessState
from mirage.execution.serde import (
    line_from_fields,
    line_to_fields,
    process_from_fields,
    process_to_fields,
)
from mirage.execution.types import LineId, ProcessId
from mirage.io.config import IOConfig
from mirage.io.network import NetworkSetting
from mirage.machine.sync.config import check_mount_sync, dump_mount_sync
from mirage.machine.sync.validation import (
    validate_sync_narrowing,
    validate_sync_profile,
)
from mirage.observe.constants import (
    EVENT_CLEAR,
    EVENT_COMMAND,
    EVENT_DELETE,
    EVENT_RESULT,
)
from mirage.observe.observer import Observer
from mirage.policy.builtin.output_cap import command_limits_to_json
from mirage.policy.policies import Policies
from mirage.policy.profile import (
    CompiledProfile,
    ProfilePolicies,
    SessionProfile,
    profile_from_dict,
    profile_to_dict,
)
from mirage.runtime.constants import IN_PROCESS
from mirage.runtime.types import CodeMode, Language, ScriptSource
from mirage.secrets.config import SecretSource
from mirage.secrets.sources import (
    config_holds_pointer,
    resolve_config_secrets,
    resolve_sources_for,
)
from mirage.shell.console import (
    Channel,
    ConsoleChunk,
    JobConsole,
    RAMConsoleStore,
    exit_outcome,
    killed_outcome,
)
from mirage.shell.constants import BIN_PREFIX
from mirage.shell.variable import ShellVar
from mirage.types import (
    DEFAULT_READ_SPEC,
    JsonObject,
    JsonValue,
    Limit,
    MountMode,
    VFSName,
    WritePolicy,
)
from mirage.utils.loader import SCRIPT_MODULE_NAME
from mirage.utils.path import norm_dir
from mirage.version import __version__
from mirage.vfs.base import VFS
from mirage.vfs.registry import (
    REGISTRY,
    VFSEntry,
    is_vfs_class,
    resolve_class,
    resolve_entry,
    unknown_kwargs,
)
from mirage.vfs.secrets import (
    has_redacted_secret,
    redacted_config_dump,
    revealed_config_dump,
    vfs_state_requires_override,
)
from mirage.workspace.code_mode.config import CodeModeLimits
from mirage.workspace.documentation.documents import Documents
from mirage.workspace.files import WorkspaceFiles
from mirage.workspace.mount.errors import WritePolicyError
from mirage.workspace.mount.namespace import Namespace, NodeMeta
from mirage.workspace.mount.read_policy import resolve_read_spec
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.mount.spec import Mount
from mirage.workspace.mount.write_policy import coerce_write_policy
from mirage.workspace.session.budget import check_env_fits
from mirage.workspace.session.manager import SessionManager
from mirage.workspace.session.resolve import (
    narrow,
    narrowing_of,
    stricter_modes,
)
from mirage.workspace.session.session import (
    SessionState,
    vars_from_fields,
    vars_to_fields,
)
from mirage.workspace.session.shell_dirs import set_cwd
from mirage.workspace.snapshot.config import (
    MountArgs,
    index_config_dump,
    restore_index_config,
)
from mirage.workspace.snapshot.constants import FORMAT_VERSION, TOOL_SOURCES
from mirage.workspace.snapshot.drift import (
    capture_fingerprints,
    live_only_mount_prefixes,
)
from mirage.workspace.snapshot.keys import (
    CacheKey,
    GraphQLKey,
    JobKey,
    MCPKey,
    MountKey,
    OpenAPIKey,
    ScriptKey,
    StateKey,
    ToolKey,
    VFSStateKey,
)
from mirage.workspace.tools.registry import command_for, source_of, tool_name
from mirage.workspace.tools.types import (
    CLIInstall,
    ResolvedToolInterfaces,
    StructuredInstall,
    ToolInstall,
    ToolRegistration,
)

logger = logging.getLogger(__name__)


class WorkspaceLike(Protocol):
    """What a snapshot reads from a workspace and restores into it
    (``Workspace``)."""

    observer: Observer
    job_table: JobTable
    process_table: ProcessTable
    _session_mgr: SessionManager
    _implicit_root: bool
    _write_default: WritePolicy
    _documents: Documents
    _profiles: dict[str, SessionProfile]
    _default_profile_name: str | None
    _workspace_processes: ProcessPermissions | None

    @property
    def registry(self) -> MountRegistry: ...

    @property
    def network(self) -> NetworkSetting: ...

    @property
    def system_time(self) -> str | None: ...

    @property
    def code_mode(self) -> CodeMode: ...

    @property
    def cache(self) -> FileCacheMixin: ...

    @property
    def vfs(self) -> WorkspaceFiles: ...

    @property
    def namespace(self) -> Namespace: ...

    @property
    def policies(self) -> Policies: ...

    async def _forget_reads(self) -> None: ...

    async def lines(self) -> list[Line]: ...

    async def processes(self) -> list[Process]: ...

    async def _adopt_default_session(self, session_id: str) -> None: ...

    def _quiesced(self) -> AbstractAsyncContextManager[None]: ...


# A per-name override for restoring installed CLIs: a plain mapping is a
# fresh config (the spec resolves from the snapshot's registry key); a
# (spec, config) tuple carries a live spec too, which is how copy()
# shares directly installed programs.
ToolOverrides = dict[
    str, dict[str, Any] | tuple[str | CLI, dict[str, Any] | None]
]


def cli_config_dump(
    config: BaseModel | JsonObject | None, reveal: bool = False
) -> dict[str, Any] | None:
    """Serialize an installation's config for a snapshot.

    A model-backed config redacts (or reveals, for a same-process copy)
    its schema-declared secrets. A script install's config is an opaque
    mapping instead: with no ``config_model`` nothing declares which
    keys are secret, so it is captured verbatim rather than guessed at,
    and a script CLI that needs a credential reads it from a managed
    env var. The YAML loader refuses a secrets pointer in a script's
    config for exactly this reason (``ToolBlock``): resolved, the value
    would sit in this verbatim capture.

    Args:
        config (BaseModel | JsonObject | None): the validated
            install config.
        reveal (bool): reveal secrets instead of redacting them, which
            only a same-process copy does.
    """
    if config is None:
        return None
    if isinstance(config, BaseModel):
        return (
            revealed_config_dump(config)
            if reveal
            else redacted_config_dump(config)
        )
    return dict(config)


def cli_snapshot(install: ToolInstall) -> dict[str, Any]:
    """One installed tool and its enabled interfaces as snapshot state.

    A registry-resolvable program is persisted by name, because the
    spec is code that the loading process imports. A script install has
    no name to resolve (the spec is synthesized from a yaml ``script:``
    at load), so its embedded program rides along and ``load`` rebuilds
    the spec from it; without this the head word would resolve against
    the registry and fail.

    Args:
        install (ToolInstall): the registration being captured.
    """
    source = source_of(install)
    if isinstance(install, CLIInstall):
        spec = install.cli.spec.name
    elif isinstance(source, MCPSource):
        spec = MCP_NAME
    elif isinstance(source, GraphQLSource):
        spec = GRAPHQL_NAME
    else:
        spec = OPENAPI_NAME
    entry: dict[str, Any] = {
        ToolKey.NAME: tool_name(install),
        ToolKey.SPEC: spec,
        ToolKey.CONFIG: cli_config_dump(install.config),
    }
    if isinstance(install, StructuredInstall) and isinstance(
        source, MCPSource
    ):
        entry[ToolKey.MCP_ONLY] = True
        entry[ToolKey.MCP_ENABLED] = install.mcp
    else:
        if isinstance(install, StructuredInstall) or not install.shell_enabled:
            entry[ToolKey.SHELL_ENABLED] = False
        if install.mcp:
            entry[ToolKey.MCP_ENABLED] = True
    if install.source_name is not None:
        entry[ToolKey.ALIAS] = install.name
    if not install.code_mode or (
        isinstance(install, CLIInstall) and install.cli.program is not None
    ):
        entry[ToolKey.CODE_MODE] = install.code_mode
    if isinstance(source, MCPSource):
        entry[ToolKey.MCP] = {
            MCPKey.TITLE: source.title,
            **(
                {MCPKey.SERVER: source.server}
                if source.server is not None
                else {}
            ),
            MCPKey.TOOLS: [
                {
                    MCPKey.NAME: tool.name,
                    MCPKey.DESCRIPTION: tool.description,
                    MCPKey.INPUT_SCHEMA: dict(tool.input_schema),
                    MCPKey.ANNOTATIONS: dict(tool.annotations),
                    **(
                        {MCPKey.DEFINITION: dict(tool.definition)}
                        if tool.definition is not None
                        else {}
                    ),
                }
                for tool in source.tools
            ],
            MCPKey.RESOURCES: source.resources,
            MCPKey.PROMPTS: source.prompts,
            **(
                {MCPKey.DISCOVER: dict(source.discover)}
                if source.discover is not None
                else {}
            ),
        }
    elif isinstance(source, GraphQLSource):
        entry[ToolKey.GRAPHQL] = {
            GraphQLKey.DOCUMENT: source.document,
            GraphQLKey.OPERATIONS: [
                {
                    GraphQLKey.NAME: op.name,
                    GraphQLKey.OPERATION_ID: op.operation_id,
                    GraphQLKey.DESCRIPTION: op.description,
                    GraphQLKey.DOCUMENT: op.document,
                    GraphQLKey.SELECTION: op.selection,
                    GraphQLKey.WRITE: op.write,
                    GraphQLKey.INPUT_SCHEMA: dict(op.input_schema),
                    **(
                        {GraphQLKey.OUTPUT_SCHEMA: dict(op.output_schema)}
                        if op.output_schema is not None
                        else {}
                    ),
                }
                for op in source.operations
            ],
        }
    elif isinstance(source, OpenAPISource):
        entry[ToolKey.OPENAPI] = {
            OpenAPIKey.TITLE: source.title,
            OpenAPIKey.OPERATIONS: [
                {
                    OpenAPIKey.NAME: op.name,
                    OpenAPIKey.OPERATION_ID: op.operation_id,
                    OpenAPIKey.DESCRIPTION: op.description,
                    OpenAPIKey.METHOD: op.method,
                    OpenAPIKey.PATH: op.path,
                    OpenAPIKey.INPUT_SCHEMA: dict(op.input_schema),
                    **(
                        {OpenAPIKey.OUTPUT_SCHEMA: dict(op.output_schema)}
                        if op.output_schema is not None
                        else {}
                    ),
                    OpenAPIKey.BINDINGS: [
                        [
                            b.key,
                            b.location,
                            b.name,
                            b.style,
                            b.explode,
                            b.content_type,
                        ]
                        for b in op.bindings
                    ],
                    OpenAPIKey.BODY: op.body,
                }
                for op in source.operations
            ],
        }
    if isinstance(install, StructuredInstall):
        return entry
    if install.cli.program is not None:
        entry[ToolKey.PROGRAM] = install.cli.program
        entry[ToolKey.MACHINE] = install.cli.machine
    script = install.cli.script
    if script is not None:
        entry[ToolKey.SCRIPT] = {
            ScriptKey.SOURCE: script.source,
            ScriptKey.LANGUAGE: script.language,
            ScriptKey.MODULE: script.module,
        }
        entry[ToolKey.MACHINE] = install.cli.machine
        entry[ToolKey.RUNTIME] = install.cli.runtime
    if install.cli.functions is not None:
        entry[ToolKey.FUNCTIONS] = install.cli.functions.source
    return entry


def cli_spec_from_entry(
    entry: dict[str, Any],
    config: dict[str, Any] | None = None,
) -> str | CLI | StructuredSource:
    """Restore the source before the registry selects its interfaces.

    Args:
        entry (dict[str, Any]): one captured ``tools`` entry.
        config (dict[str, Any] | None): what it is built with, if not the
            saved one.

    Raises:
        ValueError: the captured script names a language no runtime can
            speak. The value comes from a file, so it is checked here
            rather than carried to the selector, which would report the
            workspace's machines for a language that never existed.
    """
    source = entry.get(ToolKey.MCP)
    if isinstance(source, dict):
        server = MCPSource(
            title=str(source[MCPKey.TITLE]),
            server=source.get(MCPKey.SERVER),
            resources=source.get(MCPKey.RESOURCES) is True,
            prompts=source.get(MCPKey.PROMPTS) is True,
            discover=source.get(MCPKey.DISCOVER),
            tools=tuple(
                MCPTool(
                    name=str(tool[MCPKey.NAME]),
                    description=str(tool[MCPKey.DESCRIPTION]),
                    input_schema=tool[MCPKey.INPUT_SCHEMA],
                    annotations=tool[MCPKey.ANNOTATIONS],
                    definition=tool.get(MCPKey.DEFINITION),
                )
                for tool in source[MCPKey.TOOLS]
            ),
        )
        if entry.get(ToolKey.SHELL_ENABLED) is False and not entry.get(
            ToolKey.MCP_ONLY
        ):
            return command_for(server, entry[ToolKey.NAME], True) or server
        return server
    queried = entry.get(ToolKey.GRAPHQL)
    if isinstance(queried, dict):
        from mirage.core.graphql.spec import (  # noqa: PLC0415 - cold start
            saved_source,
        )

        if config is None:
            config = entry.get(ToolKey.CONFIG)
        saved = GraphQLSource(
            document=str(queried[GraphQLKey.DOCUMENT]),
            operations=tuple(
                GraphQLOperation(
                    name=str(op[GraphQLKey.NAME]),
                    operation_id=str(op[GraphQLKey.OPERATION_ID]),
                    description=str(op[GraphQLKey.DESCRIPTION]),
                    document=str(op[GraphQLKey.DOCUMENT]),
                    selection=op[GraphQLKey.SELECTION],
                    write=op[GraphQLKey.WRITE] is True,
                    input_schema=op[GraphQLKey.INPUT_SCHEMA],
                    output_schema=op.get(GraphQLKey.OUTPUT_SCHEMA),
                )
                for op in queried[GraphQLKey.OPERATIONS]
            ),
        )
        return saved_source(saved, (config or {}).get("operations"))
    described = entry.get(ToolKey.OPENAPI)
    if isinstance(described, dict):
        return OpenAPISource(
            title=str(described[OpenAPIKey.TITLE]),
            operations=tuple(
                OpenAPIOperation(
                    name=str(op[OpenAPIKey.NAME]),
                    operation_id=op[OpenAPIKey.OPERATION_ID],
                    description=str(op[OpenAPIKey.DESCRIPTION]),
                    method=str(op[OpenAPIKey.METHOD]),
                    path=str(op[OpenAPIKey.PATH]),
                    input_schema=op[OpenAPIKey.INPUT_SCHEMA],
                    output_schema=op.get(OpenAPIKey.OUTPUT_SCHEMA),
                    bindings=tuple(
                        OpenAPIBinding(*binding)
                        for binding in op[OpenAPIKey.BINDINGS]
                    ),
                    body=op[OpenAPIKey.BODY],
                )
                for op in described[OpenAPIKey.OPERATIONS]
            ),
        )
    functions = entry.get(ToolKey.FUNCTIONS)
    if isinstance(functions, str):
        return functions_cli(functions)
    if ToolKey.PROGRAM in entry:
        return CLI(
            spec=CommandSpec(name=str(entry[ToolKey.SPEC])),
            program=entry[ToolKey.PROGRAM],
            machine=entry.get(ToolKey.MACHINE, IN_PROCESS),
        )
    script = entry.get(ToolKey.SCRIPT)
    name = str(entry[ToolKey.SPEC])
    if not isinstance(script, dict):
        # A snapshot saves a CLI under its name, so a code reference here
        # was never written by one.
        if ":" in name and name not in known_cli_names():
            raise ValueError(f"snapshot cli {name!r} is not a CLI's name")
        return name
    language = script.get(ScriptKey.LANGUAGE)
    if language not in get_args(Language):
        raise ValueError(
            f"snapshot cli {name!r}: unknown script language {language!r}"
        )
    return CLI(
        spec=CommandSpec(name=name),
        script=ScriptSource(
            str(script[ScriptKey.SOURCE]),
            language=cast(Language, language),
            module=bool(script.get(ScriptKey.MODULE)),
        ),
        machine=entry.get(ToolKey.MACHINE, IN_PROCESS),
        runtime=entry.get(ToolKey.RUNTIME),
    )


def _refuse_machine_changes(ws: WorkspaceLike) -> None:
    """Refuse a snapshot or restore while a machine holds changes under a
    ``sync: never`` mount: the store's copy of those paths is stale, and a
    restore would write under them.

    Args:
        ws (WorkspaceLike): the workspace.

    Raises:
        DirtyOnMachineError: a machine changed something under a mount.
    """
    for entry in ws.registry.mounts():
        if entry.machine_changes is not None:
            entry.machine_changes.check(entry.prefix)


async def to_state_dict(ws: WorkspaceLike) -> dict[str, Any]:
    _refuse_machine_changes(ws)
    auto_prefixes = {
        "/dev/",
        norm_dir(HISTORY_PREFIX),
        norm_dir(BIN_PREFIX),
    }

    mounted = ws.registry.mounts()
    for mount in mounted:
        await mount.ensure_ready()
    mounts_state = []
    for idx, m in enumerate(
        mt
        for mt in mounted
        if mt.prefix not in auto_prefixes and mt.vfs.name != "document"
    ):
        async with m.use():
            # Disk walks the host tree, redis answers over a blocking
            # client and sql reads its database synchronously, so none
            # runs on the loop.
            vfs_state = (
                await run_blocking(m.vfs.get_state)
                if m.vfs.name in (VFSName.DISK, VFSName.REDIS, VFSName.SQL)
                else m.vfs.get_state()
            )
        row: dict[str, Any] = {
            MountKey.INDEX: idx,
            MountKey.PREFIX: m.prefix,
            MountKey.MODE: m.mode.value,
            MountKey.READ: m.read.policy.value,
            MountKey.TTL: m.read.ttl,
            MountKey.WRITE: m.write.value,
            MountKey.VFS_CLASS: f"{type(m.vfs).__module__}.{type(m.vfs).__name__}",
            MountKey.VFS_REF: m.vfs_ref,
            MountKey.INDEX_CONFIG: index_config_dump(m.index_config),
            MountKey.VFS_STATE: vfs_state,
        }
        if m.sync is not None:
            row[MountKey.SYNC] = dump_mount_sync(m.sync)
            row[MountKey.VFS_STATE] = {
                **vfs_state,
                VFSStateKey.NEEDS_OVERRIDE: True,
            }
        # The scratch root nobody mounted keeps its files across the
        # round trip, and a load marks it the scratch root again.
        if ws._implicit_root and m.prefix == "/":
            row[MountKey.ANCHOR] = True
        if m.command_limits:
            row[MountKey.COMMAND_LIMITS] = command_limits_to_json(
                m.command_limits
            )
        mounts_state.append(row)

    # Only a RAM cache holds entries the snapshot can carry; a Redis
    # cache lives outside the workspace and is skipped on both sides
    # (see `_restore_cache`), as TypeScript's `toStateDict` does.
    cache = ws.cache
    cache_entries = (
        [
            {
                CacheKey.KEY: k,
                CacheKey.DATA: cache._store.files.get(k, b""),
                CacheKey.FINGERPRINT: e.fingerprint,
                CacheKey.TTL: e.ttl,
                CacheKey.CACHED_AT: e.cached_at,
                CacheKey.SIZE: e.size,
            }
            for k, e in cache._entries.items()
            if e.has_bytes
        ]
        if isinstance(cache, RAMFileCacheStore)
        else []
    )

    history_events = [
        e
        for e in await ws.observer.events()
        if e.get("type")
        in (EVENT_COMMAND, EVENT_RESULT, EVENT_CLEAR, EVENT_DELETE)
    ]

    tools_state = [
        cli_snapshot(install)
        for install in ws.registry.tools.registrations().values()
    ]

    # The lists live in the job store, where other workspaces on it add
    # jobs this one has not read yet. A killed job is finished only once
    # its console ended: its runner may still leave output and a status.
    for s in ws._session_mgr.list():
        await ws.job_table.sync(s.session_id)
    finished_jobs = [
        await _job_to_dict(j)
        for j in ws.job_table.all_jobs()
        if j.state != JobState.RUNNING
        and (j.process is None or j.console.finished)
    ]
    finished_lines = [
        line_to_fields(line)
        for line in await ws.lines()
        if line.state == LineState.EXITED
    ]
    finished_processes = [
        process_to_fields(process)
        for process in await ws.processes()
        if process.state == ProcessState.EXITED
    ]

    if mounted != ws.registry.mounts() or any(m.retiring for m in mounted):
        raise RuntimeError("mounts changed during snapshot")
    fingerprints = capture_fingerprints(ws.vfs.records, ws.registry)
    live_only_mounts = live_only_mount_prefixes(ws.registry, ws._implicit_root)

    return {
        StateKey.VERSION: FORMAT_VERSION,
        StateKey.IO: ws.registry.io.model_dump(),
        StateKey.WRITE: ws._write_default.value,
        StateKey.MIRAGE_VERSION: __version__,
        StateKey.MOUNTS: mounts_state,
        StateKey.SESSIONS: [s.to_dict() for s in ws._session_mgr.list()],
        StateKey.ENV: vars_to_fields(ws._session_mgr.seed_vars),
        StateKey.DEFAULT_SESSION_ID: ws._session_mgr.default_id,
        StateKey.CACHE: {
            CacheKey.LIMIT: cache.cache_limit,
            CacheKey.MAX_DRAIN_BYTES: cache.max_drain_bytes,
            CacheKey.ENTRIES: cache_entries,
        },
        StateKey.HISTORY: history_events,
        StateKey.TOOLS: tools_state,
        StateKey.JOBS: finished_jobs,
        StateKey.LINES: finished_lines,
        StateKey.PROCESS_RECORDS: finished_processes,
        StateKey.FINGERPRINTS: fingerprints,
        StateKey.LIVE_ONLY_MOUNTS: live_only_mounts,
        StateKey.NODES: {
            path: meta.to_fields()
            for path, meta in ws.namespace.stored_nodes().items()
        },
        # The profile table and the limits are what every session here
        # runs under: a load built without them ran each one unconfined.
        StateKey.PROFILES: {
            name: profile_to_dict(profile)
            for name, profile in ws._profiles.items()
        },
        StateKey.PROFILE: ws._default_profile_name,
        StateKey.PROCESSES: (
            None
            if ws._workspace_processes is None
            else ws._workspace_processes.model_dump(
                mode="json", exclude_unset=True
            )
        ),
        StateKey.COMMAND_LIMITS: command_limits_to_json(
            ws.registry.command_limits
        ),
        StateKey.MAX_BODY_BYTES: ws.registry.body_limit,
        StateKey.MAX_MEMORY: (
            None if ws.registry.memory is None else ws.registry.memory.limit
        ),
        StateKey.MAX_ENV: ws.registry.max_env,
        StateKey.NETWORK: (
            ws.network if isinstance(ws.network, bool) else dict(ws.network)
        ),
        StateKey.SYSTEM_TIME: ws.system_time,
        StateKey.CODE_MODE: ws.code_mode,
        StateKey.CODE_MODE_LIMITS: ws.registry.code_mode_limits.model_dump(),
    }


def check_format_version(state: dict[str, Any]) -> None:
    """Refuse a snapshot this loader cannot read.

    The loader reads every key its own format writes with no default, so
    any other version is refused here rather than by a bare KeyError.

    Both entry points run it. ``build_mount_args`` builds a workspace from the
    state; ``apply_state_dict`` restores into one that already exists,
    and is what ``version checkout``, ``version restore`` and the agent
    sandbox's hydrate call. Checking in one entry point only would refuse
    the same bytes through ``Workspace.load`` and half-restore them
    through a checkout.

    Args:
        state (dict[str, Any]): the snapshot state.

    Raises:
        ValueError: the snapshot is in another format than this
            loader's, older or newer.
    """
    saved_version = state.get(StateKey.VERSION)
    # A newer snapshot may carry keys this loader would drop.
    if saved_version != FORMAT_VERSION:
        shown = "unversioned" if saved_version is None else f"v{saved_version}"
        raise ValueError(
            f"snapshot format {shown} not supported "
            f"(loader expects v{FORMAT_VERSION}); "
            "regenerate via `mirage workspace snapshot`"
        )


def check_saved_entries(state: dict[str, Any]) -> None:
    """Refuse entries no workspace saves: two mounts at one prefix, two
    tools or sessions under one name, or a tool with two sources. Both
    would be read, where whoever judges the state sees one of them. Both
    entry points run it, as they do ``check_format_version``.

    Args:
        state (dict[str, Any]): the snapshot state.

    Raises:
        ValueError: such an entry.
    """
    tools = state[StateKey.TOOLS]
    for what, names in (
        (
            "mount",
            [norm_dir(m[MountKey.PREFIX]) for m in state[StateKey.MOUNTS]],
        ),
        ("tool", [tool[ToolKey.NAME] for tool in tools]),
        ("session", [s["session_id"] for s in state[StateKey.SESSIONS]]),
    ):
        twice = sorted(name for name, n in Counter(names).items() if n > 1)
        if twice:
            raise ValueError(f"the snapshot saves a {what} twice: {twice}")
    for tool in tools:
        sources = [key.value for key in TOOL_SOURCES if key in tool]
        if len(sources) > 1:
            raise ValueError(
                f"snapshot tool {tool[ToolKey.NAME]!r} has more than one "
                f"source: {sources}"
            )
        for key, kind in {**TOOL_SOURCES, ToolKey.CONFIG: dict | None}.items():
            if key in tool and not isinstance(tool[key], kind):
                raise ValueError(
                    f"snapshot tool {tool[ToolKey.NAME]!r} has a malformed "
                    f"{key.value}"
                )


async def resolve_tool_overrides(
    state: dict[str, Any],
    tools: ToolOverrides | None,
    declared: Mapping[str, SecretSource | Mapping[str, Any]] | None,
) -> ToolOverrides | None:
    """The CLI overrides a restore takes, each config's pointers read as a
    config's ``tools`` are: against the declarations the restored workspace
    runs with, which are built only when a config names a pointer.

    An override names a CLI the snapshot holds; any other name would be
    dropped by the restore, which installs the snapshot's CLIs only. A
    config no model declares (a script's, or a CLI's with no
    ``config_model``) is opaque and written into every snapshot as it
    is, so a pointer in one is refused, as the config loader refuses it.
    The model is read from the live spec where the override carries one,
    else from the spec the snapshot's entry restores.

    Args:
        state (dict[str, Any]): the snapshot being restored.
        tools (ToolOverrides | None): the per-name tool overrides.
        declared (Mapping[str, SecretSource | Mapping[str, Any]] | None):
            the `secrets:` block the restored workspace runs with.

    Raises:
        ValueError: an override names a CLI the snapshot does not hold,
            or holds a pointer in a config no model declares.
    """
    if not tools:
        return tools
    entries = {entry[ToolKey.NAME]: entry for entry in state[StateKey.TOOLS]}
    unknown = sorted(set(tools) - set(entries))
    if unknown:
        raise ValueError(
            "Workspace.load: tools= names CLIs the snapshot does not hold: "
            f"{unknown}"
        )
    holding: dict[str, dict[str, Any]] = {}
    for name, override in tools.items():
        spec, config = (
            override if isinstance(override, tuple) else (None, override)
        )
        if config is None:
            continue
        pointers = config_holds_pointer(config)
        if not pointers and config.get("auth") is None:
            continue
        cli = spec if spec is not None else cli_spec_from_entry(entries[name])
        if isinstance(cli, str):
            cli = cli_spec_for(cli)
        source = cli.source if isinstance(cli, CLI) else cli
        if source is not None:
            validate_http_auth_input(config)
        if not pointers:
            continue
        if isinstance(
            source, (OpenAPISource, GraphQLSource)
        ) and config_holds_pointer(
            {
                key: config.get(key)
                for key in (
                    "spec",
                    "base_url",
                    "baseUrl",
                    "schema_sdl",
                    "schemaSdl",
                )
            }
        ):
            raise ValueError(
                "tool source must be public. Put credentials in config.auth"
            )
        if isinstance(cli, CLI) and cli.config_model is None:
            opaque = (
                "a script's config"
                if cli.script is not None
                else "a config no model declares"
            )
            raise ValueError(
                f"tools entry {name!r}: {opaque} is opaque and a pointer in "
                "it would be written into every snapshot; read the "
                "credential from a managed env var instead"
            )
        holding[name] = config
    if not holding:
        return tools
    sources = await resolve_sources_for(declared, list(holding.values()))
    resolved: ToolOverrides = dict(tools)
    for name, config in holding.items():
        read = await resolve_config_secrets(
            config, sources, f"tools.{name}.config"
        )
        override = tools[name]
        resolved[name] = (
            (override[0], read) if isinstance(override, tuple) else read
        )
    return resolved


def _saved_write_policy(
    value: JsonValue, prefix: str | None = None
) -> WritePolicy:
    """Require an explicit policy before the mount coercer applies defaults.

    Args:
        value (JsonValue): the policy from the snapshot.
        prefix (str | None): the saved mount, or None for the workspace.
    """
    if value is None or value == "":
        missing = (
            "the snapshot is missing its workspace write policy"
            if prefix is None
            else f"mount {prefix!r} is missing its write policy"
        )
        raise WritePolicyError(
            f"Workspace.load: {missing}; regenerate the snapshot"
        )
    if not isinstance(value, str) and type(value) not in (int, float):
        raise WritePolicyError("unknown write policy; expected a policy name")
    return coerce_write_policy(str(value))


def build_mount_args(
    state: dict[str, Any],
    mounts: dict[str, Any] | None = None,
    tools: ToolOverrides | None = None,
) -> MountArgs:
    """Translate a state dict into Workspace constructor inputs.

    Validates that every mount with redacted secrets has a VFS
    override, and every CLI installed with a redacted config has a
    fresh config override.
    Does NOT construct a Workspace — that's the caller's job.

    Args:
        state (dict[str, Any]): the snapshot state.
        mounts (dict[str, Any] | None): ``{prefix: VFS | Mount}``
            overrides.
        tools (ToolOverrides | None): per-name tool overrides.

    Raises:
        ValueError: if any redacted mount or CLI lacks an override, or
            if the snapshot is from an unsupported format version.
    """
    check_format_version(state)
    check_saved_entries(state)

    overrides = {norm_dir(k): v for k, v in (mounts or {}).items()}

    builds: dict[int, tuple[type, VFSEntry | None]] = {}
    missing: list[str] = []
    for position, m in enumerate(state[StateKey.MOUNTS]):
        if overrides.get(norm_dir(m[MountKey.PREFIX])) is not None:
            continue
        build = _saved_vfs_build(m)
        if build is None:
            missing.append(m[MountKey.PREFIX])
        else:
            builds[position] = build
    if missing:
        raise ValueError(
            "Workspace.load: mounts= must include overrides for: "
            f"{missing}. A listed mount was saved with redacted "
            "credentials, asked to be handed back live (needs_override), "
            "or names a class this process cannot import; register the "
            "class (register_vfs) or pass a live instance."
        )

    cli_overrides = tools or {}
    cli_entries = state[StateKey.TOOLS]
    missing_clis = [
        e[ToolKey.NAME]
        for e in cli_entries
        if has_redacted_secret(e[ToolKey.CONFIG])
        and e[ToolKey.NAME] not in cli_overrides
    ]
    if missing_clis:
        raise ValueError(
            "Workspace.load: tools= must include fresh configs for: "
            f"{missing_clis}. These CLIs were saved with redacted "
            "config secrets."
        )

    mount_args: dict[str, Mount] = {}
    anchored = False
    for position, m in enumerate(state[StateKey.MOUNTS]):
        prefix = norm_dir(m[MountKey.PREFIX])
        override = overrides.get(prefix)
        # The saved scratch root is restored like any prefix, then marked.
        root = prefix == "/" and m.get(MountKey.ANCHOR) is True
        anchored = anchored or root
        # A prefix carries the label of what supplied its VFS, so a
        # second round trip rebuilds through the same entry point.
        if override is not None:
            prov, ref = _placed_vfs(override, m)
        else:
            prov = _construct_vfs(m, *builds[position])
            ref = m[MountKey.VFS_REF]
        # Named, never `.get(default)` and never a bare subscript: a
        # default would silently change a mount that was saved
        # otherwise, and `KeyError: 'read'` names neither the mount nor
        # the fix. TypeScript refuses it here too.
        if MountKey.READ not in m or MountKey.TTL not in m:
            raise ValueError(
                f"Workspace.load: mount {m[MountKey.PREFIX]!r} is missing "
                "its read policy; regenerate the snapshot"
            )
        # Through the coercer, so a junk policy or a null/non-positive
        # bound is refused here rather than restoring a mount whose
        # bound can never expire.
        read = resolve_read_spec(m[MountKey.READ], m[MountKey.TTL])
        # The saved policy belongs to the backend that was saved. A mount
        # handed back through `mounts=` -- which a redacted-credential
        # mount *must* be -- may be a different backend entirely, and
        # carrying `fresh` onto one that cannot revalidate would refuse
        # the restore. The override keeps its own
        # policy, else the default; TypeScript applies the same rule to
        # its stand-in.
        if override is not None:
            read = (
                override.read
                if isinstance(override, Mount) and override.read is not None
                else DEFAULT_READ_SPEC
            )
        # The saved policy survives an override, as `mode` does.
        write = _saved_write_policy(m.get(MountKey.WRITE), m[MountKey.PREFIX])
        asked = (
            coerce_write_policy(override.write)
            if isinstance(override, Mount) and override.write is not None
            else None
        )
        if asked is not None and asked is not write:
            raise WritePolicyError(
                f"Workspace.load: mount {m[MountKey.PREFIX]!r} was saved "
                f"write: {write.value}; the override asks write: "
                f"{asked.value}"
            )
        sync = (
            check_mount_sync(m[MountKey.SYNC]) if MountKey.SYNC in m else None
        )
        if (
            isinstance(override, Mount)
            and override.sync is not None
            and check_mount_sync(override.sync) != sync
        ):
            raise ValueError(
                f"Workspace.load: mount {m[MountKey.PREFIX]!r} override "
                "sync settings differ from the saved snapshot"
            )
        # The mount's own limits, its "@all" walk_limit among them, come back
        # as saved unless the override names its own.
        limits = (
            override.command_limits
            if isinstance(override, Mount) and override.command_limits
            else {
                name: Limit.model_validate(limit)
                for name, limit in m.get(MountKey.COMMAND_LIMITS, {}).items()
            }
        )
        mount_args[m[MountKey.PREFIX]] = Mount(
            vfs=prov,
            mode=MountMode(m[MountKey.MODE]),
            read=read,
            write=write,
            command_limits=limits,
            vfs_ref=ref,
            sync=sync,
            index=restore_index_config(
                m[MountKey.INDEX_CONFIG],
                override.index if isinstance(override, Mount) else None,
                prefix,
            ),
        )

    cli_args: dict[str, ToolRegistration] = {}
    for e in cli_entries:
        override = cli_overrides.get(e[ToolKey.NAME])
        spec: str | CLI | StructuredSource
        if isinstance(override, tuple):
            # copy() shares the live spec alongside the revealed config,
            # so a directly installed (never registry-named) spec
            # survives the round trip like a shared live VFS.
            spec, config = override
        else:
            config = (
                override if override is not None else e.get(ToolKey.CONFIG)
            )
            spec = cli_spec_from_entry(e, config)
        if (
            isinstance(spec, (str, CLI))
            and ToolKey.CODE_MODE not in e
            and ToolKey.MCP_ENABLED not in e
            and ToolKey.SHELL_ENABLED not in e
            and ToolKey.MCP_ONLY not in e
            and ToolKey.ALIAS not in e
        ):
            cli_args[e[ToolKey.NAME]] = ToolRegistration(
                spec=spec, config=config
            )
            continue
        cli_args[e[ToolKey.NAME]] = ToolRegistration(
            spec=spec,
            config=config,
            interfaces=ResolvedToolInterfaces(
                code_mode=e.get(
                    ToolKey.CODE_MODE,
                    not isinstance(spec, CLI) or spec.program is None,
                ),
                mcp=e.get(ToolKey.MCP_ENABLED, False),
                shell=e.get(
                    ToolKey.SHELL_ENABLED, not e.get(ToolKey.MCP_ONLY)
                ),
                alias=e.get(ToolKey.ALIAS, e[ToolKey.NAME]),
            ),
        )

    saved_cache = state[StateKey.CACHE]
    return MountArgs(
        mount_args=mount_args,
        default_session_id=state[StateKey.DEFAULT_SESSION_ID],
        tools=cli_args or None,
        write_default=_saved_write_policy(state.get(StateKey.WRITE)),
        anchored=anchored,
        io=IOConfig.model_validate(state[StateKey.IO]),
        command_limits={
            name: Limit.model_validate(limit)
            for name, limit in state[StateKey.COMMAND_LIMITS].items()
        },
        profiles={
            name: profile_from_dict(doc)
            for name, doc in state[StateKey.PROFILES].items()
        },
        profile=state[StateKey.PROFILE],
        processes=(
            ProcessPermissions.model_validate(state[StateKey.PROCESSES])
            if state[StateKey.PROCESSES] is not None
            else None
        ),
        max_memory=state[StateKey.MAX_MEMORY],
        max_env=state[StateKey.MAX_ENV],
        max_body_bytes=state[StateKey.MAX_BODY_BYTES],
        network=state[StateKey.NETWORK],
        system_time=state[StateKey.SYSTEM_TIME],
        code_mode=state[StateKey.CODE_MODE],
        code_mode_limits=CodeModeLimits.model_validate(
            state[StateKey.CODE_MODE_LIMITS]
        ),
        cache=(
            CacheConfig(
                limit=saved_cache[CacheKey.LIMIT],
                max_drain_bytes=saved_cache[CacheKey.MAX_DRAIN_BYTES],
            )
            if saved_cache[CacheKey.LIMIT]
            else None
        ),
    )


def check_restored_sync(
    args: MountArgs,
    state: dict[str, Any],
    recorded: bool,
    built_for_state: bool,
) -> None:
    """Refuse incompatible saved restrictions before constructing mounts.

    Args:
        args (MountArgs): the effective mounts and saved profiles.
        state (dict[str, Any]): the snapshot state.
        recorded (bool): the saved profile table is in use.
        built_for_state (bool): the saved sessions' full restrictions land.
    """
    prefixes = [
        prefix
        for prefix, mount in args.mount_args.items()
        if isinstance(mount, Mount) and mount.sync is not None
    ]
    if not prefixes:
        return
    if recorded:
        for name, profile in args.profiles.items():
            validate_sync_profile(name, profile, prefixes)
    for data in state[StateKey.SESSIONS]:
        fields = SessionState.from_dict(data)
        effective = (
            narrowing_of(fields)
            if built_for_state
            else CompiledProfile(
                policies=ProfilePolicies(mount_modes=fields.mount_modes)
            )
        )
        validate_sync_narrowing(
            f"session {fields.session_id!r}", effective, prefixes
        )


async def apply_state_dict(
    ws: WorkspaceLike,
    state: dict[str, Any],
    *,
    replace_cache: bool = False,
    built_for_state: bool = False,
    shared: frozenset[str] = frozenset(),
) -> None:
    """Restore post-construction state into an already-built Workspace.

    Restores: VFS load_state (content, fresh disk root, etc.),
    sessions, cache entries, history, finished jobs. Drops the target's
    VFS.md and SKILL.md bindings, which a snapshot never carries.

    Workspace must already have its mounts constructed via the args
    from build_mount_args. This function constructs nothing.

    Every session table and the env template are read first
    (``_read_restored_state``), and each table checked against
    ``max_env``, before any mount, session or template lands, so a
    failure aborts the load with the workspace as it was. A snapshot
    mount with no mount at that exact prefix here is not restored and is
    reported at warning level.

    Args:
        ws (WorkspaceLike): the target workspace.
        state (dict[str, Any]): the snapshot state.
        replace_cache (bool): drop the live cache once the tables are
            read, ahead of the mounts' load_state, so the snapshot's
            entries are all that is left. A checkout onto a running
            workspace asks for this; a workspace built for the state
            has nothing to drop. It sits after the tables, so a failed
            checkout keeps the cache and its reads are not sent back to
            an origin that may have moved.
        built_for_state (bool): the workspace was just built from this
            state, under its profile table, and has run nothing: each
            session then lands the narrowing and ask decisions its table
            recorded, as a stored record hydrates. A checkout onto a
            running workspace keeps its own sessions' narrowing and
            decisions, and a table's mount caps only narrow them.
        shared (frozenset[str]): the prefixes whose mount a copy shares
            with its origin. Their content is already there, so no
            state is loaded into them.
    """
    check_format_version(state)
    check_saved_entries(state)
    _refuse_machine_changes(ws)
    sessions, seed_vars = _read_restored_state(state)
    manager = ws._session_mgr
    prefixes = [
        entry.prefix
        for entry in ws.registry.mounts()
        if entry.sync is not None
    ]
    default_sid = state[StateKey.DEFAULT_SESSION_ID]
    for fields in sessions:
        check_env_fits(fields, ws.registry.max_env)
        if not prefixes:
            continue
        sid = fields.session_id
        if built_for_state:
            effective = narrowing_of(fields)
        else:
            prior_id = (
                manager.default_id
                if sid == default_sid and not manager.has(sid)
                else sid
            )
            effective = (
                narrowing_of(manager.get(prior_id))
                if manager.has(prior_id)
                else manager.default_profile or CompiledProfile()
            )
            effective = replace(
                effective,
                policies=replace(
                    effective.policies,
                    mount_modes=stricter_modes(
                        effective.policies.mount_modes, fields.mount_modes
                    ),
                ),
            )
        validate_sync_narrowing(f"session {sid!r}", effective, prefixes)
    # A snapshot holds no document bindings, so a load into a live
    # workspace drops its own: one left in place would shadow a file the
    # snapshot restores at the same path.
    await ws._documents.clear()
    if replace_cache:
        await ws.cache.clear()
    # load_state runs for ALL mounts (overridden too), so disk content
    # is written into the new root, redis content into the new URL, etc.
    # Cred-only mounts (S3 et al.) define load_state as no-op. Only a
    # mount a copy shares is left as it is: replaying the captured bytes
    # would undo what another writer did to it since. Every state is
    # prepared before any mount loads, so a captured disk file that is
    # gone or now a link fails the load with no mount changed.
    loads = []
    for m in state[StateKey.MOUNTS]:
        mount = ws.registry.try_mount_for_prefix(m[MountKey.PREFIX])
        if mount is None:
            # Exact-prefix lookup: a snapshot prefix this workspace does
            # not mount is never resolved to an ancestor (that would load
            # state into the wrong VFS), and it is said out loud,
            # since a renamed or missing mount otherwise left no trace.
            logger.warning(
                "Workspace.load: snapshot mount %s has no mount at that "
                "prefix in this workspace; its state was not restored",
                m[MountKey.PREFIX],
            )
            continue
        if mount.prefix in shared:
            continue
        vfs_state = m[MountKey.VFS_STATE]
        # A disk state loaded into another mount that keeps content (one
        # overriding load_state, as RAM and redis do, under any name)
        # takes the disk's state in RAM's shape; a mount keeping no
        # content reads no file.
        if (
            vfs_state.get(VFSStateKey.TYPE) == VFSName.DISK
            and mount.vfs.name != VFSName.DISK
            and type(mount.vfs).load_state is not VFS.load_state
        ):
            vfs_state = await run_blocking(_disk_state_as_ram, vfs_state)
        loads.append((mount, vfs_state))
    for mount, vfs_state in loads:
        if mount.vfs.name in (VFSName.DISK, VFSName.REDIS, VFSName.SQL):
            await run_blocking(mount.vfs.load_state, vfs_state)
        else:
            mount.vfs.load_state(vfs_state)

    await _restore_sessions(ws, state, sessions, built_for_state)
    # The env template is constructor state the rebuilt workspace was
    # never given: without it a session created after the load starts
    # bare while restored ones carry every workspace env entry.
    if seed_vars is not None:
        ws._session_mgr.restore_seed(seed_vars)
    _restore_cache(ws, state)
    await ws.observer.load_events(state[StateKey.HISTORY])
    await _restore_jobs(ws, state)
    _restore_records(ws, state)
    await _restore_nodes(ws, state)


def _placed_vfs(
    override: VFS | Mount, mount_state: dict[str, Any]
) -> tuple[VFS, str | None]:
    """The VFS an override places at a saved mount, with its label.

    A ``Mount`` names the entry point it came through. A bare VFS of the
    saved class keeps the saved reference; one of another class has
    none, since the saved one names a backend it is not.

    Args:
        override (VFS | Mount): what ``mounts=`` hands the prefix.
        mount_state (dict[str, Any]): the saved ``mounts`` entry.
    """
    if isinstance(override, Mount):
        return override.vfs, override.vfs_ref
    cls = type(override)
    same = (
        f"{cls.__module__}.{cls.__name__}" == mount_state[MountKey.VFS_CLASS]
    )
    return override, mount_state[MountKey.VFS_REF] if same else None


def _disk_state_as_ram(vfs_state: dict[str, Any]) -> dict[str, Any]:
    """A disk mount's state as a RAM mount takes it, each host file read
    through ``open_regular``, so one swapped for a link since capture is
    refused, never followed.

    Args:
        vfs_state (dict[str, Any]): a disk mount's captured state.
    """
    files: dict[str, bytes] = {}
    attrs: dict[str, dict[str, int]] = {}
    dirs = {"/"}
    modes = vfs_state.get("modes") or {}
    for rel, data in (vfs_state.get(VFSStateKey.FILES) or {}).items():
        key = "/" + rel
        if isinstance(data, Path):
            with open_regular(data) as f:
                data = f.read()
        files[key] = data
        if rel in modes:
            attrs[key] = {"mode": modes[rel]}
        dirs.update(str(p) for p in PurePosixPath(key).parents)
    return {
        VFSStateKey.TYPE: VFSName.RAM,
        VFSStateKey.FILES: files,
        VFSStateKey.DIRS: sorted(dirs),
        "attrs": attrs,
    }


async def _restore_nodes(ws: WorkspaceLike, state: dict[str, Any]) -> None:
    entries = {
        path: NodeMeta.from_fields(d)
        for path, d in state[StateKey.NODES].items()
    }
    await ws.namespace.replace_nodes(entries)


def _read_restored_state(
    state: dict[str, Any],
) -> tuple[list[SessionState], dict[str, ShellVar] | None]:
    """Read every session table and the env template the snapshot
    carries, before any of it lands.

    Args:
        state (dict[str, Any]): the snapshot state.

    Returns:
        The parsed session tables, and the env template or None when
        the snapshot carries none.
    """
    sessions = [
        SessionState.from_dict(s_data) for s_data in state[StateKey.SESSIONS]
    ]
    seed = state[StateKey.ENV]
    return sessions, vars_from_fields(seed) if seed else None


async def _restore_sessions(
    ws: WorkspaceLike,
    state: dict[str, Any],
    tables: list[SessionState],
    built_for_state: bool,
) -> None:
    # Every session the snapshot restores is a new one to the agent
    # tools, so none keeps its previous reads or code mode values.
    await ws._forget_reads()
    ws.registry.stored.clear()
    # The snapshot's default session identity wins over the live one, and
    # the discovery record's pointer follows it.
    await ws._adopt_default_session(state[StateKey.DEFAULT_SESSION_ID])
    restored: list[Any] = []
    for fields in tables:
        sid = fields.session_id
        exists = ws._session_mgr.has(sid)
        session = (
            ws._session_mgr.get(sid) if exists else ws._session_mgr.create(sid)
        )
        if built_for_state:
            narrow(session, narrowing_of(fields))
            session.decisions = fields.decisions
        elif not exists:
            # A session the restore creates is one created without a
            # profile name, so it runs under the document's default,
            # where a bare session ran under none.
            compiled = ws._session_mgr.default_profile
            if compiled is not None:
                narrow(session, compiled)
        set_cwd(session, fields.cwd)
        session.vars = fields.vars
        session.functions = fields.functions
        # A restored function runs as a parse of its own, as one loaded
        # from storage does: the sites of what it replaced are gone, but
        # for the alias view each one's definition saw.
        session._function_sites = dict(fields._function_sites)
        session.readonly_functions = fields.readonly_functions
        session.exported_functions = fields.exported_functions
        # The rest of the shell as the snapshot left it.
        session.aliases = fields.aliases
        session.shell_options = fields.shell_options
        session.shopts = fields.shopts
        session.umask = fields.umask
        session.logical_cwd = fields.logical_cwd
        session.exit_trap = fields.exit_trap
        session.err_trap = fields.err_trap
        session.return_trap = fields.return_trap
        # The caps are narrowing, which a checkout keeps: the table's
        # narrow the session's further and never lift one it holds.
        session.mount_modes = stricter_modes(
            session.mount_modes, fields.mount_modes
        )
        restored.append(session)
    # The snapshot's session table wins over prior store contents,
    # mirroring Namespace.replace_nodes.
    await ws._session_mgr.replace_from_snapshot(restored)


def _restore_cache(ws: WorkspaceLike, state: dict[str, Any]) -> None:
    cache = ws.cache
    if not isinstance(cache, RAMFileCacheStore):
        # Non-RAM cache backend (e.g. Redis) — skip; its content lives
        # outside the workspace and isn't part of the snapshot anyway.
        return
    # The target keeps its own limit and drain, so it holds only the saved
    # entries that fit them: none when it has no cache.
    # A snapshot is a third entry point into the entry table, and a document is
    # not obliged to spell "no token" the way this version does, so each
    # token is folded the way the live write entry points fold it.
    for entry in state[StateKey.CACHE][CacheKey.ENTRIES]:
        cache.load_entry(
            entry[CacheKey.KEY],
            entry[CacheKey.DATA],
            CacheEntry(
                size=entry[CacheKey.SIZE],
                cached_at=entry[CacheKey.CACHED_AT],
                fingerprint=token_or_none(entry[CacheKey.FINGERPRINT]),
                ttl=entry[CacheKey.TTL],
            ),
        )


async def _restore_jobs(ws: WorkspaceLike, state: dict[str, Any]) -> None:
    for job_d in state[StateKey.JOBS]:
        await ws.job_table.load(_job_from_dict(job_d))


def _restore_records(ws: WorkspaceLike, state: dict[str, Any]) -> None:
    """Keep the saved lines and processes in the workspace's store, in
    the order they ended, as the store trims its history by, each process
    under this workspace's id, and number new processes past them, so
    none takes a saved one's pid.

    Args:
        ws (WorkspaceLike): the workspace restored into.
        state (dict[str, Any]): the saved state.
    """
    store = ws.job_table.store
    lines = [line_from_fields(f) for f in state[StateKey.LINES]]
    for line in sorted(lines, key=lambda line: line.ended_at or 0.0):
        store.note(line)
    workspace_id = ws.process_table.workspace_id
    records = [process_from_fields(f) for f in state[StateKey.PROCESS_RECORDS]]
    for record in sorted(records, key=lambda record: record.ended_at or 0.0):
        store.note(replace(record, id=ProcessId(workspace_id, record.pid)))
    ws.process_table.continue_after(max((r.pid for r in records), default=0))


async def _job_to_dict(job: JobHandle) -> dict[str, Any]:
    """Serialize one finished job.

    Output is stored per channel rather than chunk by chunk: the manifest
    externalizes byte fields into tar entries, so keeping chunks would
    write one tar entry per write a job ever made. The cost is that a
    restored job's stdout and stderr no longer interleave, which only
    affects jobs that have already ended.

    Args:
        job (JobHandle): the finished job to serialize.
    """
    return {
        JobKey.ID: job.id,
        JobKey.COMMAND: job.command,
        JobKey.CWD: job.cwd,
        JobKey.SIGNAL: job.signal,
        JobKey.STDOUT: await job.console.snapshot(Channel.STDOUT),
        JobKey.STDERR: await job.console.snapshot(Channel.STDERR),
        JobKey.EXIT_CODE: job.exit_code,
        JobKey.CREATED_AT: job.created_at,
        JobKey.ENDED_AT: job.ended_at,
        JobKey.SESSION_ID: job.session_id,
        JobKey.PROCESS: job.process_id,
        JobKey.LINE: job.line.value if job.line is not None else None,
        JobKey.GROUP: job.group,
    }


def _restored_console(
    d: dict[str, Any], exit_code: int, signal: int | None
) -> JobConsole:
    """Rebuild a finished job's console from its serialized output.

    Args:
        d (dict[str, Any]): the serialized job.
        exit_code (int): the job's exit status.
        signal (int | None): the signal that stopped it, None for a job
            that ran to completion.
    """
    ts = d[JobKey.CREATED_AT]
    chunks: list[ConsoleChunk] = []
    for channel, key in (
        (Channel.STDOUT, JobKey.STDOUT),
        (Channel.STDERR, JobKey.STDERR),
    ):
        data = d[key]
        if data:
            chunks.append(
                ConsoleChunk(
                    seq=len(chunks), ts=ts, channel=channel, data=data
                )
            )
    outcome = (
        killed_outcome(exit_code, signal)
        if signal is not None
        else exit_outcome(exit_code)
    )
    chunks.append(
        ConsoleChunk(
            seq=len(chunks),
            ts=ts,
            channel=Channel.CONTROL,
            data=outcome.encode(),
        )
    )
    console = JobConsole(RAMConsoleStore(chunks=chunks), finished=True)
    if process := d[JobKey.PROCESS]:
        console.bind_process(process)
    return console


def _job_from_dict(d: dict[str, Any]) -> JobHandle:
    signal = d[JobKey.SIGNAL]
    exit_code = d[JobKey.EXIT_CODE]
    line = d[JobKey.LINE]
    return JobHandle(
        id=d[JobKey.ID],
        command=d[JobKey.COMMAND],
        cwd=d[JobKey.CWD],
        state=JobState.EXITED,
        exit_code=exit_code,
        signal=signal,
        ended_at=d[JobKey.ENDED_AT],
        console=_restored_console(d, exit_code, signal),
        created_at=d[JobKey.CREATED_AT],
        session_id=d[JobKey.SESSION_ID],
        line=LineId(line) if line is not None else None,
        group=d[JobKey.GROUP],
    )


def _construct_vfs(
    mount_state: dict[str, Any], cls: type, entry: VFSEntry | None
) -> VFS:
    """Rebuild the VFS from its class and registry entry resolved during preflight.

    Args:
        mount_state (dict[str, Any]): one captured ``mounts`` entry.
        cls (type): the saved VFS class.
        entry (VFSEntry | None): the matching registry entry, if any.
    """
    if not is_vfs_class(cls):
        raise ValueError(
            f"cannot rebuild the mount at {mount_state[MountKey.PREFIX]}: "
            f"{mount_state[MountKey.VFS_CLASS]} is not a VFS subclass"
        )
    vfs_state = mount_state[MountKey.VFS_STATE]
    ptype = vfs_state.get(VFSStateKey.TYPE, "")
    # A store's content rides the state, so its class alone decides that
    # it comes back empty: a state naming another type would otherwise
    # reopen the root its config names.
    if cls.name in (VFSName.RAM, VFSName.DISK, VFSName.REDIS):
        ptype = cls.name
    # Each class takes its own arguments.
    build: Any = cls

    if ptype in (VFSName.RAM, VFSName.DISK):
        saved = vfs_state.get(VFSStateKey.CONFIG) or {}
        knobs = {
            key: saved[key]
            for key in ("folder_versions", "capacity")
            if key in saved
        }
        for key in unknown_kwargs(cls, knobs):
            del knobs[key]
        if ptype == VFSName.RAM:
            built: VFS = build(**knobs)
        else:
            built = build(
                root=tempfile.mkdtemp(prefix="mirage-disk-"), **knobs
            )
    elif ptype == VFSName.REDIS:
        raise ValueError(
            f"Redis mount at {mount_state[MountKey.PREFIX]} requires "
            "mounts= override"
        )
    else:
        config = vfs_state.get(VFSStateKey.CONFIG)
        config_cls = (entry or VFSEntry(cls, None)).config_class(cls)
        if config is None:
            built = build()
        elif config_cls is not None:
            built = build(config_cls(**config))
        else:
            built = build(**config)
    return built


def requires_vfs_override(mount_state: dict[str, Any]) -> bool:
    """Whether a saved mount must be handed back live rather than rebuilt.

    Like TypeScript, refuse to rebuild a synced SQL mount because the
    snapshot lacks its persistent storage location. A mount also needs
    an override when the VFS said so
    (``needs_override``, which a driver built from a table writes by
    default because the base cannot know a subclass's constructor), a
    config secret was redacted, or the class is one this process cannot
    import (a script file loaded under the loader's module name with no
    reference recorded, or a class from a package that is not
    installed). The redaction check scans every saved value rather than
    the secret fields of the class the mount resolves to: an alias
    VFS (MinIO) saves its own config under its parent's ``type``,
    so that class names the wrong fields and a redacted key would
    rebuild as the literal marker.

    Args:
        mount_state (dict[str, Any]): one captured ``mounts`` entry.
    """
    return _saved_vfs_build(mount_state) is None


def reusable_tools(ws: WorkspaceLike) -> ToolOverrides:
    """Live-install overrides a same-process copy reinstalls from.

    Each override carries the live CLI and the revealed config, the
    way remote mounts share their live mounts: a directly installed
    spec (never named in the global registry) and a redacted secret
    both survive without a registry lookup.

    Args:
        ws (WorkspaceLike): the origin workspace.
    """
    overrides: ToolOverrides = {}
    for install in ws.registry.tools.registrations().values():
        name = tool_name(install)
        if isinstance(install, StructuredInstall):
            overrides[name] = revealed_config_dump(install.config)
        else:
            overrides[name] = (
                install.cli,
                cli_config_dump(install.config, reveal=True),
            )
    return overrides


def reusable_mounts(
    mounts: list[Any], state: dict[str, Any]
) -> dict[str, Any]:
    """Live mounts a copy should share with its origin.

    Remote backends (S3, Redis, GDrive) stay shared: their state
    redacts the secrets a reconstruction would need. Local content
    mounts (RAM, Disk) are rebuilt fresh so the copy's writes do
    not clobber the original's data. The auto mounts are excluded
    because the new workspace mounts its own.

    Args:
        mounts (list[Any]): the origin's mount entries.
        state (dict[str, Any]): the origin's state dict.
    """
    auto = {
        "/dev/",
        norm_dir(HISTORY_PREFIX),
        norm_dir(BIN_PREFIX),
    }
    live = {
        m.prefix: Mount(vfs=m.vfs, read=m.read, vfs_ref=m.vfs_ref)
        for m in mounts
        if m.prefix not in auto
    }
    return {
        m[MountKey.PREFIX]: live[m[MountKey.PREFIX]]
        for m in state[StateKey.MOUNTS]
        if requires_vfs_override(m) and m[MountKey.PREFIX] in live
    }


def saved_vfs(mount_state: dict[str, Any]) -> tuple[str, VFSEntry | None]:
    """What a saved mount is rebuilt from: the name a config's ``vfs``
    would give it, and its registry entry.

    The entry is the one the ``vfs_ref`` the registry built the mount from
    names when one was recorded (a registered name, or a colon reference,
    which is how a mount declared as ``./wiki.py:WikiVFS`` comes back),
    else the builtin entry whose class is exactly the saved class, else
    the one the VFS's ``type`` names, the last locator a VFS constructed in
    code leaves. The ref comes first because ``type`` is the class's
    ``name`` and a subclass inherits it: an alias registered over a
    builtin, or a script subclassing one, reports the builtin's type and
    would rebuild as the builtin; for the
    same reason a class constructed in code, which saves its own config
    under a builtin's type when it keeps the builtin's name, rebuilds
    through the entry whose class it is (matched by identity, after
    narrowing by class name so only that candidate is imported), never
    the type's, whose config class refuses keys it does not know. A
    recorded ref this process cannot resolve is not a reason to fall back
    to that guess; with no entry, the name is the saved class as a colon
    reference, which ``_saved_vfs_build`` imports as the last resort.

    A server's ``pre_workspace`` policies judge this name, so nothing may
    rebuild a mount from anything else.

    Args:
        mount_state (dict[str, Any]): one captured ``mounts`` entry.
    """
    cls_path = mount_state[MountKey.VFS_CLASS]
    mod_name, separator, cls_name = cls_path.rpartition(".")
    scripted = not separator or mod_name == SCRIPT_MODULE_NAME
    ref = mount_state[MountKey.VFS_REF]
    if ref:
        entry = resolve_entry(ref)
        if entry is not None:
            return ref, entry
    else:
        for known, candidate in () if scripted else REGISTRY.items():
            path = candidate.vfs_path
            name = (
                path.__name__
                if isinstance(path, type)
                else path.rsplit(":")[-1]
            )
            if name == cls_name:
                cls = resolve_class(path)
                if f"{cls.__module__}.{cls.__name__}" == cls_path:
                    return known, candidate
        ptype = mount_state[MountKey.VFS_STATE].get(VFSStateKey.TYPE, "")
        entry = resolve_entry(ptype) if ptype else None
        if entry is not None:
            return ptype, entry
    return f"{mod_name}:{cls_name}", None


def _saved_vfs_build(
    mount_state: dict[str, Any],
) -> tuple[type, VFSEntry | None] | None:
    """The class a saved mount is rebuilt from, with its registry entry
    (``saved_vfs``).

    A synced mount, redacted state or unreachable class needs a live
    override. Check the state before importing the saved class.

    Args:
        mount_state (dict[str, Any]): one captured ``mounts`` entry.
    """
    vfs_state = mount_state[MountKey.VFS_STATE]
    if MountKey.SYNC in mount_state or vfs_state_requires_override(vfs_state):
        return None
    name, entry = saved_vfs(mount_state)
    if entry is not None:
        return resolve_class(entry.vfs_path), entry
    mod_name, _, cls_name = name.rpartition(":")
    if mod_name in ("", SCRIPT_MODULE_NAME):
        return None
    try:
        module = importlib.import_module(mod_name)
    except ImportError as exc:
        logger.debug("saved VFS class %s is not importable: %s", name, exc)
        return None
    resolved = getattr(module, cls_name, None)
    return None if resolved is None else (resolved, None)
