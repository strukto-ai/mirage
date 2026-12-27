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
import dataclasses
import errno
import logging
import shutil
import socket
import tempfile
import threading
from collections import deque
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Coroutine,
    Iterable,
    Mapping,
    Sequence,
)
from contextlib import asynccontextmanager
from dataclasses import replace
from functools import partial
from pathlib import Path
from shlex import join as shell_join
from types import TracebackType
from typing import Any, BinaryIO, Literal, TypeVar, Unpack, overload

from pydantic import BaseModel

from mirage.auth.registry import ConnectionRegistry
from mirage.auth.types import Connection
from mirage.bridge.sync import (
    SyncBridge,
    blocking,
    callers_own,
    handed,
    serving,
)
from mirage.cache.file.config import CacheConfig
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.index import NULL_INDEX, IndexConfig
from mirage.cache.index.factory import row_limit
from mirage.cache.staged.types import StagedLanding
from mirage.commands.cli import CLI
from mirage.commands.cli import mcp as mcp_tools
from mirage.commands.cli.types import StructuredSource
from mirage.commands.cli.walk import owns_argv
from mirage.commands.config import Context
from mirage.commands.spec.types import CommandSpec
from mirage.concurrency.limiter import on_loop, run_blocking
from mirage.context import (
    Caller,
    bind_caller,
    current_caller,
    get_current_session_for,
    get_current_session_unless_foreign,
    reset_caller,
    session_visibility,
    set_current_session,
    set_decision_sink,
    set_explaining,
    set_program_invocation,
)
from mirage.context.session_context import run_as_process, session_access
from mirage.core.history.constants import HISTFILESIZE
from mirage.core.mcp.config import MCPConfig
from mirage.errors.fs import enoent
from mirage.events.base import EventRuntime
from mirage.execution.constants import LINE_STOP_SIGNAL, PROCESS_DEPTH_LIMIT
from mirage.execution.context import new_line_id
from mirage.execution.job import Job, JobState, JobTable
from mirage.execution.job.constants import HANGUP_EXIT_CODE, HANGUP_SIGNAL
from mirage.execution.line.handle import LineHandle
from mirage.execution.line.table import LineTable
from mirage.execution.line.types import Line, LineState
from mirage.execution.machine.table import MachineTable
from mirage.execution.machine.types import (
    FindingState,
    Machine,
    MachineFinding,
    MachineState,
)
from mirage.execution.process.child import ChildProcess
from mirage.execution.process.config import ProcessPermissions
from mirage.execution.process.session import SessionProcesses
from mirage.execution.process.stdio import ProcessInput, ProcessOutput
from mirage.execution.process.table import ProcessTable
from mirage.execution.process.types import (
    Process,
    ProcessState,
    SpawnRequest,
)
from mirage.execution.types import (
    JobId,
    LineId,
    MachineName,
    ProcessId,
)
from mirage.io import IOResult
from mirage.io.config import IOConfig
from mirage.io.memory import MAX_BODY_BYTES, MAX_MEMORY, MemoryBudget
from mirage.io.network import NetworkSetting, network_rule, run_with_network
from mirage.io.types import ByteSource, materialize
from mirage.io.yield_budget import YieldBudget
from mirage.machine.program import (
    host_resources,
    scan_host,
    signal_host,
    stop_host_run,
)
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.machine.sync.upper import MachineChanges
from mirage.machine.sync.validation import (
    validate_sync_machine,
    validate_sync_narrowing,
    validate_sync_prefixes,
    validate_sync_profile,
)
from mirage.observe.log_entry import EVENT_COMMAND, EVENT_RESULT, EVENT_VFS
from mirage.observe.observer import Observer
from mirage.observe.record import OpLog
from mirage.observe.store import ObserverStore
from mirage.policy import (
    AskHandler,
    CompiledProfile,
    Decisions,
    Deny,
    HandOff,
    Outcome,
    Pending,
    PermissionsPolicy,
    Policies,
    Policy,
    PolicyDenied,
    PolicyError,
    ScriptPolicy,
    SessionProfile,
    ShellExplanation,
    describe_decision,
)
from mirage.policy.builtin import RoutePolicy
from mirage.policy.builtin.output_cap import check_command_limits
from mirage.policy.match import runs
from mirage.policy.match.grammar import unread_names
from mirage.policy.profile import folder_mount_key
from mirage.policy.types import (
    AdmissionRules,
    DryRun,
    Grammar,
    PolicyCaller,
    policy_caller,
)
from mirage.runtime.base import Runtime
from mirage.runtime.binding import (
    RuntimeContext,
    WorkspaceBinding,
    capture_binding,
    restricted_mounts_for,
)
from mirage.runtime.constants import CODE_MODE, HOST
from mirage.runtime.language import LanguageRuntime
from mirage.runtime.mixin import CodeModeMixin
from mirage.runtime.resolver import PrefixResolver
from mirage.runtime.routing import RouteRule
from mirage.runtime.table import (
    MachineSpec,
    MachineSpecs,
    program_machine,
    split_machines,
    whole_line_runtime,
)
from mirage.runtime.types import (
    CodeControl,
    CodeMode,
    CodeRuntime,
    RouteDecision,
    RuntimeIdentity,
)
from mirage.runtime.workspace import WorkspaceRuntime
from mirage.secrets.config import EnvVar, SecretSource
from mirage.secrets.errors import SecretsError
from mirage.secrets.registry import source_for
from mirage.secrets.sources import resolve_sources
from mirage.secrets.types import ResolvedSource
from mirage.shell.bytes import decode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import Channel, JobConsole, Terminal
from mirage.shell.constants import BIN_PREFIX
from mirage.shell.literal import literal_tree
from mirage.shell.parse import parse
from mirage.shell.variable import VarAttr
from mirage.types import (
    DEFAULT_READ_SPEC,
    KERNEL_BACKENDS,
    Ceilings,
    DriftPolicy,
    FileEvent,
    FileStat,
    JsonValue,
    Limit,
    MountBackend,
    MountMode,
    PathSpec,
    PolicyDecision,
    ReadSpec,
    Visibility,
    WritePolicy,
    parse_mount_mode,
    under_ceiling,
)
from mirage.utils.abort import MirageAbortError, run_cancellable
from mirage.utils.clock import (
    Clock,
    ShiftedClock,
    SystemClock,
    parse_system_time,
    system_now,
)
from mirage.utils.hidden import path_visible
from mirage.utils.ids import IdSource, SystemIdSource, check_name
from mirage.utils.key_prefix import mount_key
from mirage.utils.path import parent
from mirage.utils.size import parse_limit
from mirage.vfs.base import VFS
from mirage.vfs.bin import BinViewVFS
from mirage.vfs.history import HISTORY_PREFIX, HistoryViewVFS
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.s3.config import S3Config
from mirage.view.types import SessionView
from mirage.workspace.agent.constants import INTERPRETERS
from mirage.workspace.agent.file_version import FileVersionTracker
from mirage.workspace.agent.operations import MirageToolOperations
from mirage.workspace.code_mode.config import (
    CodeModeLimits,
    SettingsUpdate,
    WorkspaceSettings,
    WorkspaceSettingsPatch,
)
from mirage.workspace.code_mode.execution import CodeCells
from mirage.workspace.dispatcher.dispatcher import Dispatcher
from mirage.workspace.documentation.documents import Documents
from mirage.workspace.executor.builtins.alias.alias import expanding_aliases
from mirage.workspace.executor.statement import (
    record_status,
    restore_status,
)
from mirage.workspace.expand.classify.path import classify_bare_path
from mirage.workspace.expand.globs import GlobOptions, resolve_globs
from mirage.workspace.files import Files, WorkspaceFiles
from mirage.workspace.lookup import program, program_note, programs
from mirage.workspace.lookup.lookup import lookup
from mirage.workspace.lookup.machine.answers import lookup_machine
from mirage.workspace.lookup.types import Consumer
from mirage.workspace.mount import MountEntry, MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.namespace.store import NamespaceStore
from mirage.workspace.mount.read_policy import check_read_capability
from mirage.workspace.mount.spec import Mount
from mirage.workspace.mount.write_policy import (
    check_write_capability,
    coerce_write_policy,
)
from mirage.workspace.node.explain import (
    JudgmentMode,
    explain_line,
    explain_redirects,
    explained_line,
    holds,
    line_judgments,
    off_line_refusal,
)
from mirage.workspace.session import SessionManager, SessionState
from mirage.workspace.session.budget import check_env_fits
from mirage.workspace.session.constants import DEFAULT_PROFILE, MAX_ENV
from mirage.workspace.session.resolve import (
    command_rules,
    compile_profile,
    resolve_profile,
    with_inline,
)
from mirage.workspace.session.session import vars_from_entries, vars_from_env
from mirage.workspace.session.state import env_snapshot, session_view
from mirage.workspace.session.validate import (
    BUILTIN_GRAMMARS,
    renormalized,
)
from mirage.workspace.shell_execution import ShellExecution
from mirage.workspace.snapshot import (
    DriftQueue,
    apply_state_dict,
    build_mount_args,
    install_fingerprints,
    read_snapshot,
    to_state_dict,
)
from mirage.workspace.snapshot import snapshot as _write_snapshot
from mirage.workspace.snapshot.config import index_config_dump
from mirage.workspace.snapshot.keys import StateKey
from mirage.workspace.snapshot.state import (
    ToolOverrides,
    check_format_version,
    check_restored_sync,
    resolve_tool_overrides,
    reusable_mounts,
    reusable_tools,
)
from mirage.workspace.snapshot.tar_io import Writable
from mirage.workspace.snapshot.utils import QUIESCE_SECONDS
from mirage.workspace.store import WorkspaceStateStore
from mirage.workspace.tools.catalog import ToolEntry, tool_catalog
from mirage.workspace.tools.errors import ToolNotFoundError
from mirage.workspace.tools.functions import (
    ToolFunction,
    compiled_tools,
    direct_structured,
    function_visible,
    visible_functions,
)
from mirage.workspace.tools.input import ToolInput
from mirage.workspace.tools.registry import (
    check_interfaces,
    check_source_name,
    source_of,
)
from mirage.workspace.tools.types import (
    CLIInstall,
    CLIInvocation,
    ResolvedToolInterfaces,
    StructuredInstall,
    ToolInstall,
    ToolRegistration,
)
from mirage.workspace.workspace.build import resolve_control_stores
from mirage.workspace.workspace.cache import build_file_cache
from mirage.workspace.workspace.events import EventManager
from mirage.workspace.workspace.execute import (
    ExecuteEnv,
    LineFrame,
    drain_to_sink,
    execute_line,
)
from mirage.workspace.workspace.explainer import Explainer
from mirage.workspace.workspace.failure import placement_refused
from mirage.workspace.workspace.fill import fill_env
from mirage.workspace.workspace.kernel_mounts import KernelMounts
from mirage.workspace.workspace.lifecycle import (
    CloseDeps,
    Patched,
    close_workspace,
    patch_process,
    unpatch_process,
)
from mirage.workspace.workspace.meta import WorkspaceMeta
from mirage.workspace.workspace.mounts import (
    bind_machine_mounts,
    check_vfs,
    install_mounts,
    local_mounts,
    normalize_mounts,
    prepare_added_mount,
    unmount_prefix,
)
from mirage.workspace.workspace.routing import Router
from mirage.workspace.workspace.runtimes import Runtimes
from mirage.workspace.workspace.types import VFSMount
from mirage.workspace.workspace.utils import fork_for_call

logger = logging.getLogger(__name__)
T = TypeVar("T")


def _tree_grammar(cli: CLI) -> Grammar:
    """The grammar a command tree reads a line with.

    Args:
        cli (CLI): the command tree.
    """
    spec = cli.spec
    source = cli.source
    if (
        source is not None
        and not isinstance(source, mcp_tools.MCPSource)
        and len(spec.subcommands) < len(source.operations)
    ):
        # A hidden tree handles uploads and stdin. Policies also name the
        # operations that take JSON directly.
        commands = {child.name: child for child in spec.subcommands}
        spec = replace(
            spec,
            subcommands=tuple(
                commands.get(op.name) or CommandSpec(name=op.name)
                for op in source.operations
            ),
        )
    return Grammar(spec, tree=True, passthrough=owns_argv(cli))


def _add_tool_grammar(
    grammars: dict[str, Grammar], name: str, source: StructuredSource
) -> None:
    """Let profiles name the original tools without installing a command.

    Args:
        grammars (dict[str, Grammar]): the workspace's command grammars.
        name (str): the server registration that heads the policy path.
        source (StructuredSource): its declared operations.
    """
    if name in grammars:
        kind = (
            "MCP server" if isinstance(source, mcp_tools.MCPSource) else "tool"
        )
        raise ValueError(f"{kind} name {name!r} is already in use")
    operations = (
        source.tools
        if isinstance(source, mcp_tools.MCPSource)
        else source.operations
    )
    spec = CommandSpec(
        name=name,
        subcommands=tuple(CommandSpec(name=tool.name) for tool in operations),
    )
    grammars[name] = Grammar(spec, tree=True)


def _declared_sources(
    secrets: Mapping[str, SecretSource | Mapping[str, Any]] | None,
    env: Mapping[str, str | EnvVar | Mapping[str, Any]] | None,
) -> tuple[dict[str, SecretSource], dict[str, Any] | None]:
    """A workspace's secret source declarations and its seed variables.

    Args:
        secrets (Mapping | None): the ``secrets`` block.
        env (Mapping | None): the ``env`` block.
    """
    # The env block, translated once: a literal entry becomes an
    # exported var, a managed one becomes a pointer the fill step
    # resolves at command time. Each managed entry's source is
    # resolved now, so a typo'd name or a missing optional
    # dependency fails at construction, naming the known sources,
    # rather than at the first fetch.
    # The source table, kept as declarations: building one reads
    # its bootstrap pointers, which is I/O, and this constructor is
    # sync. `_secret_sources` builds them once, before the first
    # fetch.
    # Named for what it holds: the source *declarations*, never a
    # secret, so neither a reader nor CodeQL's name heuristic takes an
    # instance name in a log line for a credential.
    # Checked here, so every caller-supplied route is covered at
    # once: a list arrives from an untyped REST override, and
    # `Object.entries`/`.items()` on one yields nothing, so the
    # declarations would silently vanish and every restored pointer
    # would read as an unknown source.
    if secrets is not None and not isinstance(secrets, Mapping):
        raise SecretsError(
            f"config `secrets` must be a mapping, got {type(secrets).__name__}"
        )
    sources: dict[str, SecretSource] = {
        name: (
            block
            if isinstance(block, SecretSource)
            else SecretSource.model_validate(block)
        )
        for name, block in (secrets or {}).items()
    }
    for block in sources.values():
        source_for(block.source)
    seed_vars = vars_from_entries(env) if env else None
    for var in (seed_vars or {}).values():
        if var.managed is not None and var.managed.source not in sources:
            source_for(var.managed.source)
    return sources, seed_vars


class Workspace:
    """Unified virtual filesystem over heterogeneous mounts.

    Manages mounts, caching, and command execution.
    All ops are forwarded directly to the resolved VFS.
    """

    def __init__(
        self,
        mounts: Mapping[str, VFSMount | str],
        max_memory: str | int | None = MAX_MEMORY,
        max_body_bytes: str | int | None = None,
        max_env: str | int | None = MAX_ENV,
        network: NetworkSetting = True,
        system_time: str | None = None,
        cache: CacheConfig | None = None,
        index: IndexConfig | None = None,
        mode: MountMode = MountMode.READ,
        read: ReadSpec | None = None,
        write: WritePolicy | str | None = None,
        command_limits: Mapping[str, Limit] | None = None,
        session_id: str | None = None,
        workspace_id: str | None = None,
        daemon_id: str | None = None,
        store: WorkspaceStateStore | None = None,
        owns_store: bool = False,
        observe: ObserverStore | None = None,
        namespace_store: NamespaceStore | None = None,
        session_store: NamespaceStore | None = None,
        machines: MachineSpecs | None = None,
        route_policy: RouteRule | None = None,
        profiles: Mapping[str, SessionProfile | Mapping[str, Any]]
        | None = None,
        profile: str | None = None,
        processes: ProcessPermissions | Mapping[str, Any] | str | None = None,
        ceilings: Ceilings | None = None,
        policies: list[Policy] | None = None,
        on_ask: AskHandler | None = None,
        policy_functions: Mapping[str, Callable[..., Any]] | None = None,
        tools: Mapping[str, ToolRegistration] | None = None,
        code_mode: CodeMode = CODE_MODE,
        code_mode_limits: CodeModeLimits | Mapping[str, int] | None = None,
        env: Mapping[str, str | EnvVar | Mapping[str, Any]] | None = None,
        secrets: Mapping[str, SecretSource | Mapping[str, Any]] | None = None,
        io: IOConfig | Mapping[str, Any] | None = None,
        clock: Clock | None = None,
        ids: IdSource | None = None,
        connections: Mapping[str, Connection] | None = None,
    ) -> None:
        self._connections = ConnectionRegistry(connections)
        self._clock: Clock = clock if clock is not None else SystemClock()
        self._ids: IdSource = (
            ids if ids is not None else SystemIdSource(self._clock)
        )
        # Minted before any mount, so a seeded source hands out the same
        # draws in the same order on both hosts.
        self._workspace_id = (
            workspace_id if workspace_id is not None else self._ids.uuid7()
        )
        # A minted default session id is provisional: attaching to a
        # workspace whose discovery record already names one adopts the
        # stored pointer instead (see WorkspaceMeta).
        session_id_explicit = session_id is not None
        if session_id is None:
            session_id = self._ids.uuid7()
        self._registry = MountRegistry(
            IOConfig.model_validate({} if io is None else io),
            self._clock,
            self._ids,
        )
        self._registry.session_processes = self._session_processes
        self._registry.fill_env = self._fill_tree_env
        self._apply_limits(
            command_limits, max_body_bytes, ceilings, max_memory, max_env
        )
        # Every connection a line or an op opens must clear the
        # workspace's network setting and the process's ceiling.
        self._network = network
        self._registry.network = network_rule(network)
        # What the agent sees as now starts at system_time and ticks with
        # the workspace clock; credentials, ids and timeouts stay on that
        # clock.
        self._system_time = system_time
        self._registry.system_clock = (
            None
            if system_time is None
            else ShiftedClock.starting(
                self._clock, parse_system_time(system_time)
            )
        )
        # One provider scopes every control-plane store by workspace id;
        # the per-plane params (observe / namespace_store / session_store)
        # remain as direct overrides that win over the provider.
        self._registry.workspace_id = self._workspace_id
        stores = resolve_control_stores(
            self._workspace_id,
            store,
            owns_store,
            observe,
            namespace_store,
            session_store,
        )
        self._owns_state_store = stores.owned
        self._state_store = stores.state_store
        self._cache: FileCacheMixin = build_file_cache(
            cache, self._clock, self._workspace_id
        )
        self._index_config = index
        self._closed = False
        self._closing = False
        self._async_closed = False
        self._state_dropped = False
        self._machines_paused: frozenset[str] | None = None
        self._close_error: BaseException | None = None
        self._close_lock = asyncio.Lock()
        self._meta_lock = asyncio.Lock()
        self._meta_loop: asyncio.AbstractEventLoop | None = None
        self._landings_lock = asyncio.Lock()
        self._landings_task: asyncio.Task[None] | None = None
        self._landings_loop: asyncio.AbstractEventLoop | None = None
        self._landings_finished = False
        self._sync_bridge = SyncBridge()
        # mounts reused from another live workspace (copy() / load
        # VFS overrides) stay open here; their origin closes them.
        self._shared_mounts: set[int] = set()
        self._drift = DriftQueue()
        # A line binds the system clock only once its process has started.
        self.process_table = ProcessTable(
            self._workspace_id,
            MachineName(HOST, socket.gethostname()),
            bind=run_as_process,
            changed=lambda: self.job_table.processes_changed(),
            now=lambda: (
                system_now()
                if self._registry.system_clock is None
                else self._registry.system_clock.now()
            ),
            ended=self._process_ended,
            note=stores.execution.note,
        )
        self.process_table.ceiling = self._registry.ceilings.max_processes
        # One daemon runs a workspace's lines at a time, the one holding
        # its lease in the store; a server passes the id it keeps on disk,
        # so a restarted one holds its workspaces again.
        self.job_table = JobTable(
            stores.execution,
            self.process_table,
            clock=self._clock,
            daemon=daemon_id,
        )

        self.job_table.started = self._trace_job
        self.job_table.ended = self._trace_job

        self.job_table.taken = self._end_lost
        self.line_table = LineTable(self._clock, note=stores.execution.note)
        self._line_budget = YieldBudget()
        self._lines: dict[asyncio.Event, tuple[str | None, asyncio.Event]] = {}
        self._shell_executions: dict[ShellExecution, None] = {}
        self._registrations: set[asyncio.Task[Any]] = set()
        self._tool_listeners: dict[int, Callable[[], None]] = {}
        self._tool_listener_lock = threading.Lock()
        self._admitting = asyncio.Event()
        self._admitting.set()
        self._capture_lock = asyncio.Lock()
        self._admitted: set[asyncio.Event] = set()
        self._writes = 0
        self._writes_idle = asyncio.Event()
        self._writes_idle.set()
        self._declared_sources, seed_vars = _declared_sources(secrets, env)
        self._secret_sources_built: dict[str, ResolvedSource] | None = None
        self._secret_sources_task: (
            asyncio.Task[dict[str, ResolvedSource]] | None
        ) = None
        # The permission profiles: one per name, and the one a session
        # gets when it names none. A profile is the whole document a
        # session runs under; only `processes` has a workspace-wide
        # block, which each profile's overrides field by field.
        self._workspace_processes = (
            ProcessPermissions.model_validate(processes)
            if processes is not None
            else None
        )
        self._profiles: dict[str, SessionProfile] = {}
        self._default_profile_name: str | None = None
        self._session_mgr = SessionManager(
            session_id,
            store=stores.sessions,
            seed_vars=seed_vars,
            clock=self._clock,
            ids=self._ids,
        )
        self._tools: dict[str | None, MirageToolOperations] = {}
        self._reads: dict[str, FileVersionTracker] = {}
        self._code_cells = CodeCells()
        # Admission policies, consulted in registration order after the
        # built-ins the registry seeds: the profile's admission rules
        # (PermissionsPolicy, reading each session's compiled rules
        # from the manager by the id the entry point puts in the context), the
        # profile's policy (ScriptPolicy, calling its method per command
        # through the same manager), then Policy instances, then anything added
        # later through ws.policies.add(). The route policy
        # (route_policy=) answers pre_execute ahead of them all, through
        # the same program runner as the profile's policy.
        self._registry.policies.add(PermissionsPolicy(self._session_mgr))
        # The entry points the runtime world attaches (below), so a profile
        # script reads the mounts an agent's program would, and through
        # the same gate. The link source is a lambda because the
        # namespace is built after this and read only at run time.
        self._sandbox_resolver = PrefixResolver(
            self._sandbox_visible_mounts,
            lambda directory: self._namespace.session_links().link_names_under(
                directory
            ),
        )
        self._policy_functions = dict(policy_functions or {})
        settings = WorkspaceSettings.model_validate(
            {
                "code_mode": code_mode,
                "code_mode_limits": {}
                if code_mode_limits is None
                else code_mode_limits,
            }
        )
        self._registry.code_mode = settings.code_mode
        self._registry.code_mode_limits = settings.code_mode_limits
        self._script_policy = ScriptPolicy(
            self._session_mgr,
            dispatch=self.dispatch,
            resolver=self._sandbox_resolver,
            external_lookup=self._policy_functions,
            secret_sources=self._secret_sources,
        )
        self._registry.policies.add(self._script_policy)
        for entry in policies or []:
            self._registry.policies.add(entry)
        # The decisions an Ask is taken to (design 3.9): records live on
        # the sessions, the host answers through `on_ask` (or just
        # records the question when none is wired) and reads
        # `ws.decisions`.
        self._registry.policies.decisions = Decisions(
            self._session_mgr, on_ask
        )

        self._kept_view: (
            tuple[SessionState, Policies, SessionView, Files] | None
        ) = None
        self._registry.policies.views = self._policy_views
        self._meta = WorkspaceMeta(
            self._workspace_id,
            self._state_store,
            self._session_mgr,
            session_id,
            session_id_explicit,
        )
        # The workspace-level default a mount overrides, as `mode` is.
        self._read_default = read if read is not None else DEFAULT_READ_SPEC
        self._registry.set_default_read(self._read_default)
        self._write_default = coerce_write_policy(write)
        self._registry.set_default_write(self._write_default)
        self._registry.attach_file_cache(self._cache)
        if cache is not None:
            self._registry.staged_room.limit = parse_limit(
                cache.staged_limit, "staged_limit"
            )
        self._namespace = Namespace(self._registry, store=stores.namespace)
        self._dispatcher = Dispatcher(
            self._namespace,
            self._cache,
            drift=self._drift,
            admit_write=self._admit_write,
        )
        self._registry.set_reconciler(self._dispatcher.reconciler)
        self._registry.set_dispatch(self._dispatcher.dispatch)
        self._registry.set_write_out(self._dispatcher.write_out)
        self._dispatcher.set_landings(self._meta)
        self._events = EventManager(self._registry)

        # The machines come first: a workspace with machines mounts their
        # own /tmp and /dev/shm, and "@<machine>" names one's files.
        handles, entries = split_machines(machines)
        specs = normalize_mounts(
            local_mounts(mounts, list(handles)),
            mode,
            self._read_default,
            index,
            default_write=self._write_default,
            caching=self._cache.cache_limit > 0,
        )
        synced = {
            spec.prefix: spec.sync for spec in specs if spec.sync is not None
        }
        validate_sync_prefixes((spec.prefix for spec in specs), synced)
        declarations = list(synced.values())
        for name, handle in handles.items():
            validate_sync_machine(name, handle.config.mount_type, declarations)
        if synced:
            for name, doc in (profiles or {}).items():
                validate_sync_profile(
                    name, SessionProfile.model_validate(doc), list(synced)
                )
        self._session_mgr.validate_narrowing = self._check_sync_narrowing
        self._implicit_root = install_mounts(
            self._registry, specs, index, mode
        )

        self.observer = Observer(
            store=stores.observe,
            clock=self._registry.record_clock,
            workspace_id=self._workspace_id,
            machine=self.process_table.machine.name,
            processes=self.process_table.records,
            instance=lambda machine: self.machine_table.instance(machine),
        )
        self._registry.observer = self.observer
        # The stores this workspace's state lives in, whether the state
        # store built them or the caller passed one in directly: delete
        # clears these, not only what the state store would hand out.
        self._planes = (stores.namespace, stores.observe, stores.sessions)
        self._mount_views()
        for name, doc in (profiles or {}).items():
            self._take_profile(name, doc, held=False)
            self._check_profile_mounts(f"profile {name}", self._profiles[name])
        self._use_default_profile(profile)
        # The facade delegates every op to the dispatcher, so FUSE and
        # programmatic ws.vfs walk the same pipeline as a shell command
        # and the policy gates fire exactly once, at that entry point. It runs
        # as the default session, as a bare ``shell`` does, so the
        # default profile confines it too.
        self._op_log = OpLog()
        self._files = WorkspaceFiles(
            self._dispatcher.dispatch,
            self._namespace.readers(self._facade_visibility),
            observer=self.observer,
            bind=self._bind_session,
            records=self._op_log,
            clock=self._registry.record_clock,
            admit=self._admit_write,
            open_stage=self._registry.open_stage,
            write_out=self._registry.write_out,
        )
        self._kernel_mounts = KernelMounts(
            self._files, self._session_mgr, lambda: self._sync_bridge.loop
        )
        self._documents = Documents(
            self._registry,
            self._files,
            self._session_mgr,
            lambda session_id: (
                self._facade_session(session_id) or self._call_session()
            ),
            lambda name: self._compile(self._base_profile(name), name),
            lambda: self.ensure_sessions_loaded(),
            lambda path: self.unmount(path),
            lambda path: self._namespace.session_links().follow_parent(path),
        )
        # Held only while the workspace is a context manager: what
        # lifecycle.patch_process replaced and the block's one loop.
        # Declared here, so an unpatch without a patch restores nothing.
        self._patched: list[Patched] = []
        self._vfs_loop: asyncio.AbstractEventLoop | None = None

        self._runtime_binding = WorkspaceBinding(
            self._program_dispatch,
            self._sandbox_resolver,
            lambda _binding: self.runtime_context(),
            self._files,
            self.get_session,
            self._sandbox_mounts,
            self.process_table,
            self._registry.changes,
            self._local_prefixes,
            self._watched,
            self._check_machine_sync,
            machine_changes=self._machine_changes,
        )
        self.machine_table = MachineTable(
            handles,
            scan_host,
            signal_host,
            stop_host_run,
            host_resources,
            host=self.process_table.machine,
            check_machine_sync=self._check_machine_sync,
        )
        self.machine_table.bind_memory(self._meta)
        self._registry.tools.machines = handles
        self._wire_machines()
        self._program_machine = program_machine(entries, handles)
        bind_machine_mounts(
            self._registry.mounts(), self.machine_table, self._program_machine
        )
        if route_policy is not None:
            self._registry.policies.place(
                RoutePolicy(route_policy, self._script_policy)
            )
        self._runtimes = Runtimes(
            self._registry, self._runtime_binding, self.machine_table
        )
        self._runtimes.resolve(entries)
        self._router = Router(self._registry, self._runtimes, self._namespace)

        self._start_installs(tools, specs)
        self._trees_changed()
        for mounted in self._registry.mounts():
            mounted.trees_changed = self._trees_changed
        self._session_mgr.rules_read = self._read_back
        self.machine_table.hold_handles()

    def _apply_limits(
        self,
        command_limits: Mapping[str, Limit] | None,
        max_body_bytes: str | int | None,
        ceilings: Ceilings | None,
        max_memory: str | int | None,
        max_env: str | int | None,
    ) -> None:
        """Set the workspace's bounds on its registry.

        Args:
            command_limits (Mapping[str, Limit] | None): per-command limits.
            max_body_bytes (str | int | None): the largest body.
            ceilings (Ceilings | None): the host's ceilings.
            max_memory (str | int | None): the workspace's memory.
            max_env (str | int | None): the session variables' bytes.
        """
        check_command_limits(
            command_limits or {}, "workspace", takes_line=True
        )
        self._registry.command_limits = dict(command_limits or {})
        # What the RAM mounts store and what a command builds share the
        # workspace's max_memory; None runs uncapped.
        self._registry.body_limit = (
            MAX_BODY_BYTES
            if max_body_bytes is None
            else parse_limit(max_body_bytes, "max_body_bytes")
        )
        # The host's ceilings hold what the workspace sets, a lifted
        # bound included: max_memory and max_env here, a session's
        # processes.max as a process starts, a line's time limit as the
        # line starts.
        self._registry.ceilings = ceilings or Ceilings()
        memory = under_ceiling(
            None
            if max_memory is None
            else parse_limit(max_memory, "max_memory"),
            self._registry.ceilings.max_memory,
        )
        self._registry.memory = (
            None
            if memory is None
            else MemoryBudget(memory, self._registry.held_in_memory)
        )
        self._registry.index_rows = row_limit(memory)
        self._registry.max_env = under_ceiling(
            None if max_env is None else parse_limit(max_env, "max_env"),
            self._registry.ceilings.max_env,
        )

    def _process_ended(self, record: Process) -> None:
        """Tell the observer a process ended, and the job table, which
        publishes what runs.

        Args:
            record (Process): the process.
        """
        self.observer.trace_process(record)
        self.job_table.process_ended()

    def _trace_job(self, record: Job) -> None:
        """Tell the observer a job started or ended, on the machine it
        runs on.

        Args:
            record (Job): the job.
        """
        process = next(
            (p for p in self.process_table.records() if p.pid == record.pid),
            None,
        )
        self.observer.trace_job(record, process)

    async def _end_lost(self) -> None:
        """End what the daemon before this one left running, as its jobs
        ended: hung up."""
        now = self._clock.now()
        hangup = HANGUP_EXIT_CODE - 128
        store = self.job_table.store
        # Read the store first: a process or line started, or ended,
        # while it answers is this workspace's own by the time it is
        # checked, and keeps the record it wrote.
        records = await store.find_processes()
        own = {record.pid for record in self.process_table.records()}
        for record in records:
            if record.ended_at is None and record.pid not in own:
                store.note(
                    replace(
                        record,
                        state=ProcessState.EXITED,
                        ended_at=now,
                        exit=HANGUP_EXIT_CODE,
                        signal=hangup,
                    )
                )
        lines = await store.find_lines()
        read = {line.id for line in self.line_table.lines()}
        for line in lines:
            if line.ended_at is None and line.id not in read:
                store.note(
                    replace(
                        line,
                        state=LineState.EXITED,
                        ended_at=now,
                        exit=HANGUP_EXIT_CODE,
                        signal=hangup,
                    )
                )

    def _policy_views(
        self,
        session_id: str,
        session: SessionState | None = None,
    ) -> tuple[SessionView, Files, PolicyCaller] | None:
        """What a policy method sees of its session.

        Args:
            session_id (str): the session the method's context names.
            session (SessionState | None): the one it was built from.
        """
        # What every method sees of its session: the one its context was
        # built from when given (a line explain walks), else the one the
        # call is made under when the method's is it (a call's cwd and env
        # included), else the session the id names, the default for none;
        # nothing for an id this workspace holds no session for. Its
        # caller is a copy of that session's id and working directory,
        # so nothing a method does to it reaches the session. The view
        # holds no state of its own, so the last session's is kept.
        if session is None:
            session = get_current_session_unless_foreign(self._session_mgr)
        if session is None or session_id not in ("", session.session_id):
            wanted = session_id or self._session_mgr.default_id
            session = (
                self._session_mgr.get(wanted)
                if self._session_mgr.has(wanted)
                else None
            )
        if session is None:
            return None
        kept = self._kept_view
        if (
            kept is None
            or kept[0] is not session
            or kept[1] is not self.policies
            or kept[3].session_id != session.session_id
        ):
            kept = self._kept_view = (
                session,
                self.policies,
                session_view(session, read_only=True),
                self.vfs._for_session(session.session_id),
            )
        return (
            kept[2],
            kept[3],
            policy_caller(session, self.policies.account),
        )

    def _mount_views(self) -> None:
        """Mount the views the workspace itself serves."""
        # Explicit at the construction site: the history view does not
        # cache reads, so its policy can only ever be bounded, and keeps
        # no listing, since it renders on every read.
        self._registry.mount(
            HISTORY_PREFIX,
            HistoryViewVFS(self.observer),
            MountMode.READ,
            DEFAULT_READ_SPEC,
            write=WritePolicy.UNCONDITIONAL,
            store=NULL_INDEX,
        )
        # One file per program, where PATH finds it: the same lookup
        # which, type and command -v answer from. Each session lists its
        # own programs, so no listing is kept. A program a machine runs
        # is the file the mount beneath shows, the machine's own where
        # its disk lies under the view.
        self._registry.mount(
            BIN_PREFIX,
            BinViewVFS(
                lambda: programs(self._call_session(), self._registry),
                lambda name: program_note(
                    name, self._call_session(), self._registry
                ),
                self._bin_leaves,
                self._bin_beneath,
            ),
            MountMode.READ,
            DEFAULT_READ_SPEC,
            write=WritePolicy.UNCONDITIONAL,
            store=NULL_INDEX,
        )

    def _wire_machines(self) -> None:
        """Send what the job and process tables do to a machine through
        the machine table."""
        self.job_table.run_stopper = lambda record, signum: (
            self.machine_table.stop(self.process_table, record, signum)
        )
        self.process_table.scanner = lambda machine: self.machine_table.scan(
            self.process_table, self._workspace_id, machine
        )
        self.process_table.sender = lambda handle, signum: (
            self.machine_table.send(self.process_table, handle, signum)
        )
        self.process_table.machine_names = lambda: [
            *(str(handle.machine) for handle in self.machine_table.handles()),
            *(str(machine) for machine in self._host_entries()),
        ]
        self.process_table.machine_resources = self.machine_table.resources
        self.process_table.machine_instance = self.machine_table.instance

    def _start_installs(
        self,
        tools: Mapping[str, ToolRegistration] | None,
        specs: list[Any],
    ) -> None:
        """Install the CLIs, bind the clocks and start the kernel mounts.

        Args:
            tools (Mapping[str, ToolRegistration] | None): tool registrations by name.
            specs (list[Any]): the normalized mount specs.
        """
        # Installed CLIs, fully separate from mounts: the YAML `tools:`
        # section gives a spec, config and optional visibility flags. A spec
        # key resolves against the named registry and every entry
        # installs through the same fail-loud path as register_cli.
        try:
            self._registry.tools.install_entries(tools or {})
            self._registry.bind_clocks()
            for spec in specs:
                if spec.backend in KERNEL_BACKENDS:
                    self.add_fuse_mount(
                        spec.prefix, spec.mountpoint, backend=spec.backend
                    )
        except BaseException:
            self._registry.release_clocks()
            raise

    async def history(
        self,
        session_id: str | None = None,
        since: int | None = None,
        last: int | None = None,
        vfs: bool = False,
    ) -> list[dict[str, Any]]:
        """What the hidden recorder holds, oldest first: a ``command``
        entry when a command a line reads starts and a ``result`` entry
        when it ends, naming it as its ``parent``, and with ``vfs`` a
        ``vfs`` entry for every call it made to a mount.

        Args:
            session_id (str | None): only this session's entries.
            since (int | None): only entries at or after this epoch
                millisecond.
            last (int | None): only the newest this many entries; never
                more than HISTFILESIZE.
            vfs (bool): include the ``vfs`` entries.

        Returns:
            list[dict]: The entries, timestamp order.
        """
        kinds = (EVENT_COMMAND, EVENT_RESULT) + ((EVENT_VFS,) if vfs else ())
        picked = [
            e
            for e in await self.observer.events(session_id)
            if e.get("type") in kinds
            and (since is None or e.get("timestamp", 0) >= since)
        ]
        keep = HISTFILESIZE if last is None else min(last, HISTFILESIZE)
        return picked[max(0, len(picked) - keep) :]

    async def explain(
        self, line: str, session_id: str = ""
    ) -> ShellExplanation:
        """What a line would do under a session's profile, without
        running any of it.

        The dry run of the gate every command passes through, so this
        and the refusal an agent would read come out of one place and
        cannot disagree. It runs no command, expands nothing, spends no
        grant and puts no question to a host, which is what makes it
        safe to call about a line nobody typed; a policy deciding it
        reads for real but changes nothing (``DryRun``). The line
        carries the verdict its result would, every answer at
        ``pre_execute`` and its parse tree, each command with every
        policy's answer to it and the runtime that would run it. A line
        a rule refuses, or that waits on the host, is never placed, as
        it is never placed when it runs, and a placement that refuses
        the line gives it the placement's refusal. A hidden path is no
        path to any of it. ``session.explain`` is the same dry run for
        each of a session's entry points.

        Host-side only. The structure of a profile's rules is an
        operator's business, so there is no builtin an agent can type
        to read it.

        Args:
            line (str): the line to judge, as an agent would type it.
            session_id (str): whose profile to judge it under; the
                default session when empty.

        Returns:
            ShellExplanation: the line's verdict and tree.
        """
        await self.ensure_sessions_loaded()
        return await self._dry_run(
            line, self.get_session(session_id or self.default_session_id)
        )

    async def _dry_run(
        self, line: str, session: SessionState
    ) -> ShellExplanation:
        """:meth:`explain` of a line as ``session`` reads it.

        Args:
            line (str): the line to judge.
            session (SessionState): the shell that reads it.
        """
        # Judged inside a line, as the line runs: an ask a deciding
        # policy's read meets refuses like a deny and records nothing.
        sink_token = set_decision_sink(lambda decision: None)
        token = set_explaining(DryRun.DECIDING)
        try:
            with serving():
                return await self._explained(line, session)
        finally:
            reset_caller(token)
            reset_caller(sink_token)

    async def _explained(
        self, line: str, session: SessionState
    ) -> ShellExplanation:
        """:meth:`explain`'s judging, run with its policies deciding.

        Args:
            line (str): the line to judge.
            session (SessionState): the shell that reads it.
        """
        aliases = expanding_aliases(session)
        ast = parse(line, aliases)
        verdicts = await explain_line(
            ast, session, self._registry, self._namespace, JudgmentMode.PREPASS
        )
        opened = explain_redirects(
            ast, session, self._registry, self._namespace
        )
        if holds(verdicts):
            # The run leaves a held line on its static bindings for the
            # gate to answer (``Router.decide``), whole when they take it
            # whole.
            whole = whole_line_runtime(self._registry.runtime_bindings)
            whole_line = whole is not None
            judged = await explain_line(
                ast,
                session,
                self._registry,
                self._namespace,
                JudgmentMode.EXPLAIN_WHOLE_LINE
                if whole_line
                else JudgmentMode.EXPLAIN,
            )
            return explained_line(
                line,
                judged,
                judged if whole_line else verdicts,
                lambda one: (
                    self._router.placement_for(
                        one,
                        RouteDecision(
                            bindings=self._registry.runtime_bindings
                        ),
                    )
                    if whole_line
                    else ""
                ),
                whole_line,
                aliases,
                opened,
                session=session,
            )
        answers, placed = await self._router.placement(
            line,
            session,
            lambda: line_judgments(
                ast, session, self._registry, self._namespace, HandOff()
            ),
        )
        # The run reads a line its placed runtime takes whole as typed,
        # and that reading is its only gate (``admit_line``).
        whole_line = (
            not isinstance(placed, (Deny, Pending))
            and whole_line_runtime(placed.bindings) is not None
        )
        judged = await explain_line(
            ast,
            session,
            self._registry,
            self._namespace,
            JudgmentMode.EXPLAIN_WHOLE_LINE
            if whole_line
            else JudgmentMode.EXPLAIN,
        )
        if isinstance(placed, (Deny, Pending)):
            refused = placement_refused(placed, line)
            said = explained_line(
                line,
                judged,
                verdicts,
                lambda one: "",
                aliases=aliases,
                session=session,
            )
            return dataclasses.replace(
                said,
                answers=answers,
                outcome=(
                    Outcome.ASK
                    if isinstance(placed, Pending)
                    else Outcome.DENY
                ),
                reason=placed.reason,
                source="",
                decision=refused.decision,
                exit_code=refused.exit_code,
                stderr=decode_text(await refused.materialize_stderr()),
            )
        if not whole_line:
            judged = self._router.refuse_disagreeing(judged, placed)
        # A mount command whose paths are a machine's own runs there, as
        # its run hands it over, unless a coded file policy speaks for the
        # session (``operand_machine``).
        file_policy = await self._registry.policies.wants_for(
            "pre_vfs", session.session_id
        )
        said = explained_line(
            line,
            judged,
            judged if whole_line else verdicts,
            self._router.placements(judged, placed, file_policy),
            whole_line,
            aliases,
            opened,
            session=session,
        )
        if whole_line and said.outcome is Outcome.ALLOW:
            # A command routed off the runtime that runs the line whole
            # refuses the line, as the run's admission does.
            off_line = partial(self._router.off_line, decision=placed)
            for one in judged:
                off = await off_line_refusal(one, off_line)
                if off is None or off.decision is None:
                    continue
                return dataclasses.replace(
                    said,
                    answers=answers,
                    outcome=Outcome.DENY,
                    reason=off.decision.reason,
                    source="",
                    decision=off.decision,
                    exit_code=off.exit_code,
                    stderr=decode_text(off.stderr),
                )
        return dataclasses.replace(said, answers=answers)

    @property
    def declared_sources(self) -> Mapping[str, SecretSource]:
        """The `secrets:` declarations this workspace was built with.

        Read by the paths that rebuild a workspace from state: a
        snapshot never carries the block, because it is the
        deployment's credentials, so a same-process rebuild has to
        carry it across or the restored pointers name instances the new
        workspace never heard of.
        """
        return self._declared_sources

    @property
    def clock(self) -> Clock:
        """The clock this workspace reads time and waits on; a rebuild
        that shares its mounts runs on it too."""
        return self._clock

    async def _secret_sources(self) -> Mapping[str, ResolvedSource]:
        """The declared source instances, built once.

        Deferred rather than done in the constructor because building
        one reads its bootstrap pointers, and a dotenv file is I/O. The
        first line that fills pays for it; every later line reads the
        table. Resolution touches only the process env and dotenv
        files, never a remote store, so a failure here is a bad
        declaration and rightly fails every line, while an unreachable
        store still fails only the names that want it.
        """
        if self._secret_sources_built is not None:
            return self._secret_sources_built
        # The in-flight resolution is cached, not just its result: two
        # sessions filling concurrently would both find the memo empty
        # across the await and read every bootstrap source twice, and a
        # rotation between the two reads would leave the loser's config
        # on one of the lines. Cleared either way, so a failed
        # resolution is retried by the next line rather than pinned
        # forever.
        task = self._secret_sources_task
        if task is None:
            task = asyncio.ensure_future(
                resolve_sources(self._declared_sources)
            )
            self._secret_sources_task = task
        try:
            # Shielded: the task is shared, so a waiter whose own
            # execute() is cancelled (a wait_for timeout) must not take
            # the resolution down with it and cancel the other session
            # too.
            built = await asyncio.shield(task)
        finally:
            # Cleared only once the shared task itself is finished. A
            # cancelled waiter dropping the handle would leave the next
            # caller starting a second resolution beside the one still
            # running.
            if task.done():
                self._secret_sources_task = None
        self._secret_sources_built = built
        return built

    async def _fill_tree_env(
        self, session: SessionState, names: frozenset[str]
    ) -> None:
        """Fetch the managed names a tree a mount serves reads.

        The line's own fill cannot tell which mount's tree a head word
        reaches, since a ``cd`` before it on the line picks another, so
        the executor asks here once it has picked the mount. Like the
        line's fill, a failed fetch raises SecretsError.

        Args:
            session (SessionState): the session the command runs in.
            names (frozenset[str]): the tree's invoked env names.
        """
        if names and self._has_managed_env:
            await fill_env(session, names, await self._secret_sources())

    @property
    def _has_managed_env(self) -> bool:
        """True once any session may hold a managed variable.

        The manager owns the fact because sessions are where pointers
        live: the workspace's env block, a created session's own
        entries, a hydrated record and a snapshot all land there. The
        executor skips the fill pass entirely while this is False.
        """
        return self._session_mgr.has_managed_env

    @property
    def vfs(self) -> WorkspaceFiles:
        """The file API: read/write/stat/readdir/... against the mounts.

        Named as TypeScript names it (`ws.vfs`), so one host API reads the
        same in both languages.
        """
        return self._files

    @property
    def tools(self) -> MirageToolOperations:
        """The agent tools as the default session; ``Session.tools``
        for another."""
        return self._session_tools(None)

    def _session_tools(self, session_id: str | None) -> MirageToolOperations:
        """The one tool table a session has, made on first use.

        Every caller in the process shares it, so a file the agent read
        through one is guarded when it writes through another. Closing
        the session drops it. None is the default session as it is when
        each call runs, so its table keeps working when a snapshot load
        or an attach re-keys the default; an id stays that session.

        Args:
            session_id (str | None): the session, or None for the
                default.
        """
        tools = self._tools.get(session_id)
        if tools is None:
            tools = MirageToolOperations(Session(self, session_id))
            self._tools[session_id] = tools
        return tools

    async def _session_reads(
        self, session_id: str | None
    ) -> FileVersionTracker:
        """The read history the agent tools keep for one session.

        Every guarded table of the session shares it, the one following
        the default included, so a read through ``ws.tools`` guards a
        write through ``Session(ws, id).tools``. Sessions load first, so
        the default's id is final before it is looked up. Closing the
        session drops it, and a snapshot restore drops them all.

        Args:
            session_id (str | None): the session, or None for the
                default as it is now.
        """
        await self.ensure_sessions_loaded()
        sid = self.default_session_id if session_id is None else session_id
        reads = self._reads.get(sid)
        if reads is None:
            reads = FileVersionTracker(self.vfs._for_session(sid))
            self._reads[sid] = reads
        return reads

    @property
    def namespace(self) -> Namespace:
        return self._namespace

    @property
    def cache(self) -> FileCacheMixin:
        return self._cache

    @property
    def policies(self) -> Policies:
        """The workspace's admission policies; add() registers more.

        Ordered, built-ins first; on a pre method the first Deny wins, so
        adding a policy can only restrict the workspace.
        """
        return self._registry.policies

    @property
    def decisions(self) -> Decisions:
        """The host's entry point on asked commands: ``list()`` every record,
        ``pending()`` the ones waiting, ``answer(id, outcome, scope)``
        one, and the agent's retry passes or is refused.
        """
        return self._registry.decisions

    @property
    def max_drain_bytes(self) -> int | None:
        return self._cache.max_drain_bytes

    @max_drain_bytes.setter
    def max_drain_bytes(self, value: int | None) -> None:
        self._cache.max_drain_bytes = value

    def mounts(self) -> list[MountEntry]:
        return self._registry.mounts()

    @property
    def revisions(self) -> dict[str, str]:
        """Flat view of every mount's installed revision pins.

        Derived (read-only) — the source of truth lives per-mount on
        ``mount.revisions``. Useful for tests, audit ("which paths got
        pinned at load?"), and debugging. Empty until a snapshot is
        loaded with revisions in its manifest.
        """
        out: dict[str, str] = {}
        for m in self._registry.mounts():
            if m.revisions:
                out.update(m.revisions)
        return out

    def mount(self, prefix: str) -> MountEntry:
        return self._registry.mount_for(prefix)

    @property
    def _shutting_down(self) -> bool:
        """Reject lifecycle changes while runtimes drain into open mounts."""
        return self._closing or self._closed

    def add_mount(
        self,
        prefix: str,
        vfs: VFS,
        mode: MountMode = MountMode.READ,
        read: ReadSpec | None = None,
        vfs_ref: str | None = None,
        index: IndexConfig | None = None,
        write: WritePolicy | str | None = None,
    ) -> MountEntry:
        """Add a VFS to a running workspace, mirroring TS ``addMount``.

        The runtime entry point runs the same read-policy verdict the
        constructor does: a mount added here is no more able to declare
        a policy its backend cannot honour than one declared in YAML.

        Args:
            prefix (str): virtual mount point; duplicates are refused.
            vfs (VFS): VFS providing commands and ops.
            mode (MountMode): access mode, read-only unless explicitly raised.
            read (ReadSpec | None): the mount's read policy; None takes
                the workspace default.
            vfs_ref (str | None): the ``vfs:`` value the driver was built
                from, recorded for snapshots; None for one built in code.
            index (IndexConfig | None): the mount's own index; None takes
                the workspace's.
            write (WritePolicy | str | None): the mount's write policy;
                None takes the workspace default. It is judged like the
                constructor's.

        Returns:
            MountEntry: the installed mount, with its normalized prefix.

        Raises:
            SharedStorageError: the VFS is already mounted, or it is a
                disk on a folder a mounted disk already has.
            ValueError: the backend cannot honour the declared policy.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        previous = self._registry.mounts()
        synced = {
            entry.prefix: entry.sync
            for entry in previous
            if entry.sync is not None
        }
        validate_sync_prefixes([prefix], synced)
        check_vfs(prefix, vfs)
        resolved_read = read if read is not None else self._read_default
        own = index if index is not None else self._index_config
        check_read_capability(prefix, vfs, resolved_read, own)
        resolved_write = (
            coerce_write_policy(write)
            if write is not None
            else self._write_default
        )
        check_write_capability(
            prefix,
            vfs,
            resolved_write,
            mode,
            self._cache.cache_limit > 0 and vfs.caches_reads,
        )
        self._registry.check_vfs_available(vfs)
        handed = [cmd for cmd in vfs.commands() if isinstance(cmd, CLI)]
        if handed:
            self._check_trees(self._grammars(handed))
        if isinstance(vfs, MachineVFS):
            if self._program_machine is None:
                raise ValueError(
                    f"mount {prefix!r}: a machine mount needs a workspace with machines"
                )
            vfs.bind_machines(self.machine_table, self._program_machine)
        entry = self._registry.mount(
            prefix,
            vfs,
            mode,
            resolved_read,
            write=resolved_write,
            index=own,
            vfs_ref=vfs_ref,
        )
        prepare_added_mount(self._registry, entry, previous)
        self._namespace.mount_added(entry.prefix)
        self._registry.rows_changed()
        entry.trees_changed = self._trees_changed
        if handed:
            self._restate_trees(self._grammars())
        self._tools_changed()
        return entry

    async def unmount(self, prefix: str) -> None:
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")

        def unmounted(normalized: str) -> None:
            self._documents.views.pop(normalized.rstrip("/"), None)
            self._tools_changed()

        await unmount_prefix(
            self._registry,
            prefix,
            lambda: self._shutting_down,
            self._shared_mounts,
            unmounted,
        )

    def set_mount_mode(self, prefix: str, mode: MountMode) -> None:
        """Change an exact mount's ceiling, retaining data and session caps.

        Args:
            prefix (str): mount prefix, not a path inside a mount.
            mode (MountMode): the replacement read, write or exec mode.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        mode = parse_mount_mode(mode)
        entry = self._registry.mount_for_prefix(prefix)
        entry.mode = mode
        self._registry.rows_changed()
        self._registry.changes.note(entry.prefix)
        self._tools_changed()

    def add_fuse_mount(
        self,
        prefix: str,
        mountpoint: str | None = None,
        session_id: str | None = None,
        backend: str | MountBackend = MountBackend.FUSE,
    ) -> str:
        """Expose ``prefix`` at a real mountpoint and return its path.

        Args:
            prefix (str): the virtual prefix to expose.
            mountpoint (str | None): where to mount; None picks a path.
            session_id (str | None): session whose mount grants scope
                every op served through this mountpoint.
            backend (str | MountBackend): fuse, fskit or nfs.
        """
        return self._kernel_mounts.add(
            prefix, mountpoint, session_id, backend=backend
        )

    def remove_fuse_mount(
        self, prefix: str, session_id: str | None = None
    ) -> None:
        self._kernel_mounts.remove(prefix, session_id)

    @property
    def fuse_mountpoint(self) -> str | None:
        return self._kernel_mounts.mountpoint

    @property
    def fuse_mountpoints(self) -> dict[str, str]:
        return self._kernel_mounts.mountpoints

    @property
    def kernel_backends(self) -> dict[str, MountBackend]:
        return self._kernel_mounts.backends

    def on_tools_changed(
        self, callback: Callable[[], None]
    ) -> Callable[[], None]:
        """Track changes to tools, mounts, machines and profiles, plus closure.

        Args:
            callback (Callable[[], None]): synchronous listener called on the
                thread that changed the workspace.

        Returns:
            Callable[[], None]: unsubscribe the listener.
        """
        with self._tool_listener_lock:
            if self._shutting_down:
                raise RuntimeError("Workspace is closed")
            self._tool_listeners[id(callback)] = callback

        def unsubscribe() -> None:
            with self._tool_listener_lock:
                self._tool_listeners.pop(id(callback), None)

        return unsubscribe

    def _tools_changed(self) -> None:
        with self._tool_listener_lock:
            listeners = tuple(self._tool_listeners.values())
            if self._shutting_down:
                self._tool_listeners.clear()
        for callback in listeners:
            try:
                callback()
            except Exception:
                logger.debug("tool change listener failed")

    async def add_tools(
        self,
        tools: ToolInput,
        *,
        secrets: Mapping[str, SecretSource] | None = None,
        connections: Mapping[str, Connection] | None = None,
    ) -> None:
        """Register named ``Tool`` declarations or their dictionary forms.

        The workspace resolves credentials and discovers operations before
        making the batch available to existing and future sessions.

        Args:
            tools (ToolInput): registrations by name, each with one
                ``source`` and optional ``interfaces``, ``config``, ``machine`` or
                ``runtime``. A built-in or remote source may take ``auth``
                for this registration or a named ``connection``.
            secrets (Mapping[str, SecretSource] | None): additional credential
                sources scoped to this registration.
            connections (Mapping[str, Connection] | None): additional credentials
                scoped to this registration. Names must be distinct from the
                workspace's own connections.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        from mirage.config import (  # noqa: PLC0415 - cold start
            build_tool_entries,
        )

        entries = await self._registering(
            build_tool_entries(
                tools,
                machines=self._registry.tools.machines,
                secrets={**self.declared_sources, **(secrets or {})},
                connections=self._connections.for_registration(connections),
                network=self.network,
                admit=self._admit_server,
            )
        )
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        await self._registry.tools.extend(entries, self._trees_changed)
        self._tools_changed()

    async def _admit_server(self, name: str, server: MCPConfig) -> None:
        """Refuse an MCP server whose command line the default session's
        policy would not run as typed (:meth:`explain`), before it starts:
        the server is a program on a machine like any the agent types,
        judged by the config it starts with. The line is read as a new
        shell started from the default session reads it, from the
        server's ``cwd`` or else the session's, as a typed line runs, with
        none of the session's functions, since the machine runs the
        program itself. An ask refuses like a deny, approved or not, as at
        every entry point that cannot ask. A server reached by URL starts
        nothing and passes.

        Args:
            name (str): what the refusal names (``tools.<key>`` or the
                server's name).
            server (MCPConfig): the server's config.

        Raises:
            PolicyDenied: a policy refuses the line or asks about it.
        """
        if server.command is None:
            return
        await self.ensure_sessions_loaded()
        shell = self.get_session(self.default_session_id).new_shell()
        shell.functions = {}
        if server.cwd is not None:
            shell.cwd = server.cwd
        explained = await self._dry_run(
            shell_join([server.command, *(server.args or [])]), shell
        )
        if explained.outcome is Outcome.ALLOW:
            return
        decision = explained.decision
        if decision is None or decision.kind == "pending":
            decision = PolicyDecision(kind="deny", reason=explained.reason)
        raise PolicyDenied(
            f"{name}: {describe_decision(decision)}", decision=decision
        )

    async def _registering(self, work: Coroutine[Any, Any, T]) -> T:
        """Run a registration's discovery as a task the workspace's close
        cancels and waits out, so no listing reaches a machine once the
        machines close; a caller the close cut off gets ``Workspace is
        closed``.

        Args:
            work (Coroutine[Any, Any, T]): the discovery.
        """
        if self._shutting_down:
            work.close()
            raise RuntimeError("Workspace is closed")
        task = asyncio.create_task(work)
        self._registrations.add(task)
        task.add_done_callback(self._registrations.discard)
        try:
            return await task
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if self._closing and (current is None or not current.cancelling()):
                raise RuntimeError("Workspace is closed") from None
            raise

    async def remove_tool(self, name: str) -> None:
        """Remove one source and all its interfaces from every session.

        Args:
            name (str): the original key in the workspace tools map.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        install = self._registry.tools.by_source(name)
        if install is None:
            raise ToolNotFoundError(f"tool {name!r} is not installed")
        await self.unregister_cli(install.name)

    def register_cli(
        self,
        name: str,
        spec: CLI,
        config: Mapping[str, JsonValue] | BaseModel | None = None,
        *,
        code_mode: bool | None = None,
        mcp: bool = False,
        shell: bool = True,
    ) -> CLIInstall:
        """Install a CLI under a head word, fully separate from mounts.

        Args:
            name (str): head word to install under (the dispatch key;
                two installs of one spec under different names are two
                accounts).
            spec (CLI): the program tree.
            config (Mapping[str, JsonValue] | BaseModel | None):
                installation config: a mapping, validated through the
                spec's ``config_model`` (fail loud at install time), or
                an instance of that model or of a subclass of it (a
                mount config on the same account) that sets none of the
                subclass's own fields, narrowed to the model's fields.
            code_mode (bool | None): expose functions in Code Mode. Programs
                require opt-in. Other CLIs are available by default.
            mcp (bool): expose its operations as individual MCP tools.
            shell (bool): expose its command in the virtual shell.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        grammars = {
            **self._grammars(),
            name: _tree_grammar(spec),
        }
        self._check_trees(grammars)
        install = self._registry.tools.install(
            name,
            spec,
            config,
            code_mode=code_mode,
            mcp=mcp,
            shell_enabled=shell,
        )
        self._restate_trees(grammars)
        self._tools_changed()
        return install

    async def register_mcp(
        self,
        name: str,
        config: Mapping[str, JsonValue],
        *,
        cli: str | None = None,
        code_mode: bool = True,
        mcp: bool = True,
    ) -> ToolInstall:
        """Connect an MCP server, optionally installing a virtual command.

        Args:
            name (str): the server name used by Code Mode, independent of the CLI alias.
            config (Mapping[str, JsonValue]): the server URL and
                credentials, or its command and the machine that runs it.
            cli (str | None): optional command name.
            code_mode (bool): make its tools available to programs.
            mcp (bool): serve its individual tools over MCP.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        check_source_name(name)
        check_interfaces(name, cli is not None, code_mode, mcp)
        if cli is None:
            self._registry.tools.check_name(name, "MCP server")
        validated = MCPConfig.model_validate(config)
        await self._admit_server(name, validated)
        source = await self._registering(
            run_with_network(
                self._registry.network,
                mcp_tools.mcp_source(
                    validated, self._registry.tools.machine_for(validated)
                ),
            )
        )
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        await self._registry.tools.extend(
            {
                name: {
                    "spec": source,
                    "config": dict(config),
                    "interfaces": ResolvedToolInterfaces(
                        shell=cli is not None,
                        alias=cli if cli is not None else name,
                        code_mode=code_mode,
                        mcp=mcp,
                    ),
                }
            },
            self._trees_changed,
        )
        self._tools_changed()
        install = self._registry.tools.by_source(name)
        assert install is not None
        return install

    async def unregister_mcp(self, name: str) -> None:
        """Disconnect an MCP server and close its client.

        Args:
            name (str): the original MCP server name.
        """
        install = self._registry.tools.by_source(name)
        if install is None or not isinstance(
            source_of(install), mcp_tools.MCPSource
        ):
            raise KeyError(f"MCP server {name!r} is not registered")
        await self.unregister_cli(install.name)

    async def unregister_cli(self, name: str) -> None:
        """Remove an installed CLI and close its client; its head word
        stops resolving (127).

        Args:
            name (str): installed head word.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        await self._registry.tools.uninstall(name, self._tools_changed)

    def clis(self) -> dict[str, CLIInstall]:
        """Snapshot of the installed CLIs keyed by head word."""
        return self._registry.tools.items()

    def _local_prefixes(self, machine: str) -> list[str]:
        """The prefixes reserved for local replicas or held by the machine
        at the same path.

        Args:
            machine (str): the machine's name under ``machines:``.
        """
        return [
            entry.prefix
            for entry in self._registry.mounts()
            if (
                entry.sync is not None
                and entry.sync.mode in ("lifecycle", "command")
            )
            or (
                isinstance(entry.vfs, MachineVFS)
                and entry.vfs.shows_own(machine, entry.prefix)
            )
        ]

    def _machine_changes(self, prefix: str) -> MachineChanges | None:
        """The paths machines changed under the ``sync: never`` mount at
        ``prefix``; None for any other mount.

        Args:
            prefix (str): a mount prefix.
        """
        want = prefix.rstrip("/")
        for entry in self._registry.mounts():
            if entry.prefix.rstrip("/") == want:
                return entry.machine_changes
        return None

    def _check_machine_sync(self) -> None:
        for entry in self._registry.mounts():
            if entry.sync is not None and entry.sync.mode != "never":
                raise SyncModeNotImplementedError(
                    mode=entry.sync.mode,
                    prefix=entry.prefix.rstrip("/") or "/",
                )

    async def _watched(self, session_id: str) -> bool:
        """Whether a policy judges ``session_id``'s file calls
        (``pre_vfs`` or ``post_vfs``), so a machine keeps none of them.

        Args:
            session_id (str): the session a machine is served as.
        """
        policies = self._registry.policies
        return await policies.wants_for(
            "pre_vfs", session_id
        ) or await policies.wants_for("post_vfs", session_id)

    def _sandbox_mounts(self) -> list[str]:
        """The mount prefixes a sandboxed runtime may be told of, read live.

        Two are withheld, and neither is withheld for being ``/``. An
        explicit root mount is forwarded like any other prefix, and a
        runtime that cannot serve it refuses on its own (pyodide does,
        because Emscripten already owns ``/``). What is withheld is the
        history and program views, which are shell surfaces rather than
        places to put files (a runtime has its own ``/usr/bin``), and the
        synthetic root anchor, which nobody mounted: the workspace adds it
        so arg-less commands and root listing have somewhere to resolve,
        so announcing it as a mount would make every runtime report a
        claim on a VFS the embedder never asked for (TS
        ``sandboxMounts``).
        """
        prefixes: list[str] = []
        for entry in self._registry.mounts():
            if entry.prefix in (
                HISTORY_PREFIX,
                HISTORY_PREFIX + "/",
                BIN_PREFIX + "/",
            ):
                continue
            if self._implicit_root and entry.prefix == "/":
                continue
            prefixes.append(entry.prefix)
        return prefixes

    def _sandbox_visible_mounts(self) -> list[str]:
        """The mount prefixes announced to sandboxed runtimes, read live.

        Those of ``_sandbox_mounts`` the bound session sees: a runtime
        that builds its own tree from this list would otherwise show a
        hidden mount's name (TS ``sandboxVisibleMounts``).
        """
        vis = session_visibility()
        return [
            prefix
            for prefix in self._sandbox_mounts()
            if path_visible(vis, prefix.rstrip("/") or "/")
        ]

    def _bin_leaves(self, name: str) -> bool:
        """Whether the ``/usr/bin`` view leaves ``name`` to the mount
        beneath it: a program a machine runs, or a name none of Mirage's
        layers runs as a program.

        Args:
            name (str): a name under the view.
        """
        session = self._call_session()
        return (
            lookup_machine(name, session, self._registry, None, True)
            is not None
            or program(name, session, self._registry) is None
        )

    def _bin_beneath(self, virtual: str) -> tuple[VFS, PathSpec] | None:
        """The mount beneath the ``/usr/bin`` view and the path in it,
        for a virtual path under the view; None when nothing lies there.

        Args:
            virtual (str): an absolute virtual path under the view.

        Raises:
            DirtyOnMachineError: a machine changed the path under a
                ``sync: never`` mount beneath.
        """
        view = self._registry.try_mount_for_prefix(BIN_PREFIX)
        entry = (
            None
            if view is None
            else self._registry.mount_beneath(view, virtual)
        )
        if entry is None:
            return None
        if entry.machine_changes is not None:
            entry.machine_changes.check(virtual)
        return entry.vfs, PathSpec(
            virtual=virtual,
            directory=parent(virtual),
            vfs_path=mount_key(virtual, entry.prefix),
        )

    def _call_session(self) -> SessionState:
        """The session an op runs under: the bound one, else the default."""
        return get_current_session_for(
            self._session_mgr
        ) or self._session_mgr.get(self._session_mgr.default_id)

    def runtime_context(self, session_id: str | None = None) -> RuntimeContext:
        """Capture local entry points for an adapter, scoped to one session.

        With no id, use this workspace's active session or its default.
        Calling a runtime directly remains a host API, outside shell admission.
        """
        session = (
            self._session_mgr.get(session_id)
            if session_id is not None
            else self._call_session()
        )
        token = set_current_session(session, self._session_mgr)
        try:
            return capture_binding(
                self._runtime_binding,
                ctx=Context(
                    vfs=Files(
                        self.dispatch,
                        self._namespace.readers(
                            lambda _session: session.visibility
                        ),
                        clock=self._registry.record_clock,
                    ),
                    session=session_view(session),
                    processes=self._session_processes(session),
                    cwd=PathSpec.from_str_path(session.cwd),
                    env=env_snapshot(session),
                ),
                restricted_mounts=restricted_mounts_for(
                    session, self._sandbox_mounts()
                ),
            )
        finally:
            reset_caller(token)

    def spawn(
        self, request: SpawnRequest, session_id: str | None = None
    ) -> ChildProcess:
        """Spawn literal argv through admission in an isolated session fork.

        Args:
            request (SpawnRequest): program, arguments and launch overrides.
            session_id (str | None): host-selected session; defaults to
                the active session.
        """
        session = (
            self._session_mgr.get(session_id)
            if session_id is not None
            else self._call_session()
        )
        with serving():
            return self._spawn_for_session(request, session)

    def _session_processes(self, session: SessionState) -> SessionProcesses:
        parent_pid = session.process_id
        processes = self.process_table.for_session(
            session.session_id, lambda: session.processes
        )

        def spawn(request: SpawnRequest) -> ChildProcess:
            processes.check_spawn()
            child = session.fork(process_id=parent_pid)
            with serving():
                return self._spawn_for_session(request, child)

        return replace(
            processes,
            spawn=spawn,
            depth=session.process_depth,
            pid=session.bash_pid,
        )

    def _spawn_for_session(
        self, request: SpawnRequest, session: SessionState
    ) -> ChildProcess:
        if self._closing or self._closed:
            raise RuntimeError("Workspace is closed")
        if session.process_depth >= PROCESS_DEPTH_LIMIT:
            raise RuntimeError(
                f"process nesting limit ({PROCESS_DEPTH_LIMIT}) reached"
            )
        argv = tuple(request.argv)
        literal_tree(argv)
        head = argv[0]
        name = (
            head[len(BIN_PREFIX) + 1 :]
            if head.startswith(BIN_PREFIX + "/")
            else head
        )
        if "/" not in name:
            if (
                program(name, session, self._registry) is None
                and lookup(name, session, self._registry) != Consumer.EXTERNAL
            ):
                raise enoent(head)
            argv = (name, *argv[1:])
        cwd = request.cwd or PathSpec.from_str_path(session.cwd)
        inherited_env = {} if request.replace_env else env_snapshot(session)
        child = session.fork(
            cwd=cwd.virtual,
            vars=vars_from_env(inherited_env),
            functions={},
            process_depth=session.process_depth + 1,
        )
        if "PWD" not in inherited_env:
            child.vars["PWD"] = replace(child.vars["PWD"], attrs=frozenset())
        child.aliases = {}
        # The child's stdout is its handle's result, as a typed line's is
        # the terminal, so the command limits bound what it hands back
        # wherever the parent's own output goes.
        child.terminal_output = True
        input_stream, output = (
            ProcessInput(self.io.buffer_bytes),
            ProcessOutput(request.merge_stderr, self.io.buffer_bytes),
        )
        env = dict(request.env) if request.env is not None else None
        owner = self._session_mgr.get(session.session_id)
        admission = self.process_table.for_session(
            session.session_id, lambda: owner.processes
        )

        async def run() -> int:
            await self.job_table.claim()
            await self.ensure_sessions_loaded()
            if self._session_mgr.get(session.session_id) is not owner:
                raise RuntimeError(
                    "session changed during hydration; retry spawn after "
                    "ensure_sessions_loaded"
                )
            admission.check_spawn()
            token = set_current_session(child, self._session_mgr)
            program_token = set_program_invocation(child)
            try:
                view = session_view(child)
                for name, value in (env or {}).items():
                    await view.set(name, value)
                    await view.mark(name, VarAttr.EXPORT, True)
                result = await execute_line(
                    self._execute_env(),
                    shell_join(argv),
                    child.session_id,
                    input_stream.stream(),
                    cwd=None,
                    env=None,
                    cancel=None,
                    record=True,
                    routing_decision=None,
                    argv=argv,
                    sink=output,
                )
                await output.emit(
                    Channel.STDOUT, await materialize(result.stdout)
                )
                await output.emit(
                    Channel.STDERR, await materialize(result.stderr)
                )
                return result.exit_code
            finally:
                reset_caller(program_token)
                reset_caller(token)
                input_stream.stop()
                output.end()

        process = self.process_table.start(
            session_id=child.session_id,
            command=shell_join(argv),
            cwd=cwd,
            run=run,
            parent=session.process_id,
            limit=session.processes.max,
        )
        child.process_id = process.record.pid
        child.shell_pid = process.record.pid

        def cancel(signal: int) -> None:
            process.terminate(signal)
            input_stream.stop()
            output.stop()

        return ChildProcess(process, input_stream, output, cancel)

    def engines(self) -> list[Runtime[Any]]:
        """The engine each machine runs, first capturer first, each
        named for its machine. Mirage's own command engine is no
        machine, so it is not among them."""
        return [
            entry
            for entry in self._runtimes.entries
            if not isinstance(entry, WorkspaceRuntime)
        ]

    def add_machine(self, name: str, spec: MachineSpec) -> Runtime[Any]:
        """Add a machine to the workspace's ordered set;
        ``Runtimes.add`` places it.

        Args:
            name (str): the machine's name.
            spec (MachineSpec): an engine, or the entry as YAML spells
                it (``{provider: in_process, runtime: monty}``).

        Raises:
            ValueError: an entry ``build_entry`` refuses, a machine
                provider, or a duplicate name.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        runtime = self._runtimes.add(name, spec)
        self._tools_changed()
        return runtime

    async def remove_machine(self, name: str) -> None:
        """Remove a machine, closing its engine once its runs finish.

        Args:
            name (str): the machine's name; ``workspace`` is permanent.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        await self._runtimes.remove(name, self._tools_changed)

    @property
    def _cwd(self) -> str:
        return self._session_mgr.cwd

    @_cwd.setter
    def _cwd(self, value: str) -> None:
        self._session_mgr.cwd = value

    @property
    def env(self) -> Mapping[str, str]:
        return self._session_mgr.env

    @env.setter
    def env(self, value: dict[str, str]) -> None:
        self._session_mgr.env = value

    async def vfs_md(
        self,
        path: str | PathSpec | None = None,
        *,
        profile: str | None = None,
        session_id: str | None = None,
    ) -> str:
        """Render VFS Markdown, optionally exposing a live file in the workspace.

        Args:
            path (str | PathSpec | None): existing-parent virtual destination.
            profile (str | None): named profile preview; requires no path or session.
            session_id (str | None): session scope, otherwise workspace-wide exposure.
        """
        return await self._documents.get("vfs", path, profile, session_id)

    async def skill_md(
        self,
        path: str | PathSpec | None = None,
        *,
        profile: str | None = None,
        session_id: str | None = None,
    ) -> str:
        """Render the skill: the registered CLIs and their help, as the
        profile allows them; ``vfs_md`` says what each mount supports.
        Optionally exposes a live file.

        Args:
            path (str | PathSpec | None): existing-parent virtual destination.
            profile (str | None): named profile preview; requires no path or session.
            session_id (str | None): session scope, otherwise workspace-wide exposure.
        """
        return await self._documents.get("skill", path, profile, session_id)

    # ── lifecycle ───────────────────────────────────────────────────────────

    def __enter__(self) -> "Workspace":
        self._vfs_loop = self._sync_bridge.context_loop()
        self._patched = patch_process(self._files, self._vfs_loop)
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        _exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        unpatch_process(self._patched)
        self._patched = []
        try:
            caller = asyncio.get_running_loop()
        except RuntimeError:
            caller = None
        try:
            if self._async_closed:
                if self._close_error is not None:
                    raise self._close_error
            else:
                assert self._vfs_loop is not None
                with blocking():
                    self._sync_bridge.close_sync(
                        partial(
                            self._close, drop_state=False, blocked_loop=caller
                        ),
                        self._vfs_loop,
                    )
        finally:
            loop, self._vfs_loop = self._vfs_loop, None
            self._sync_bridge.shutdown()
            if loop is not None and not loop.is_closed():
                loop.close()

    def _run_sync(self, run: Callable[[], Awaitable[T]], async_name: str) -> T:
        """Run an adapter tool on the shared owner.

        Args:
            run (Callable[[], Awaitable[T]]): deferred async tool call.
            async_name (str): async method recommended on refusal.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")

        async def checked() -> T:
            if self._shutting_down:
                raise RuntimeError("Workspace is closed")
            return await run()

        return self._sync_bridge.run(checked, async_name)

    @property
    def io(self) -> IOConfig:
        """Limits shared by this workspace's streaming queues."""
        return self._registry.io

    @property
    def network(self) -> NetworkSetting:
        """The workspace's ``network`` setting, as it was written."""
        return self._network

    @property
    def code_mode(self) -> CodeMode:
        """Whose code mode a program's functions answer as: ``codex``
        or ``claude_code``."""
        return self._registry.code_mode

    @property
    def code_mode_limits(self) -> CodeModeLimits:
        return self._registry.code_mode_limits

    async def get_settings(self) -> WorkspaceSettings:
        """Read the effective settings without exposing the workspace config."""
        return WorkspaceSettings(
            code_mode=self.code_mode, code_mode_limits=self.code_mode_limits
        )

    async def update_settings(
        self, **changes: Unpack[SettingsUpdate]
    ) -> WorkspaceSettings:
        """Update Code Mode for subsequent programs. None resets a setting.

        Args:
            **changes (SettingsUpdate): only the settings to change.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        if isinstance(
            limits := changes.get("code_mode_limits"), CodeModeLimits
        ):
            changes["code_mode_limits"] = limits.model_dump()
        patch = WorkspaceSettingsPatch.model_validate(changes)
        current = await self.get_settings()
        settings = WorkspaceSettings.from_config(
            patch.apply(current.model_dump())
        )
        if settings != current:
            self._registry.code_mode = settings.code_mode
            self._registry.code_mode_limits = settings.code_mode_limits
            self._tools_changed()
        return settings

    def code_runtimes(self) -> tuple[CodeRuntime, ...]:
        """The sandboxes ``code_execute`` runs a program on: ``monty``
        when ``python3`` runs on Monty, ``quickjs`` when ``node`` runs on
        QuickJS, each handing a program the workspace's functions
        (``CodeModeMixin``). The host's own python3 does not count."""
        bound = self._registry.runtime_bindings
        return tuple(
            name
            for name, command in INTERPRETERS.items()
            if isinstance(runtime := bound.get(command), LanguageRuntime)
            and isinstance(runtime, CodeModeMixin)
            and type(runtime).name == name
        )

    def code_machine(self, runtime: CodeRuntime) -> str:
        """The machine ``code_execute`` places a ``runtime`` program on:
        the one its interpreter is bound to.

        Args:
            runtime (CodeRuntime): one of ``code_runtimes()``.
        """
        return str(self._registry.runtime_bindings[INTERPRETERS[runtime]].name)

    @property
    def system_time(self) -> str | None:
        """The workspace's ``system_time``, as it was written; None for
        the host's time."""
        return self._system_time

    @property
    def registry(self) -> MountRegistry:
        """Mount table; consumed by the event runtime."""
        return self._registry

    def attach_event_runtime(self, runtime: EventRuntime) -> None:
        """Install the event runtime that ``events`` delegates to.

        Only needed to customize the runtime; the default attaches
        lazily on first ``events``/``notify``. The workspace closes it
        on ``close``.

        Args:
            runtime (EventRuntime): Runtime to attach.

        Raises:
            RuntimeError: The workspace is closed, or a runtime is
                already attached.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        self._events.attach(runtime)

    async def detach_event_runtime(self) -> None:
        """Close and drop the attached event runtime, if any.

        Active ``events`` iterators finish cleanly. Afterwards the next
        ``events``/``notify`` lazily attaches a fresh default runtime.
        """
        await self._events.detach()

    def events(
        self, path: str | PathSpec | Sequence[str | PathSpec]
    ) -> AsyncIterator[FileEvent]:
        """Stream externally observed changes under ``path``.

        The root's shape defines the depth, GNU shell glob style: a
        literal directory is its whole subtree, ``/dir/*`` is the
        entries at that level (shallow), ``/dir/*/`` is everything
        inside child directories. The default event runtime attaches
        lazily on first use; call ``attach_event_runtime`` beforehand
        only to customize it. The str tolerance lives only
        here, at the consumer boundary (mirroring ``Files``); the
        runtime below is PathSpec-only.

        Args:
            path (str | PathSpec | Sequence[str | PathSpec]): Event
                root or roots; plain strings are coerced. Each root
                may carry glob segments (``/nc/data/*.txt``).
        """
        raw = [path] if isinstance(path, (str, PathSpec)) else list(path)
        specs = [
            p if isinstance(p, PathSpec) else PathSpec.from_str_path(p)
            for p in raw
        ]
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        return self._events.events(specs)

    async def notify(self, change: FileEvent) -> None:
        """Inject one externally observed change into the event
        runtime: record it for the machines its path is served to,
        invalidate its caches, then deliver it to every matching
        subscription.

        The single entry point for consumer-side detection (webhook
        receiver or poll loop over ``VFS.delta_hook()``); see
        ``mirage.events.EventHub.notify``.

        Args:
            change (FileEvent): Observed change.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        self._registry.changes.note(change.path.virtual)
        if change.previous_path is not None:
            self._registry.changes.note(change.previous_path.virtual)
        await self._events.notify(change)

    async def close(self) -> None:
        try:
            await self._sync_bridge.close(
                partial(self._close, drop_state=False)
            )
        finally:
            await self._sync_bridge.ashutdown()

    async def delete(self) -> None:
        """Close the workspace and delete its state from the store.

        Links, history, sessions and the metadata record all go, so a
        workspace created later under this id starts empty. ``close``
        keeps them, which is how a daemon's workspace survives a restart.

        Raises:
            RuntimeError: the workspace was closed first, which closed
                the stores its state lives in, so nothing was deleted.
        """
        try:
            await self._sync_bridge.close(
                partial(self._close, drop_state=True)
            )
        finally:
            await self._sync_bridge.ashutdown()
        if not self._state_dropped:
            raise RuntimeError(
                "workspace was closed before delete; its state is kept"
            )

    async def pause(self, machines: Iterable[str] | None = None) -> None:
        """Close the workspace as ``close`` does, then pause its machines;
        the others are only disconnected, and the state is kept.

        Args:
            machines (Iterable[str] | None): the machines to pause, by
                their ``machines:`` names, whatever their config says;
                None pauses those whose config asks
                (``on_pause: pause``).

        Raises:
            ValueError: ``machines`` names a machine the workspace lacks;
                nothing is closed.
            RuntimeError: the workspace was closed first, which left its
                machines running, or an earlier pause closed it without
                pausing a machine this one names.
        """
        table = self.machine_table
        if machines is None:
            names = frozenset(
                name
                for name in table.names()
                if table.get(name).config_asks_to_pause()
            )
        else:
            names = frozenset(machines)
            for name in names:
                table.get(name)
        try:
            await self._sync_bridge.close(
                partial(self._close, drop_state=False, pause=names)
            )
        finally:
            await self._sync_bridge.ashutdown()
        if self._machines_paused is None:
            raise RuntimeError(
                "workspace was closed before pause; its machines are running"
            )
        if missed := names - self._machines_paused:
            listed = ", ".join(repr(name) for name in sorted(missed))
            raise RuntimeError(
                f"workspace already paused without pausing {listed}"
            )

    async def _close(
        self,
        drop_state: bool,
        blocked_loop: asyncio.AbstractEventLoop | None = None,
        pause: frozenset[str] | None = None,
    ) -> None:
        """Release everything the workspace owns, exactly once
        (``close_workspace``); a later call answers as the first did.

        Args:
            drop_state (bool): delete the workspace's state from its
                store once nothing writes it any more, before the store
                closes.
            blocked_loop (asyncio.AbstractEventLoop | None): the loop a
                sync ``with`` block is exiting inside; its runners are
                cancelled but not joined, and a metadata write there is
                not waited for, since neither can run until this returns.
            pause (frozenset[str] | None): the machines to pause once
                closed, by name; None closes only.
        """
        # Stop lifecycle mutations before teardown yields or captures its
        # close lists. Keep _closed separate so runtime journals can still
        # dispatch.
        self._closing = True
        self._connections.close()
        self._tools_changed()
        await self._code_cells.close()
        executions = list(self._shell_executions)
        for execution in executions:
            execution.cancel()
        # A registration is cancelled on the loop it runs on, and joined
        # there unless a sync ``with`` block is exiting inside that loop.
        registrations: dict[asyncio.AbstractEventLoop, list[asyncio.Task[Any]]]
        registrations = {}
        for task in self._registrations:
            registrations.setdefault(task.get_loop(), []).append(task)
        here = asyncio.get_running_loop()
        for loop, tasks in registrations.items():
            for task in tasks:
                if loop is here:
                    task.cancel()
                elif loop.is_running():
                    loop.call_soon_threadsafe(task.cancel)
        execution_results = await asyncio.gather(
            *(execution.aclose() for execution in executions),
            return_exceptions=True,
        )
        for loop, tasks in registrations.items():
            if loop is here or (
                loop is not blocked_loop and loop.is_running()
            ):
                await on_loop(asyncio.wait(tasks), loop)
        # A stream the garbage collector closed handed its close to this
        # loop (``mirage.bridge.sync.soon``); it lands before the mounts go.
        await handed()
        # A metadata record write in flight lands before teardown drops
        # the state or closes the store; its lock settles on the loop the
        # write runs on.
        writer = self._meta_loop
        if blocked_loop is None or writer is not blocked_loop:
            await on_loop(
                self._meta_settled(), writer or asyncio.get_running_loop()
            )
        # So does a pass finishing the landings a crash cut off, which
        # writes through the mounts teardown closes and the record a
        # delete drops; none starts once closing has begun.
        replaying = self._landings_loop
        if blocked_loop is None or replaying is not blocked_loop:
            await on_loop(
                self._landings_settled(),
                replaying or asyncio.get_running_loop(),
            )
        async with self._close_lock:
            if self._async_closed:
                if self._close_error is not None:
                    raise self._close_error
                return
            self._state_dropped = drop_state
            self._machines_paused = pause
            failures = [
                result
                for result in execution_results
                if isinstance(result, BaseException)
            ]
            try:
                failures.extend(
                    await close_workspace(
                        self._close_deps(drop_state, blocked_loop, pause)
                    )
                )
            finally:
                self._registry.release_clocks()
            self._closed = True
            self._async_closed = True
            if failures:
                self._close_error = (
                    failures[0]
                    if len(failures) == 1
                    else BaseExceptionGroup(
                        "workspace teardown failed", failures
                    )
                )
                raise self._close_error

    def _close_deps(
        self,
        drop_state: bool,
        blocked_loop: asyncio.AbstractEventLoop | None = None,
        pause: frozenset[str] | None = None,
    ) -> CloseDeps:
        """What closing releases (``close_workspace``).

        Args:
            drop_state (bool): delete the workspace's state too.
            blocked_loop (asyncio.AbstractEventLoop | None): the loop a
                sync ``with`` block is exiting inside.
            pause (frozenset[str] | None): the machines to pause once
                closed, by name; None closes only.
        """
        return CloseDeps(
            sessions=self._session_mgr,
            events=self._events,
            cache=self._cache,
            owns_state_store=self._owns_state_store,
            state_store=self._state_store,
            closers=[
                self._script_policy.close,
                self._runtimes.close,
                # A delete removes the machines Mirage started; a close or
                # pause pauses them.
                partial(
                    self.machine_table.close, pause=pause, destroy=drop_state
                ),
                self._registry.tools.close,
            ],
            job_table=self.job_table,
            processes=self.process_table,
            registry=self._registry,
            shared_mounts=self._shared_mounts,
            kernel_mounts=self._kernel_mounts,
            drop_state=drop_state,
            workspace_id=self.workspace_id,
            planes=self._planes,
            blocked_loop=blocked_loop,
            machine_memory=self._meta,
        )

    # ── snapshot / load / copy ─────────────────────────────────────────────

    async def snapshot(
        self,
        target: str | Path | Writable,
        *,
        compress: str | None = None,
        s3: S3Config | None = None,
    ) -> int:
        """Serialize this workspace to a tar.

        Captured:
            * Mount configs, sessions, history, finished jobs.
            * The profile table, its default and the command limits.
            * Cache bytes for fast replay.
            * One fingerprint entry per remote read (ETag-equivalent,
              plus a backend-specific ``revision`` when the VFS
              exposes one — e.g. S3 ``VersionId``).

        NOT captured:
            * Live state of mounts with ``supports_snapshot=False``
              (Gmail, Slack, etc.). Load logs a warning naming
              them.
            * Files the agent never touched.
            * Bytes of remote objects. Recovery of original bytes works
              only when the VFS accepts a revision pin (S3 family
              today) and the recorded revision still exists on the
              source.

        Async because fingerprint capture stats each touched path on a
        ``supports_snapshot`` mount.

        Args:
            target (str | Path | Writable): filesystem path OR a writable
                file-like object; with ``s3``, the object key.
            compress: None | "gz" | "bz2" | "xz".
            s3 (S3Config | None): an S3-like store to put the tar in.

        Returns:
            int: the tar's size in bytes.
        """
        with serving():
            return await _write_snapshot(
                self, target, compress=compress, s3=s3
            )

    @classmethod
    async def load(
        cls,
        source: str | Path | BinaryIO,
        *,
        mounts: dict[str, Any] | None = None,
        tools: ToolOverrides | None = None,
        secrets: Mapping[str, SecretSource | Mapping[str, Any]] | None = None,
        drift_policy: DriftPolicy = DriftPolicy.STRICT,
        machines: MachineSpecs | None = None,
        policies: list[Policy] | None = None,
        policy_functions: Mapping[str, Callable[..., Any]] | None = None,
        profiles: Mapping[str, SessionProfile | Mapping[str, Any]]
        | None = None,
        profile: str | None = None,
        ceilings: Ceilings | None = None,
        s3: S3Config | None = None,
        clock: Clock | None = None,
        ids: IdSource | None = None,
        max_snapshot_bytes: int | None = None,
        max_snapshot_encoded_bytes: int | None = None,
        system_time: str | None = None,
    ) -> "Workspace":
        """Reconstruct a Workspace from a tar.

        For every recorded read:

        1. If the manifest entry carries a ``revision`` (e.g. S3
           ``VersionId``), the load installs it into the owning
           ``mount.revisions``. Replay reads pin to that revision via
           the ``revision_for`` contextvar lookup, so the original
           bytes are served. Drift check is skipped for these paths —
           the pin guarantees bytes match by construction.
        2. If the entry carries only a ``fingerprint`` (no stable
           revision), the load queues a drift check. STRICT raises
           ``ContentDriftError`` on the first mismatch; OFF skips the
           check and drops the restored RAM cache entries so reads
           serve current state (a Redis cache is never restored from
           a snapshot, so there is nothing to drop).

        Drift check is eager (fires once on the first dispatch or
        execute), so downstream code can rely on consistent state.

        Args:
            source (str | Path | BinaryIO): filesystem path OR a readable
                file-like object; with ``s3``, the object key.
            mounts: {prefix: VFS} overrides for mounts saved
                with redacted creds.
            tools: {name: config} overrides for tools saved with
                redacted config secrets; a (spec, config) tuple also
                carries a live spec (how copy() shares directly
                installed programs).
            secrets: {instance: declaration} for the restored env
                pointers. A snapshot never carries the `secrets:` block
                (it is the deployment's credentials), so a pointer at a
                declared instance needs the block supplied here, the
                way a redacted mount needs `mounts`.
            drift_policy: STRICT (default) raises on mismatch. OFF
                disables drift checking and drops the restored RAM
                cache entries for fingerprinted paths; a Redis cache is
                never restored from a snapshot, so it has nothing to
                drop.
            machines (MachineSpecs | None): the machines to build the
                workspace with; a snapshot carries none, so a profile
                policy or route naming one needs it here.
            policies (list[Policy] | None): the coded policies to
                register, as the constructor takes them. A snapshot
                carries none, and the restored session tables are
                vetted under these.
            policy_functions (Mapping[str, Callable[..., Any]] | None):
                the functions a monty policy program calls, as the
                constructor takes them. A snapshot carries none.
            profiles (Mapping[str, SessionProfile | Mapping[str, Any]] |
                None): a profile table of the caller's own, in place of
                the one the snapshot recorded; it brings its own default.
            profile (str | None): the default profile's name, in place
                of the recorded one. Given either, the restored sessions
                keep the narrowing the caller's document gives them, as
                a checkout's do.
            ceilings (Ceilings | None): the host's ceilings, which hold
                the limits the snapshot recorded as they hold a config's.
            s3 (S3Config | None): the S3-like store the tar is in.
            max_snapshot_bytes (int | None): decoded and restored member bytes.
            max_snapshot_encoded_bytes (int | None): maximum encoded S3 bytes.
            clock (Clock | None): the clock the restored workspace reads
                time through; None means the system clock. A restored
                entry ages on it from the ``cached_at`` the snapshot
                recorded in the writer's wall seconds, so restoring onto
                a clock with another epoch shifts its expiry.
            ids (IdSource | None): where the restored workspace draws
                its generated ids and random values; None means the
                system source.
            system_time (str | None): the time the restored workspace's
                clock starts at, in place of the ``system_time`` the
                snapshot recorded; None keeps the recorded one.
        """
        # Disk mount files are staged on disk, not held in memory, until
        # the restored mounts have copied them in.
        staging = Path(
            await run_blocking(tempfile.mkdtemp, prefix="mirage-restore-")
        )
        try:
            # The store is the loader's to reach, not the workspace's: a
            # rule bound to the restore leaves the read of its tar alone.
            state = await run_with_network(
                None,
                read_snapshot(
                    source,
                    s3=s3,
                    staging=staging,
                    max_bytes=max_snapshot_bytes,
                    max_encoded_bytes=max_snapshot_encoded_bytes,
                ),
            )
            return await cls.from_state(
                state,
                mounts=mounts,
                tools=tools,
                secrets=secrets,
                drift_policy=drift_policy,
                machines=machines,
                policies=policies,
                policy_functions=policy_functions,
                profiles=profiles,
                profile=profile,
                ceilings=ceilings,
                clock=clock,
                ids=ids,
                system_time=system_time,
            )
        finally:
            await run_blocking(shutil.rmtree, staging, ignore_errors=True)

    @classmethod
    async def from_state(
        cls,
        state: dict[str, Any],
        *,
        mounts: dict[str, Any] | None = None,
        tools: ToolOverrides | None = None,
        secrets: Mapping[str, SecretSource | Mapping[str, Any]] | None = None,
        drift_policy: DriftPolicy = DriftPolicy.STRICT,
        machines: MachineSpecs | None = None,
        policies: list[Policy] | None = None,
        policy_functions: Mapping[str, Callable[..., Any]] | None = None,
        profiles: Mapping[str, SessionProfile | Mapping[str, Any]]
        | None = None,
        profile: str | None = None,
        ceilings: Ceilings | None = None,
        clock: Clock | None = None,
        ids: IdSource | None = None,
        system_time: str | None = None,
    ) -> "Workspace":
        """Reconstruct a Workspace directly from a state dict (no tar).

        The in-process inverse of ``to_state_dict``: build the mounts,
        restore content/cache/history, then install drift fingerprints.
        ``load`` is this plus a tar read; callers that already hold a
        state dict (e.g. a version checkout) should use this and skip the
        tar round-trip.

        Args:
            state: a state dict from ``to_state_dict`` or a version.
            mounts: {prefix: VFS} overrides for mounts saved
                with redacted creds.
            tools: {name: config} overrides for tools saved with
                redacted config secrets; a (spec, config) tuple also
                carries a live spec (how copy() shares directly
                installed programs).
            secrets: {instance: declaration} for the restored env
                pointers; a snapshot never carries the `secrets:` block.
            drift_policy: STRICT (default) raises on mismatch. OFF
                disables drift checking and drops the restored RAM
                cache entries for fingerprinted paths; a Redis cache is
                never restored from a snapshot, so it has nothing to
                drop.
            machines (MachineSpecs | None): the machines to build the
                workspace with; a snapshot carries none, so a profile
                policy or route naming one needs it here.
            policies (list[Policy] | None): the coded policies to
                register, as the constructor takes them. A snapshot
                carries none, and the restored session tables are
                vetted under these.
            policy_functions (Mapping[str, Callable[..., Any]] | None):
                the functions a monty policy program calls, as the
                constructor takes them. A snapshot carries none.
            profiles (Mapping[str, SessionProfile | Mapping[str, Any]] |
                None): a profile table of the caller's own, in place of
                the one the snapshot recorded; it brings its own default.
            profile (str | None): the default profile's name, in place
                of the recorded one. Given either, the restored sessions
                keep the narrowing the caller's document gives them, as
                a checkout's do.
            ceilings (Ceilings | None): the host's ceilings, which hold
                the limits the snapshot recorded as they hold a config's.
            clock (Clock | None): the clock the restored workspace reads
                time through; None means the system clock. A restored
                entry ages on it from the ``cached_at`` the snapshot
                recorded in the writer's wall seconds, so restoring onto
                a clock with another epoch shifts its expiry.
            ids (IdSource | None): where the restored workspace draws
                its generated ids and random values; None means the
                system source.
            system_time (str | None): the time the restored workspace's
                clock starts at, in place of the state's ``system_time``;
                None keeps the state's.
        """
        ws = await cls._from_state(
            state,
            mounts=mounts,
            tools=tools,
            secrets=secrets,
            machines=machines,
            policies=policies,
            policy_functions=policy_functions,
            profiles=profiles,
            profile=profile,
            ceilings=ceilings,
            clock=clock,
            ids=ids,
            system_time=system_time,
        )
        try:
            await install_fingerprints(
                ws._registry,
                ws._cache,
                ws._drift,
                state[StateKey.FINGERPRINTS],
                drift_policy,
            )
        except BaseException:
            try:
                await ws.close()
            except Exception as exc:
                logger.debug("restore not closed: %s", exc)
            raise
        live_only = state[StateKey.LIVE_ONLY_MOUNTS]
        if live_only:
            logger.warning(
                "Workspace.from_state: %s mount(s) opt out of snapshot "
                "replay; reads against them will serve current state with "
                "no drift detection: %s",
                len(live_only),
                live_only,
            )
        return ws

    async def copy(
        self, *, connections: Mapping[str, Connection] | None = None
    ) -> "Workspace":
        """Duplicate this workspace, sharing only what cannot be rebuilt.

        See ``snapshot.api.snapshot`` for why remote backends are
        shared and local content mounts are reconstructed fresh.

        Args:
            connections (Mapping[str, Connection] | None): accounts for new
                registrations on the copy. The parent's accounts stay private.
        """
        with serving():
            async with self._quiesced():
                return await self._copy(connections)

    async def _copy(
        self, connections: Mapping[str, Connection] | None
    ) -> "Workspace":
        state = await to_state_dict(self)
        for mount in self._registry.mounts():
            for saved in state["mounts"]:
                if saved["prefix"] == mount.prefix and saved["index_config"]:
                    saved["index_config"] = index_config_dump(
                        mount.index_config, reveal=True
                    )
        mounts = reusable_mounts(self._registry.mounts(), state)
        # The declarations travel with the copy the way a live CLI
        # install does: an env pointer restores from state naming its
        # instance, and without the block the copy would answer the
        # first read with "unknown secrets source". Policy instances
        # and the route policy stay behind: a policy is a live host
        # object whose state two workspaces must not share, and the
        # route names machines the copy does not carry; the engines
        # built from a machines: entry are rebuilt. The policy functions
        # travel, the host's code as a CLI's spec is.
        return await type(self)._from_state(
            state,
            mounts=mounts,
            machines=self._runtimes.specs(),
            tools=reusable_tools(self),
            connections=connections,
            secrets=self._declared_sources,
            policy_functions=self._policy_functions,
            shared=frozenset(mounts),
            ceilings=self._registry.ceilings,
            clock=self._clock,
            ids=self._ids,
        )

    @classmethod
    async def _from_state(
        cls,
        state: dict[str, Any],
        *,
        mounts: dict[str, Any] | None = None,
        tools: ToolOverrides | None = None,
        secrets: Mapping[str, SecretSource | Mapping[str, Any]] | None = None,
        machines: MachineSpecs | None = None,
        policies: list[Policy] | None = None,
        policy_functions: Mapping[str, Callable[..., Any]] | None = None,
        profiles: Mapping[str, SessionProfile | Mapping[str, Any]]
        | None = None,
        profile: str | None = None,
        ceilings: Ceilings | None = None,
        shared: frozenset[str] = frozenset(),
        clock: Clock | None = None,
        ids: IdSource | None = None,
        system_time: str | None = None,
        connections: Mapping[str, Connection] | None = None,
    ) -> "Workspace":
        check_format_version(state)
        args = build_mount_args(
            state, mounts, await resolve_tool_overrides(state, tools, secrets)
        )
        # A caller's own profile table or default is a document the
        # state did not record, so the restored sessions keep the
        # narrowing it gives them, as a checkout's do.
        built_for_state = profiles is None and profile is None
        recorded = profiles is None
        check_restored_sync(args, state, recorded, built_for_state)
        # No read= here: each restored Mount carries its own spec, and
        # its own mode, so `mode` reaches only a scratch root the
        # workspace adds, for a state that saved none.
        ws = cls(
            args.mount_args,
            io=args.io,
            max_memory=args.max_memory,
            max_body_bytes=args.max_body_bytes,
            max_env=args.max_env,
            network=args.network,
            system_time=(
                args.system_time if system_time is None else system_time
            ),
            code_mode=args.code_mode,
            code_mode_limits=args.code_mode_limits,
            cache=args.cache,
            mode=MountMode.READ,
            write=args.write_default,
            session_id=args.default_session_id,
            tools=args.tools,
            connections=connections,
            secrets=secrets,
            command_limits=args.command_limits,
            profiles=None if recorded else profiles,
            profile=None if recorded else profile,
            processes=args.processes,
            ceilings=ceilings,
            machines=machines,
            policies=policies,
            policy_functions=policy_functions,
            clock=clock,
            ids=ids,
        )
        if args.anchored:
            ws._implicit_root = True
            ws._registry.anchor_root(ws._registry.mount_for_prefix("/"))
        if mounts:
            ws._shared_mounts = {
                id(r.vfs if isinstance(r, Mount) else r)
                for r in mounts.values()
            }
        try:
            if recorded:
                ws._adopt_profiles(
                    args.profiles,
                    args.profile if built_for_state else profile,
                    picked=profile is not None,
                )
            await apply_state_dict(
                ws, state, built_for_state=built_for_state, shared=shared
            )
        except BaseException:
            # A refused restore closes what it started, a profile
            # program's runtime among them, and lets go of the clocks.
            try:
                await ws.close()
            except Exception as exc:
                logger.debug("restore not closed: %s", exc)
            raise
        return ws

    def __deepcopy__(self, memo: dict[int, Any]) -> "Workspace":
        raise NotImplementedError(
            "Workspace.copy is async (it captures fingerprints for replay). "
            "Call `await ws.copy()` directly instead of `copy.deepcopy(ws)`."
        )

    def __copy__(self) -> "Workspace":
        raise NotImplementedError(
            "Workspace has no useful shallow copy — use `await ws.copy()`."
        )

    # ── session lifecycle ──────────────────────────────────────────────────

    def create_session(
        self,
        session_id: str,
        mounts: Mapping[str, MountMode | str] | None = None,
        *,
        profile: str | SessionProfile | Mapping[str, Any] | None = None,
        permissions: SessionProfile | Mapping[str, Any] | None = None,
    ) -> SessionState:
        """Create a session under one profile, with an optional inline
        document of its own.

        The profile is a name from the workspace's ``profiles``, or the
        workspace default when none is named, or a profile document.
        The inline ``permissions`` and ``mounts`` may add ask and deny
        rules, hides and weaker modes; they may never add an allow
        entry, which is the one rule about combining two documents.

        Args:
            session_id (str): unique id for the session.
            mounts (Mapping[str, MountMode | str] | None): sugar for
                ``permissions.mounts``: a mapping assigns each prefix a
                mode ("read", "write", "exec", or the filesystem aliases
                "r", "rw", "rwx"), which may only be weaker than the
                mount's own. A mount the mapping omits keeps its own
                mode, so this narrows and never confines; a profile
                that must keep a session away from a mount hides it.
            profile (str | SessionProfile | Mapping[str, Any] | None):
                the profile to create the session under: a name, a
                SessionProfile, or its plain document.
            permissions (SessionProfile | Mapping[str, Any] | None): an
                inline document of ask and deny rules and hides.

        Raises:
            PolicyError: an unknown profile name, an inline document
                that states a script, or a ``mounts`` key that is a
                folder inside a mount.
        """
        if isinstance(profile, Mapping):
            profile = SessionProfile.model_validate(profile)
        base = self._base_profile(profile)
        inline = (
            SessionProfile.model_validate(permissions)
            if permissions is not None
            else None
        )
        if mounts is not None:
            inline = with_inline(
                inline, SessionProfile.model_validate({"mounts": mounts})
            )
        self._check_profile_mounts(
            self._profile_label(profile, session_id), base
        )
        self._check_profile_mounts(f"session {session_id}", inline)
        compiled = self._compile(base, profile, inline, defer=False)
        self._check_sync_narrowing(session_id, compiled)
        return self._session_mgr.create(session_id, profile=compiled)

    async def session(
        self,
        session_id: str,
        mounts: Mapping[str, MountMode | str] | None = None,
        *,
        profile: str | SessionProfile | Mapping[str, Any] | None = None,
        permissions: SessionProfile | Mapping[str, Any] | None = None,
    ) -> "Session":
        """One session's two entry points: ``shell`` and ``vfs`` bound to it.

        Creates the session under the given profile when the id is new
        (the same call as ``create_session``), and adopts it as is when
        it exists. A profile, mounts or permissions for an existing
        session are refused rather than ignored: a profile is set once,
        at creation, and the object it returns must not look like it narrowed a
        session it merely adopted. The session store is hydrated
        first, so a session a previous process persisted is adopted
        with its stored profile rather than recreated over it; that is
        why this is a coroutine where ``create_session`` is not.

        Args:
            session_id (str): the session's id.
            mounts (Mapping[str, MountMode | str] | None): per-mount
                modes, as ``create_session`` takes them.
            profile (str | SessionProfile | Mapping[str, Any] | None):
                the profile to create the session under.
            permissions (SessionProfile | Mapping[str, Any] | None): an
                inline document of ask and deny rules and hides.

        Raises:
            ValueError: the session exists and a profile, mounts or
                permissions were given.
        """
        await self.ensure_sessions_loaded()
        if self._session_mgr.has(session_id):
            if (
                mounts is not None
                or profile is not None
                or permissions is not None
            ):
                raise ValueError(
                    f"session {session_id!r} exists; its "
                    "profile was set when it was created"
                )
            return Session(self, session_id)
        self.create_session(
            session_id, mounts, profile=profile, permissions=permissions
        )
        return Session(self, session_id)

    def _check_trees(
        self, grammars: Mapping[str, Grammar]
    ) -> Mapping[str, Grammar]:
        """Check every profile's and live session's command trees
        against the commands and CLIs the workspace will have, and
        return those grammars for ``_restate_trees``.

        A command no grammar reads yet is left as written, for
        ``register_cli`` to check when it arrives and for
        ``create_session`` to refuse if it never does.

        Args:
            grammars (Mapping[str, Grammar]): each command's grammar by
                name.

        Raises:
            PolicyError: a tree names something a grammar lacks.
        """
        for doc in self._profiles.values():
            command_rules(doc, None, grammars, defer=True)
        for session in self._session_mgr.list():
            renormalized(session.commands, grammars)
        return grammars

    def _trees_changed(self) -> None:
        """Check and restate every command tree against the grammars the
        workspace has now: at construction, and as a mount serves a
        command tree.

        Raises:
            PolicyError: a tree names something a grammar lacks.
        """
        self._restate_trees(self._check_trees(self._grammars()))

    def _read_back(self, rules: AdmissionRules) -> AdmissionRules:
        """Rules a session record held, marked again with the commands
        whose options or subcommands no grammar here reads, which a
        record does not keep.

        Args:
            rules (AdmissionRules): the trees the record held.
        """
        unread = unread_names(rules.trees, self._grammars())
        return (
            rules if unread == rules.unread else replace(rules, unread=unread)
        )

    def _restate_trees(self, grammars: Mapping[str, Grammar]) -> None:
        """Hold every live session's command trees by the names the
        grammars ``_check_trees`` passed give them.

        Args:
            grammars (Mapping[str, Grammar]): each command's grammar by
                name.
        """
        self._session_mgr.restate_commands(
            lambda rules: renormalized(rules, grammars)
        )

    def _grammars(self, handed: Sequence[CLI] = ()) -> dict[str, Grammar]:
        """The grammar each command name is read by: a command tree's
        (``_cli_grammars``), else the built-in command's spec, as the
        line reader picks one.

        Args:
            handed (Sequence[CLI]): the trees a mount about to be added
                will serve.
        """
        grammars = {**BUILTIN_GRAMMARS, **self._cli_grammars(handed)}
        for name, install in self._registry.tools.registrations().items():
            if isinstance(install, StructuredInstall):
                _add_tool_grammar(grammars, name, install.source)
        return grammars

    def _cli_grammars(self, handed: Sequence[CLI] = ()) -> dict[str, Grammar]:
        """The grammar of each command tree, keyed by head word: an
        installed CLI's, else the first one a mount serves, as lookup
        resolves the name, holding every other tree a mount serves under
        that name in ``others``, since the line's mount picks which one
        reads it.

        Read at ``create_session`` rather than at compile time because a
        CLI is registered on the workspace after it is built.

        Args:
            handed (Sequence[CLI]): the trees a mount about to be added
                will serve.
        """
        served: dict[str, list[CLI]] = {}
        mounted = [mount.served_trees() for mount in self._registry.mounts()]
        for trees in (*mounted, {cli.spec.name: cli for cli in handed}):
            for name, cli in trees.items():
                held = served.setdefault(name, [])
                if all(cli.spec is not other.spec for other in held):
                    held.append(cli)
        for name, install in self._registry.tools.registrations().items():
            if isinstance(install, CLIInstall):
                served[name] = [install.cli]
        return {
            name: replace(
                _tree_grammar(first), others=tuple(map(_tree_grammar, rest))
            )
            for name, (first, *rest) in served.items()
        }

    def _base_profile(
        self, profile: str | SessionProfile | None
    ) -> SessionProfile | None:
        """The base profile a session is created under, which the
        inline ``permissions``/``mounts`` arguments then layer onto:
        the profile as named, else the workspace default.

        Args:
            profile (str | SessionProfile | None): what the caller
                named, None for the workspace default.
        """
        if profile is None and self._default_profile_name is not None:
            return self._profiles[self._default_profile_name]
        return resolve_profile(self._profiles, profile)

    def _compile(
        self,
        base: SessionProfile | None,
        profile: str | SessionProfile | None,
        inline: SessionProfile | None = None,
        defer: bool = True,
    ) -> CompiledProfile:
        """A session's profile compiled over the workspace's
        ``processes``, the one way a profile reaches a session.

        Args:
            base (SessionProfile | None): the resolved profile.
            profile (str | SessionProfile | None): what the caller
                named, for the profile's name.
            inline (SessionProfile | None): the inline document
                ``create_session`` adds.
            defer (bool): keep a command no grammar reads yet as
                written, where a CLI may still be registered; a session
                being created refuses its options and subcommands.
        """
        return compile_profile(
            with_inline(base, inline, self._workspace_processes),
            self._profile_name(profile),
            self._workspace_processes,
            command_rules(base, inline, self._grammars(), defer),
        )

    def _profile_name(
        self, profile: str | SessionProfile | None
    ) -> str | None:
        """The name of the profile ``_base_profile`` resolves, which its
        programs read as ``ctx["profile"]`` and the session runs as;
        empty for a profile document passed without one, None for no
        profile at all, which runs as root.

        Args:
            profile (str | SessionProfile | None): what the caller
                named, None for the workspace default.
        """
        if isinstance(profile, str):
            return profile
        if profile is None and self._default_profile_name is not None:
            return self._default_profile_name
        if profile is None and DEFAULT_PROFILE in self._profiles:
            return DEFAULT_PROFILE
        return None if profile is None else ""

    def get_session(self, session_id: str) -> SessionState:
        return self._session_mgr.get(session_id)

    @property
    def profiles(self) -> Mapping[str, SessionProfile]:
        """The profile table every session here runs under."""
        return self._profiles

    def set_profile(
        self, name: str, profile: SessionProfile | Mapping[str, Any]
    ) -> None:
        """Define a named profile, or replace the one the name has.

        Compilation succeeds before the table changes. A session created
        or set to the name afterwards runs the new document under that
        name; a live session keeps the rules it was compiled with until
        ``set_session_profile`` moves it. This is a host-side operation,
        like creating a session.

        Args:
            name (str): the profile's name.
            profile (SessionProfile | Mapping[str, Any]): the document,
                or the plain mapping a YAML file or the TypeScript
                constructor would hold.

        Raises:
            PolicyError: a ``mounts`` key is a folder inside a mount.
        """
        self._take_profile(name, profile, held=True)

    def _take_profile(
        self,
        name: str,
        profile: SessionProfile | Mapping[str, Any],
        held: bool,
    ) -> None:
        """Check a named profile and put it in the table: its name, the
        env sources it names, and, when held, its ``mounts`` keys
        against the mounts there are now.

        Args:
            name (str): the profile's name.
            profile (SessionProfile | Mapping[str, Any]): the document.
            held (bool): check a new definition against the current mounts.
                Constructor and restore preflight check sync compatibility
                before registering mounts. A recorded table can name mounts
                that were subsequently unmounted.

        Raises:
            PolicyError: a held ``mounts`` key is a folder inside a mount.
        """
        check_name("profile name", name)
        doc = SessionProfile.model_validate(profile)
        # Its env names pointers in the workspace env grammar, so the
        # sources it names are checked here too, before a session runs.
        for var in vars_from_entries(doc.env or {}).values():
            if (
                var.managed is not None
                and var.managed.source not in self._declared_sources
            ):
                source_for(var.managed.source)
        if held:
            self._check_profile_mounts(f"profile {name}", doc)
            validate_sync_profile(
                name,
                doc,
                [
                    entry.prefix
                    for entry in self._registry.mounts()
                    if entry.sync is not None
                ],
            )
        self._compile(doc, name)
        self._profiles[name] = doc

    def _use_default_profile(self, profile: str | None) -> None:
        """Name the profile a session gets when it names none, and shape
        the workspace's own session by it: that session is one created
        without a name, so the default profile reaches it too, and the
        primary agent is not the one agent the document cannot reach.

        Args:
            profile (str | None): the default profile's name; None for
                ``profiles.default`` when the table has one.

        Raises:
            PolicyError: the table has no profile of that name.
        """
        if profile is not None and profile not in self._profiles:
            raise PolicyError(f"unknown profile {profile!r}")
        self._default_profile_name = profile
        default_base = self._base_profile(None)
        self._session_mgr.default_profile = (
            self._compile(default_base, None)
            if default_base is not None
            or self._workspace_processes is not None
            else None
        )
        self._session_mgr.max_env = self._registry.max_env
        check_env_fits(
            self._session_mgr.get(self._session_mgr.default_id),
            self._registry.max_env,
        )

    def _adopt_profiles(
        self,
        profiles: Mapping[str, SessionProfile],
        profile: str | None,
        picked: bool,
    ) -> None:
        """Take a recorded profile table as the workspace held it.

        A key the table puts on a folder stays: the mount it named may
        have been unmounted since, leaving the folder inside another
        mount, and a session taking that profile is refused then, not
        the restore. A default the caller picks is such a session taking
        it, so it is held against the mounts as ``create_session`` holds
        it.

        Args:
            profiles (Mapping[str, SessionProfile]): the table by name.
            profile (str | None): the default profile's name.
            picked (bool): the caller named the default, rather than the
                state recording it.

        Raises:
            PolicyError: a picked default keys a folder inside a mount.
        """
        for name, doc in profiles.items():
            self._take_profile(name, doc, held=False)
        if picked and profile is not None and profile in self._profiles:
            self._check_profile_mounts(
                f"profile {profile}", self._profiles[profile]
            )
        self._use_default_profile(profile)

    def _check_profile_mounts(
        self, label: str, doc: SessionProfile | None
    ) -> None:
        """Refuse a document whose ``mounts`` key is a folder inside one
        of the mounts there are now rather than a mount.

        Args:
            label (str): what the error names, ``profile <name>`` or
                ``session <id>`` for an inline document.
            doc (SessionProfile | None): the document; None for none.

        Raises:
            PolicyError: a key is a folder inside a mount.
        """
        if doc is None:
            return
        key = folder_mount_key(
            doc, (entry.prefix for entry in self._registry.mounts())
        )
        if key is not None:
            raise PolicyError(f"{label}: mounts key {key} is not a mount")

    def _check_sync_narrowing(
        self, session_id: str, compiled: CompiledProfile
    ) -> None:
        validate_sync_narrowing(
            f"session {session_id!r}",
            compiled,
            [
                entry.prefix.rstrip("/") or "/"
                for entry in self._registry.mounts()
                if entry.sync is not None
            ],
        )

    def _profile_label(
        self, profile: str | SessionProfile | None, session_id: str
    ) -> str:
        """What a refusal of the profile a session takes names: the
        profile by its name, or the session for a document passed whole.

        Args:
            profile (str | SessionProfile | None): what the caller
                named, None for the workspace default.
            session_id (str): the session taking it.
        """
        name = self._profile_name(profile)
        return f"profile {name}" if name else f"session {session_id}"

    async def set_session_profile(
        self,
        session_id: str,
        profile: str | SessionProfile | Mapping[str, Any] | None,
    ) -> SessionState:
        """Replace a live session's permissions, including its policy runtime.

        Compilation succeeds before anything changes. This replaces modes,
        hides, shows and policy rules; cwd/env presets apply only at creation.
        Existing cwd, variables, functions and history survive. This is a
        host-side operation, like creating a session.

        Args:
            session_id (str): the session to update.
            profile: named profile or complete document; None selects the
                workspace default, and an empty document clears restrictions.
        """
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        if isinstance(profile, Mapping):
            profile = SessionProfile.model_validate(profile)
        base = self._base_profile(profile)
        self._check_profile_mounts(
            self._profile_label(profile, session_id), base
        )
        compiled = self._compile(base, profile, defer=False)
        self._check_sync_narrowing(session_id, compiled)
        was_default = session_id == self.default_session_id
        await self.ensure_sessions_loaded()
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        if was_default:
            session_id = self.default_session_id
        session = await self._session_mgr.set_profile(session_id, compiled)
        self.process_table.revoke_session(session_id)
        self._registry.changes.note("/")
        self._tools_changed()
        return session

    def list_sessions(self) -> list[SessionState]:
        return self._session_mgr.list()

    async def lines(
        self,
        session_id: str | None = None,
        state: LineState | None = None,
    ) -> list[Line]:
        """The lines the workspace keeps, oldest first: every one not
        ended yet, and the newest ended ones, as its store keeps them, so
        a daemon that does not hold the workspace's lease lists the same
        ones; the holder reads its own as they are now.

        Args:
            session_id (str | None): only this session's lines.
            state (LineState | None): only the lines in this state.
        """
        found = {
            line.id: line
            for line in await self.job_table.store.find_lines(session_id)
        }
        if self.job_table.claimed:
            found.update(
                (line.id, line) for line in self.line_table.lines(session_id)
            )
        return sorted(
            (
                line
                for line in found.values()
                if state is None or line.state == state
            ),
            key=lambda line: line.started_at,
        )

    async def line(self, line_id: LineId) -> Line | None:
        """One line's record, while the workspace keeps it.

        Args:
            line_id (LineId): the line.
        """
        if self.job_table.claimed:
            record = self.line_table.get(line_id)
            if record is not None:
                return record
        return await self.job_table.store.get_line(line_id)

    async def jobs(
        self,
        session_id: str | None = None,
        state: JobState | None = None,
        line_id: LineId | None = None,
    ) -> list[Job]:
        """The jobs the workspace's sessions list, as ``jobs`` does:
        each until its ending is reported. A daemon that does not hold
        the workspace's lease reads each session's list from the store
        first, every session the store keeps a list for.

        Args:
            session_id (str | None): only this session's jobs.
            state (JobState | None): only the jobs in this state.
            line_id (LineId | None): only the jobs this line started.
        """
        if not self.job_table.claimed:
            # Every session the store keeps a list for, and every one this
            # table lists jobs of, whose list may have gone with its session.
            for sid in (
                [session_id]
                if session_id is not None
                else sorted(
                    set(await self.job_table.store.sessions())
                    | {job.session_id for job in self.job_table.all_jobs()}
                )
            ):
                await self.job_table.sync(sid)
        handles = (
            self.job_table.all_jobs()
            if session_id is None
            else self.job_table.list_jobs(session_id)
        )
        records = [job.record for job in handles if not job.reported]
        return [
            record
            for record in records
            if (state is None or record.state == state)
            and (line_id is None or record.line == line_id)
        ]

    async def job(self, job_id: JobId) -> Job | None:
        """One job's record, while a session lists it.

        Args:
            job_id (JobId): the job.
        """
        return next(
            (job for job in await self.jobs() if job.id == job_id), None
        )

    async def processes(
        self,
        session_id: str | None = None,
        state: ProcessState | None = None,
        line_id: LineId | None = None,
        job_id: JobId | None = None,
        machine: MachineName | None = None,
    ) -> list[Process]:
        """The processes the workspace keeps, by pid: every live one,
        and the newest ended ones, as its store keeps them, so a daemon
        that does not hold the workspace's lease lists the same ones; the
        holder reads its own as they are now, its machines scanned first.

        Args:
            session_id (str | None): only this session's processes.
            state (ProcessState | None): only the processes in this state.
            line_id (LineId | None): only the processes this line ran.
            job_id (JobId | None): only the processes this job ran, its
                own and every one under it, while a session lists it.
            machine (MachineName | None): only the processes run there.
        """
        claimed = self.job_table.claimed
        if claimed:
            await self.process_table.scan(
                None if machine is None else str(machine)
            )
        found = {
            process.pid: process
            for process in await self.job_table.store.find_processes(
                session_id
            )
        }
        if claimed:
            found.update(
                (process.pid, process)
                for process in self.process_table.records()
                if session_id is None or process.session_id == session_id
            )
        records = [found[pid] for pid in sorted(found)]
        tree: set[int] | None = None
        if job_id is not None:
            job = await self.job(job_id)
            tree = set()
            if job is not None and job.pid is not None and claimed:
                tree = self.process_table.tree(job.pid)
            elif job is not None and job.pid is not None:
                pid = job.pid
                tree = {pid} | {
                    process.pid
                    for process in records
                    if pid in process.ancestors
                }
        return [
            process
            for process in records
            if (state is None or process.state == state)
            and (line_id is None or process.line == line_id)
            and (tree is None or process.pid in tree)
            and (machine is None or process.machine == machine)
        ]

    async def process(self, process_id: ProcessId) -> Process | None:
        """One process's record, while the workspace keeps it; none for
        another workspace's.

        Args:
            process_id (ProcessId): the process.
        """
        if process_id.workspace_id != self._workspace_id:
            return None
        if self.job_table.claimed:
            record = next(
                (
                    process
                    for process in self.process_table.records()
                    if process.id == process_id
                ),
                None,
            )
            if record is not None:
                return record
        return await self.job_table.store.get_process(process_id)

    def _host_entries(self) -> list[MachineName]:
        """The machine each ``host`` entry names, the host under the
        entry's name, once each in entry order."""
        return list(
            dict.fromkeys(
                entry.machine
                for entry in self._runtimes.entries
                if entry.machine is not None and entry.machine.provider == HOST
            )
        )

    async def machines(
        self, machine: MachineName | None = None
    ) -> list[Machine]:
        """The machines the workspace runs programs on, each as a check
        of it finds it now: its own host first, which Mirage always
        manages, and each ``host`` machine, the host under its entry's
        name, then every other machine ``machines:`` names, checked at
        once. A machine whose connect would start or resume it is
        reported unreachable without waking it.

        Args:
            machine (MachineName | None): only this machine; None for every
                one.
        """
        hosts = dict.fromkeys(
            [self.process_table.machine, *self._host_entries()]
        )
        found = [
            Machine(each, MachineState.MANAGED, self._clock.now())
            for each in hosts
            if machine is None or machine == each
        ]
        return found + await self.machine_table.check(
            self._clock.now, None if machine is None else str(machine)
        )

    async def doctor(
        self, machine: MachineName | None = None
    ) -> list[MachineFinding]:
        """What each machine the workspace runs programs on has of what
        Mirage needs there, read and never changed: whether it answers,
        what serving the workspace there takes, whether its runs join a
        cgroup, each finding with what to do about it. A machine that
        reaching would start or resume is left alone unless the workspace
        is connected to it now. Its own host and each ``host`` machine
        come first, which Mirage always reaches; then every other machine,
        checked at once.

        Args:
            machine (MachineName | None): only this machine; None for every
                one.
        """
        hosts = dict.fromkeys(
            [self.process_table.machine, *self._host_entries()]
        )
        found = [
            MachineFinding(
                each, "reachable", FindingState.OK, "the workspace's own host"
            )
            for each in hosts
            if machine is None or machine == each
        ]
        return found + await self.machine_table.doctor(
            None if machine is None else str(machine)
        )

    async def ensure_sessions_loaded(self) -> None:
        """Hydrate sessions from the session store (idempotent).

        The discovery record resolves first so a minted default session
        id can adopt the stored pointer before hydration keys off it. The
        first call also starts stopping what lapsed instances of the
        workspace left running (``JobTable.stop_lapsed``) and finishes
        the staged landings a crash cut off in them. Closing waits for
        the record's write in flight, so it never races the state's drop.
        """
        self._sync_bridge.observe()
        with serving():
            self.job_table.stop_lapsed()
            async with self._meta_lock:
                self._meta_loop = asyncio.get_running_loop()
                try:
                    await self._meta.ensure()
                finally:
                    self._meta_loop = None
            await self._session_mgr.ensure_loaded()
            await self._finish_landings()

    async def _finish_landings(self) -> None:
        """Finish, once per process, the staged landings a crash cut off
        in lapsed instances of the workspace. The pass runs as a task of
        its own, which a waiter's cancellation does not stop: a landing it
        claimed is replayed to its end, and a later call waits for the
        same pass. One that failed outright runs again on the next call.
        None starts once the workspace is closing; closing waits out one
        under way."""
        async with self._landings_lock:
            if self._landings_finished or self._closing:
                return
            task = self._landings_task
            if task is None or (
                task.done()
                and (task.cancelled() or task.exception() is not None)
            ):
                loop = asyncio.get_running_loop()
                task = loop.create_task(self._finish_lapsed())
                task.add_done_callback(self._landings_ended)
                self._landings_task = task
                self._landings_loop = loop
        await asyncio.shield(task)
        self._landings_finished = True

    def _landings_ended(self, task: asyncio.Task[None]) -> None:
        """Forget the loop a finished pass ran on, so closing never hops
        to a loop that may be gone.

        Args:
            task (asyncio.Task[None]): the pass that ended.
        """
        if self._landings_task is task:
            self._landings_loop = None

    async def _landings_settled(self) -> None:
        """Wait out a pass finishing crashed landings under way."""
        task = self._landings_task
        if task is not None and not task.done():
            await asyncio.wait({task})

    async def _finish_lapsed(self) -> None:
        """Finish the staged landings a crash cut off, as the default
        session, and warn of the files no restart can finish. One that
        fails stays recorded for the next start."""
        if not self._meta.keeps_landings:
            return
        try:
            landings = await self._meta.lapsed_landings()
        except Exception as exc:
            logger.warning(
                "could not read the staged writes a crash cut off: %s", exc
            )
            return
        if not landings:
            return
        token = set_current_session(
            self._session_mgr.get(self._session_mgr.default_id),
            owner=self._session_mgr,
        )
        try:
            for landing in landings:
                try:
                    await self._finish_landing(landing)
                except Exception as exc:
                    logger.warning(
                        "could not finish the staged writes a crash cut "
                        "off; the next start tries again: %s",
                        exc,
                    )
        finally:
            reset_caller(token)

    async def _finish_landing(self, landing: StagedLanding) -> None:
        """Finish one landing a crash cut off, warn of the files it could
        not, and forget it. It is claimed first, so of two starts at once
        only one writes it: a replay twice would append twice.

        Args:
            landing (StagedLanding): the landing the record kept.
        """
        if not await self._meta.claim_landing(landing.unit):
            return
        unfinished = await self._dispatcher.finish_landing(
            landing, current_caller()
        )
        if unfinished:
            logger.warning(
                "a crash cut off staged writes; these files may hold their "
                "old content or part of the new: %s%s",
                ", ".join(unfinished),
                ""
                if self._cache.outlives_process
                else " (a Redis cache keeps staged writes, so a restart can "
                "finish them)",
            )
        await self._meta.end_landing(landing.unit)

    async def _meta_settled(self) -> None:
        """Wait out a metadata record write in flight."""
        async with self._meta_lock:
            pass

    @property
    def workspace_id(self) -> str:
        return self._workspace_id

    @property
    def default_session_id(self) -> str:
        return self._session_mgr.default_id

    @property
    def sessions_loaded(self) -> bool:
        """Whether sessions are hydrated, the default session settled and
        the staged landings a crash cut off finished.

        All only ever turn on, so a caller on another thread can read it
        to skip ``ensure_sessions_loaded``, a call that would only return.
        """
        return (
            self._meta.written
            and self._session_mgr.loaded
            and self._landings_finished
        )

    @property
    def state_store(self) -> WorkspaceStateStore:
        return self._state_store

    async def _adopt_default_session(self, session_id: str) -> None:
        """Snapshot restore: adopt the snapshot's default session identity
        and point the discovery record at it.

        Args:
            session_id (str): the snapshot's default session.
        """
        await self._meta.adopt_default(session_id)

    async def _forget_reads(self) -> None:
        """Snapshot restore: every session the snapshot restores is a new
        one to the agent tools, so none keeps what was read before."""
        await self._code_cells.close()
        self._reads.clear()

    async def flush_sessions(self) -> None:
        """Persist every session's durable fields to the session store."""
        await self._session_mgr.flush()

    async def cancel(self, session_id: str | None = None) -> int:
        """Cancel the top-level lines running or queued in a session.

        What Ctrl-C does to a foreground line, for every entry point at once:
        HTTP jobs, SSH and codex lines and SDK callers alike end with
        ``MirageAbortError``, their ``$?`` left as they found it. Returns
        once those lines have ended, so the session is quiet; a line
        cancelling its own session is stopped but not waited for.

        Args:
            session_id (str | None): the session, or None for every
                session.

        Returns:
            int: how many lines were cancelled.
        """
        default = self._session_mgr.default_id
        own = current_caller().stop
        hit = [
            (stop, ended)
            for stop, (named, ended) in list(self._lines.items())
            if session_id is None or (named or default) == session_id
        ]
        cancelled = sum(1 for stop, _ in hit if not stop.is_set())
        for stop, _ in hit:
            stop.set()
        await asyncio.gather(
            *(ended.wait() for stop, ended in hit if stop is not own)
        )
        return cancelled

    async def hangup(self, session_id: str) -> int:
        """End a session's lines as a dropped terminal ends its foreground
        job: each process the session runs gets SIGHUP
        (``HANGUP_SIGNAL``), so a program on a machine stops as a hangup
        stops it, sparing what left its session, then the lines are
        cancelled as ``cancel`` cancels them. A runner ``setsid`` made
        the leader of a session of its own (``leader``) left it, so it
        keeps running.

        Args:
            session_id (str): the session.

        Returns:
            int: how many lines were cancelled.
        """
        for process in self.process_table.live():
            if (
                process.record.session_id == session_id
                and process.record.leader is None
            ):
                process.terminate(HANGUP_SIGNAL)
        return await self.cancel(session_id)

    @asynccontextmanager
    async def _quiesced(
        self, seconds: float = QUIESCE_SECONDS
    ) -> AsyncIterator[None]:
        """Hold new top-level lines and let the running ones end.

        A capture (a snapshot, a copy, a clone) reads disk files after
        its state names them, so it runs here: what it reads is the
        revision the lines left. Lines still running after ``seconds``
        answer EBUSY; cancel them first to capture at once. The caller's
        own line is not waited for, and captures take turns.

        Args:
            seconds (float): how long to wait for running lines.
        """
        async with self._capture_lock:
            own = current_caller().stop
            self._admitting.clear()
            try:
                waiters = [
                    asyncio.ensure_future(ended.wait())
                    for stop, (_, ended) in self._lines.items()
                    if stop in self._admitted and stop is not own
                ]
                if self._writes:
                    waiters.append(
                        asyncio.ensure_future(self._writes_idle.wait())
                    )
                if waiters:
                    _, pending = await asyncio.wait(waiters, timeout=seconds)
                    for waiter in pending:
                        waiter.cancel()
                    if pending:
                        raise OSError(
                            errno.EBUSY,
                            f"workspace busy: {len(pending)} line(s) or "
                            "write(s) still running",
                        )
                yield
            finally:
                self._admitting.set()

    async def _run_top_level(
        self,
        session_id: str | None,
        cancel: asyncio.Event | None,
        run: Callable[[], Coroutine[Any, Any, T]],
    ) -> T:
        """Admit and track a shell line or a direct MCP call until it settles.

        Args:
            session_id (str | None): session to cancel with this call.
            cancel (asyncio.Event | None): external cancellation event.
            run (Callable): start the operation once admitted.
        """
        stop = asyncio.Event()
        ended = asyncio.Event()
        self._lines[stop] = (session_id, ended)
        token = bind_caller(current_caller().changed({"stop": stop}))
        try:
            with serving():
                await self._admit_line(stop, cancel)
                return await run_cancellable(run(), cancel, stop)
        finally:
            del self._lines[stop]
            self._admitted.discard(stop)
            ended.set()
            reset_caller(token)

    async def _admit_line(
        self, stop: asyncio.Event, cancel: asyncio.Event | None
    ) -> None:
        """Hold a top-level line while a capture reads, then let it in.

        The line is already listed, so ``cancel`` reaches it while it
        waits; a capture waits only for lines let in.

        Args:
            stop (asyncio.Event): the line's own stop.
            cancel (asyncio.Event | None): the caller's abort event.
        """
        while not self._admitting.is_set():
            await run_cancellable(self._admitting.wait(), cancel, stop)
        self._admitted.add(stop)

    @asynccontextmanager
    async def _admit_write(self, caller: Caller) -> AsyncIterator[Caller]:
        """Hold a write while a capture reads, unless its line is waited for.

        A write from a running top-level line passes: the capture waits
        for that line. Any other (an entry point's file op, SFTP, FUSE, a
        background job) waits for the capture to finish, and counts as
        under way until it ends, so a capture that starts waits it out.
        The caller handed back holds the admission, so the ops the write
        runs itself are not held behind it.

        Args:
            caller (Caller): who makes the write.
        """
        if caller.write_held or caller.stop in self._admitted:
            yield caller
            return
        while not self._admitting.is_set():
            await self._admitting.wait()
        self._writes += 1
        self._writes_idle.clear()
        try:
            yield caller.changed({"write_held": True})
        finally:
            self._writes -= 1
            if self._writes == 0:
                self._writes_idle.set()

    async def kill(self, session_id: str | None = None) -> int:
        """Kill the background jobs and runners a session started.

        What ``kill`` does to ``cmd &`` jobs, leaving the session open;
        runners outside the job list (a runtime's spawned process) are
        stopped too.

        Args:
            session_id (str | None): the session, or None for every
                session.

        Returns:
            int: how many jobs and runners were stopped.
        """
        if session_id is not None:
            await self.job_table.sync(session_id)
        jobs = (
            self.job_table.all_running_jobs()
            if session_id is None
            else self.job_table.running_jobs(session_id)
        )
        killed = 0
        for job in jobs:
            if await self.job_table.kill(job.id, job.session_id):
                killed += 1
        for process in self.process_table.live():
            if session_id in (None, process.record.session_id):
                if process.terminate():
                    killed += 1
        return killed

    async def close_session(self, session_id: str) -> None:
        # The manager refuses the default and an unknown id first; a
        # session that did close takes its jobs with it, so a later
        # session reusing the id inherits nothing, even when its durable
        # record failed to go. Its lines are cancelled first, as a hangup
        # ends a terminal's foreground job.
        if session_id != self._session_mgr.default_id:
            await self.cancel(session_id)
        was_open = self._session_mgr.has(session_id)
        try:
            await self._session_mgr.close(session_id)
        finally:
            if was_open and not self._session_mgr.has(session_id):
                self._tools_changed()
                self._tools.pop(session_id, None)
                self._reads.pop(session_id, None)
                await self._code_cells.close(session_id)
                self._registry.stored.pop(session_id, None)
                await self._documents.release_session(session_id)
                await self.job_table.close_session(session_id)

    # ── mount management ────────────────────────────────────────────────────

    def _facade_session(self, session_id: str | None) -> SessionState | None:
        """The session a facade's call would run as: the bound one, else
        ``session_id``, the default for None, as ``_bind_session`` picks
        it; None for one not loaded yet.

        Args:
            session_id (str | None): the facade's own session.
        """
        bound = get_current_session_unless_foreign(self._session_mgr)
        if bound is not None:
            return bound
        wanted = session_id or self._session_mgr.default_id
        return (
            self._session_mgr.get(wanted)
            if self._session_mgr.has(wanted)
            else None
        )

    def _facade_visibility(self, session_id: str | None) -> Visibility | None:
        """What the session a facade's call would run as sees. A session
        not loaded yet answers with the default profile's, which every
        session starts from.

        Args:
            session_id (str | None): the facade's own session.
        """
        found = self._facade_session(session_id)
        if found is not None:
            return found.visibility
        default = self._session_mgr.default_profile
        return default.visibility if default is not None else None

    async def _bind_session(
        self, session_id: str | None, run: Callable[[], Awaitable[T]]
    ) -> T:
        """Run one dispatcher call as ``session_id``.

        A session already bound in this context is kept: a command's
        runtime reaching ``ws.vfs`` stays in its own session, and a
        kernel mount serving one session keeps that one, so the entry point
        never widens a caller's view. A session another workspace
        bound is the exception: its hides and grants describe that
        workspace, so an embedder callback reaching this entry point from
        inside the other's line runs as the session it asked for,
        judged by this workspace's own profile. Otherwise the named
        session is bound the way ``shell`` binds it.

        Args:
            session_id (str | None): the session to run as when none is
                bound; None for the default session as it is now.
            run (Callable[[], Awaitable[T]]): the dispatcher call.
        """
        self._sync_bridge.observe()
        with serving():
            if (
                get_current_session_unless_foreign(self._session_mgr)
                is not None
            ):
                return await run()
            # The full hydration path, discovery record first: a workspace
            # attached to a shared store adopts the persisted default
            # session's id there, and binding before that would run as a
            # freshly minted, unrestricted default instead.
            await self.ensure_sessions_loaded()
            if session_id is None:
                session_id = self._session_mgr.default_id
            token = set_current_session(
                self._session_mgr.get(session_id), owner=self._session_mgr
            )
            try:
                return await run()
            finally:
                reset_caller(token)

    async def dispatch(
        self, name: str, path: PathSpec, /, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        # The dispatcher owns pre-dispatch initialization (namespace load,
        # pending drift checks), so FUSE and `ws.vfs` get it too.
        # Runs as the default session unless one is bound, like ws.vfs.
        return await self._bind_session(
            None, partial(self._dispatcher.dispatch, name, path, **kwargs)
        )

    async def _program_dispatch(
        self, name: str, path: PathSpec, /, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        """Dispatch a program's own file call as the command running it,
        its gate included, so a rule scoped to ``python3`` reaches its
        ``open()``. The binding's capture replays that command's context
        here.

        Args:
            name (str): the op.
            path (PathSpec): the path it reaches.
            **kwargs (Any): the op's arguments.
        """
        caller = current_caller()
        return await self.dispatch(
            name,
            path,
            caller=caller.changed({"rule_gate": caller.gate}),
            **kwargs,
        )

    async def stat(self, path: str) -> FileStat:
        scope = PathSpec(
            virtual=path, directory=path, vfs_path="", resolved=True
        )
        result: FileStat
        result, _ = await self.dispatch("stat", scope)
        return result

    async def readdir(self, path: str) -> list[str]:
        scope = PathSpec(
            virtual=path, directory=path, vfs_path="", resolved=False
        )
        raw: list[str]
        raw, _ = await self.dispatch("readdir", scope)
        return raw

    async def glob(
        self, pattern: str, *, session_id: str | None = None
    ) -> list[str]:
        """The paths a pathname pattern matches, as the shell expands it.

        The shell's own resolver matches it, so a pattern crosses
        mounts, sees namespace links, and honors the session's hides
        and ``dotglob``. A ``**`` segment matches any number of
        directories (bash's ``globstar``); a pattern that matches
        nothing gives no paths (``nullglob``), and a path with no glob
        character gives itself when it exists. A relative pattern is
        read from the session's working directory.

        Args:
            pattern (str): the pattern, such as ``/src/**/*.py``.
            session_id (str | None): session to run as outside a line.

        Returns:
            list[str]: the matching paths, sorted.
        """
        return await self._bind_session(
            session_id, partial(self._glob, pattern)
        )

    async def _glob(self, pattern: str) -> list[str]:
        session = get_current_session_for(self._session_mgr)
        cwd = session.cwd if session is not None else "/"
        spec = classify_bare_path(pattern, self._registry, cwd)
        if not isinstance(spec, PathSpec):
            return []
        if spec.pattern is None:
            return (
                [spec.virtual] if await self.vfs.exists(spec.virtual) else []
            )
        matches = await resolve_globs(
            [spec],
            self._registry,
            links=self._namespace.readers(self._facade_visibility)(None),
            options=GlobOptions(nullglob=True, globstar=True),
        )
        return [m.virtual for m in matches if isinstance(m, PathSpec)]

    # ── execution ────────────────────────────────────────────────────────────

    def _execute_env(self) -> ExecuteEnv:
        """The parts a line runs against (``execute_line``)."""
        return ExecuteEnv(
            meta=self._meta,
            drift=self._drift,
            namespace=self._namespace,
            sessions=self._session_mgr,
            registry=self._registry,
            dispatcher=self._dispatcher,
            observer=self.observer,
            records=self._op_log,
            job_table=self.job_table,
            line_table=self.line_table,
            runtimes=self._runtimes,
            router=self._router,
            processes=self.process_table,
            dispatch=self.dispatch,
            has_managed_env=lambda: self._has_managed_env,
            secret_sources=self._secret_sources,
            execute=self.shell,
        )

    async def _serialize_line(
        self,
        session_id: str | None,
        run: Callable[[], Awaitable[IOResult]],
        line: LineHandle | None = None,
    ) -> IOResult:
        """Serialize top-level lines that share a session's env, cwd and ``$?``.

        Use the same ambient session as ``execute_line``. Nested calls and
        background forks run inline to avoid waiting on their own lock.

        Args:
            session_id (str | None): the named session or the default.
            run (Callable[[], Awaitable[IOResult]]): work under the lock.
            line (LineHandle | None): tracks waiting, cancellation and failure.
        """
        ambient = get_current_session_for(self._session_mgr)
        if ambient is not None and session_id in (None, ambient.session_id):
            return await run()
        # Hydration can replace the default session id used as the lock key.
        await self.ensure_sessions_loaded()
        if session_id is None:
            session_id = self._session_mgr.default_id
        if line is not None:
            self.line_table.start(line)
        try:
            async with self._session_mgr.line_lock_for(session_id):
                # Give timers and cancellations a turn between short lines.
                await self._line_budget.run()
                # Close may have started while this line waited.
                if self._shutting_down:
                    raise RuntimeError("Workspace is closed")
                return await run()
        except (asyncio.CancelledError, MirageAbortError):
            if line is not None:
                line.stop(LINE_STOP_SIGNAL)
                line.end(128 + LINE_STOP_SIGNAL)
            raise
        except Exception as exc:
            if line is not None:
                line.end(None, f"{type(exc).__name__}: {exc}")
            raise

    async def _run_beside(
        self,
        session_id: str | None,
        cwd: str | None,
        env: dict[str, str] | None,
        run: Callable[..., Awaitable[IOResult]],
    ) -> tuple[IOResult, SessionState | None]:
        """Run a line given a cwd or env of its own as a subshell of the
        session, beside the session's other lines rather than after them.

        Beside them on the workspace's loop, not in another OS process:
        each line is a task that hands the loop over whenever it waits,
        so an agent's quick line runs while its long one waits on its
        runtime::

            python3 train.py  [running ==========================] done
            nvidia-smi          [runs]

        As ``( ... )`` does, it runs on a fork of the session, so what it
        changes stays on the fork; its jobs are its own, which its
        ``wait`` waits on, a callback fired in it included; it has its
        own entry in the workspace's process table (``ps``, ``kill``);
        and its status is the session's ``$?`` once it ends, which the
        caller stamps after the last of its output is delivered. It
        writes to a terminal of its own, as a typed line does to its
        session's: it answers with what waited on the session's terminal
        first, unless a line of the session runs to answer with it, then
        with what it and its jobs write; once it ends, what its jobs
        still write goes on to the session's terminal, without the line
        waiting for it to be taken. A line nested in one of the
        session's (a callback fired mid-line) continues in that line
        instead, as ``_serialize_line`` runs it.

        Args:
            session_id (str | None): the session the caller named, or
                None for the default.
            cwd (str | None): the line's own working directory.
            env (dict[str, str] | None): the variables it sets for itself.
            run (Callable[..., Awaitable[IOResult]]): the line, which
                takes the terminal it writes to.

        Returns:
            tuple[IOResult, SessionState | None]: the line's result, and
                the session whose ``$?`` its status becomes; None for a
                nested line.
        """
        ambient = get_current_session_for(self._session_mgr)
        if ambient is not None and session_id in (None, ambient.session_id):
            return await run(), None
        await self.ensure_sessions_loaded()
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")
        source = self._session_mgr.get(
            session_id or self._session_mgr.default_id
        )
        session = fork_for_call(source, cwd, env)
        session.process_id = None
        session.job_table = self.job_table.child()
        session.tty = Terminal()
        if not self._session_mgr.line_lock_for(source.session_id).locked():
            session.tty.chunks, source.tty.chunks = source.tty.chunks, deque()
            session.tty.held, source.tty.held = source.tty.held, 0
        token = set_current_session(session, self._session_mgr)
        try:
            return await run(tty=session.tty), source
        finally:
            reset_caller(token)
            session.tty.hand_over(source.tty)

    @overload
    async def shell(
        self,
        command: str,
        session_id: str | None = None,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        routing_decision: RouteDecision[RuntimeIdentity] | None = None,
        handed: HandOff | None = None,
        sink: JobConsole | None = None,
        call_stack: CallStack | None = None,
        line_handle: LineHandle | None = None,
        job_table: JobTable | None = None,
        *,
        stream: Literal[True],
        session: SessionState | None = None,
        machine: str | None = None,
    ) -> ShellExecution: ...

    @overload
    async def shell(
        self,
        command: str,
        session_id: str | None = None,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        routing_decision: RouteDecision[RuntimeIdentity] | None = None,
        handed: HandOff | None = None,
        sink: JobConsole | None = None,
        call_stack: CallStack | None = None,
        line_handle: LineHandle | None = None,
        job_table: JobTable | None = None,
        *,
        stream: Literal[False] = False,
        session: SessionState | None = None,
        machine: str | None = None,
        cli_call: CLIInvocation | None = None,
    ) -> IOResult: ...

    @overload
    async def shell(
        self,
        command: str,
        session_id: str | None = None,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        routing_decision: RouteDecision[RuntimeIdentity] | None = None,
        handed: HandOff | None = None,
        sink: JobConsole | None = None,
        call_stack: CallStack | None = None,
        line_handle: LineHandle | None = None,
        job_table: JobTable | None = None,
        *,
        stream: bool,
        session: SessionState | None = None,
        machine: str | None = None,
    ) -> IOResult | ShellExecution: ...

    async def shell(
        self,
        command: str,
        session_id: str | None = None,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        routing_decision: RouteDecision[RuntimeIdentity] | None = None,
        handed: HandOff | None = None,
        sink: JobConsole | None = None,
        call_stack: CallStack | None = None,
        line_handle: LineHandle | None = None,
        job_table: JobTable | None = None,
        *,
        stream: bool = False,
        session: SessionState | None = None,
        machine: str | None = None,
        cli_call: CLIInvocation | None = None,
    ) -> IOResult | ShellExecution:
        """Execute a shell command, or return its running execution when streamed.

        Args:
            stream (bool): return a ShellExecution with bounded ordered events.
                Consume events before awaiting final status, and use async with
                when abandoning output early. False collects the same events.
            command: The shell command string to execute.
            session_id: Session whose persistent state hosts the command.
            stdin: Optional stdin payload (bytes or async byte iterator).
            cwd: Per-call working directory override. When provided, the
                command runs in a subshell of its own (an ephemeral clone
                of the session), beside the session's other lines rather
                than after them: the persistent session's cwd is
                unchanged, any `cd` inside the command does not leak, and
                its jobs are its own.
            env: Per-call environment overrides layered on top of the
                session's env. Like cwd, these run the command in a
                subshell of its own, so `export` inside the command does
                not leak back to the persistent session.
            cancel: Optional asyncio.Event used to abort execution
                mid-flight. The whole line runs as one task, so setting
                the event cancels it at whatever await it is in; the task
                is joined before MirageAbortError is raised, and `$?` is
                restored to what the line found. The event is the
                caller's alone: the line never sets it, so a command
                timeout is exit 124, not an abort.
            record: When False, run without logging a history entry or
                opening a recording context; ops emitted by the command
                flow into the caller's recorder. Used by the executor's
                internal evaluations and available to SDK callers that
                need an unrecorded run. Nested lines inherit the typed
                line's routing decision and never re-route.
            machine: Explicit machine for this line, by its ``machines:``
                name. Stages the machine captures rebind to it for this
                line only (nested evals inherit it); everything else
                keeps its normal binding, so the argument overrides
                policy, never capability. Raises ValueError for a name
                that is not a workspace machine.
            routing_decision: Internal. The typed line's routing decision,
                forwarded by the executor's nested evals so inner
                lines never re-route.
            handed: Internal. The hand-off the line runs on, made by the
                executor's nested evals under the outer line's so an
                inner line spends the grants the outer line's pass
                claimed for it.
            sink: Internal. The console the executor's nested lines
                (``eval``, ``source``, a nested shell) write to as each
                statement finishes, stdout and stderr in the order they
                were produced. Every path answers there, a refusal or a
                syntax error included, so the result carries the exit
                status and no output.
            call_stack: Internal. The frames of the caller a nested line
                runs in place of (``eval``): its commands see the
                caller's positional parameters and locals, and an
                ``exit``, ``return``, ``break`` or ``continue`` in it
                unwinds into the caller instead of ending the line.
            line_handle: Internal. Scheduling and admission shared by
                nested foreground evaluations. Background jobs start a
                separate scope.
            job_table: Internal. The jobs of a child shell (``$( )``,
                ``bash -c``) that the line starts its own in, where its
                caller's ``jobs`` and ``wait`` never see them; None for
                the session's.
            cli_call: Internal. The literal command bound to the original
                install for a single Code Mode or MCP call.
            session: Internal. The exact session the line runs on, an
                unregistered fork of ``session_id``'s included, as an
                evaluator carries it: the line runs inline there, beside
                the session's other lines rather than after them, and
                what it changes stays on that session.
        """
        self._sync_bridge.observe()
        stdin = callers_own(stdin)
        if stream and sink is not None:
            raise ValueError("stream and sink are mutually exclusive")
        if not stream and (
            sink is not None
            or handed is not None
            or line_handle is not None
            or call_stack is not None
            or job_table is not None
            or get_current_session_for(self._session_mgr) is not None
        ):
            return await self._shell(
                command,
                session_id,
                stdin,
                cwd,
                env,
                cancel,
                record,
                routing_decision,
                handed,
                sink,
                call_stack,
                line_handle,
                job_table,
                session=session,
                machine=machine,
                cli_call=cli_call,
            )
        if self._shutting_down:
            raise RuntimeError("Workspace is closed")

        async def run(
            output: JobConsole, stop: asyncio.Event, scope: LineHandle
        ) -> IOResult:
            return await self._shell(
                command,
                session_id,
                stdin,
                cwd,
                env,
                stop,
                record,
                routing_decision,
                handed,
                output,
                call_stack,
                scope,
                job_table,
                session=session,
                machine=machine,
                cli_call=cli_call,
            )

        execution = ShellExecution(
            run,
            line_handle
            or LineHandle(
                new_line_id(self._ids),
                session.session_id
                if session is not None
                else session_id or self.default_session_id,
                command,
                now=self._clock.now,
            ),
            cancel,
            buffer_bytes=self.io.buffer_bytes,
        )
        if stream:
            self._shell_executions[execution] = None
            execution.on_settled(
                lambda: self._shell_executions.pop(execution, None)
            )
            try:
                await asyncio.sleep(0)
            except asyncio.CancelledError:
                await execution.aclose()
                raise
            return execution
        return await execution.collect()

    async def _shell(
        self,
        command: str,
        session_id: str | None = None,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        routing_decision: RouteDecision[RuntimeIdentity] | None = None,
        handed: HandOff | None = None,
        sink: JobConsole | None = None,
        call_stack: CallStack | None = None,
        line_handle: LineHandle | None = None,
        job_table: JobTable | None = None,
        *,
        session: SessionState | None = None,
        machine: str | None = None,
        cli_call: CLIInvocation | None = None,
    ) -> IOResult:
        """Run the internal shell invocation with its existing cancellation scope."""
        # The one cancellation seam: the whole line is one task, so a
        # cancel set while a store is still loading, a secret is still
        # fetching, the tree is still running or the flush is still
        # writing lands on that await, and the line is joined before the
        # abort is raised. The event is the caller's and the line never
        # sets it. A top-level line (a nested one is handed its caller's
        # grants) also answers the workspace's own stop, set by
        # ``cancel``.
        frame = LineFrame()

        async def line() -> IOResult:
            # A session handed in is bound for the line's own task, so
            # the line runs on it inline, as an evaluator's line does.
            bound = (
                None
                if session is None
                else set_current_session(session, self._session_mgr)
            )
            try:
                run = partial(
                    execute_line,
                    self._execute_env(),
                    command,
                    session_id,
                    stdin,
                    cwd,
                    env,
                    cancel,
                    record,
                    routing_decision,
                    handed,
                    frame,
                    cli_call=cli_call,
                    sink=sink,
                    call_stack=call_stack,
                    line_handle=line_handle,
                    job_table=job_table,
                    machine=machine,
                )
                source = None
                if (
                    session is None
                    and handed is None
                    and (cwd is not None or env is not None)
                ):
                    result, source = await self._run_beside(
                        session_id, cwd, env, run
                    )
                else:
                    result = await self._serialize_line(
                        session_id, run, line_handle
                    )
                if sink is not None and isinstance(result, IOResult):
                    await drain_to_sink(sink, result)
                if source is not None:
                    record_status(source, result.exit_code)
                return result
            finally:
                if bound is not None:
                    reset_caller(bound)

        try:
            if handed is None:
                return await self._run_top_level(session_id, cancel, line)
            return await run_cancellable(line(), cancel)
        except (MirageAbortError, asyncio.CancelledError):
            # An abandoned invocation is the caller's outcome, not the
            # shell's, whether it arrived on the event or as a cancel
            # from outside: `$?` goes back to what the line found,
            # whichever await it landed on. Here, after the last of them,
            # so no path can forget it.
            if frame.session is not None and frame.status_before is not None:
                restore_status(
                    frame.session, frame.status_before, frame.writer
                )
            raise


class Session:
    """One session's entry points, bound together.

    ``shell`` runs a line as the session, ``vfs`` is the file API run
    as it, ``tools`` the agent tools over both and ``explain`` the same
    entry points as a dry run, so a host holds one
    object per agent and every entry point answers under the same profile:
    hides, mount modes, grants and standing decisions. Nothing is
    stored here; the session record stays with the session manager and
    ``state`` reads it. Obtained from ``Workspace.session``, which
    creates the session or adopts it. A None id is the workspace's
    default session as it is when each call runs, the way ``ws.vfs``
    and ``ws.shell`` follow it when a snapshot load or an attach
    re-keys it.
    """

    def __init__(self, ws: Workspace, session_id: str | None) -> None:
        self._ws = ws
        self._id = session_id

    @property
    def session_id(self) -> str:
        return (
            self._id if self._id is not None else self._ws.default_session_id
        )

    @property
    def state(self) -> SessionState:
        """The session record: cwd, env, modes, hides, decisions."""
        return self._ws.get_session(self.session_id)

    @property
    def decisions(self) -> Decisions:
        """The workspace's decisions, which this session's asked
        commands and ops are recorded in."""
        return self._ws.decisions

    def mounts(self) -> list[MountEntry]:
        """The workspace's mounts, which the session's profile narrows."""
        return self._ws.mounts()

    @property
    def code_mode(self) -> CodeMode:
        """Whose code mode a program's functions answer as."""
        return self._ws.code_mode

    @property
    def code_mode_limits(self) -> CodeModeLimits:
        return self._ws.code_mode_limits

    async def _cli_shell(
        self, line: str, call: CLIInvocation | None = None
    ) -> IOResult:
        return await self._ws.shell(line, self.session_id, cli_call=call)

    async def _call_structured(
        self, function: ToolFunction, arguments: Mapping[str, JsonValue]
    ) -> dict[str, JsonValue]:
        if self._ws._shutting_down:
            raise RuntimeError("Workspace is closed")

        async def call() -> dict[str, JsonValue]:
            session = self.state
            token = set_current_session(session, self._ws._session_mgr)
            try:
                return await direct_structured(
                    self._ws.registry, session, function, arguments
                )
            finally:
                reset_caller(token)

        return await self._ws._run_top_level(self.session_id, None, call)

    def _tool_catalog(self) -> list[ToolEntry]:
        return tool_catalog(
            self._ws.registry, self.state, self.code_runtimes()
        )

    def tool_functions(
        self, target: Literal["code", "mcp", "codex"]
    ) -> dict[str, ToolFunction]:
        """The installed operations this session can discover.

        Args:
            target (Literal["code", "mcp", "codex"]): programs, individual
                MCP tools, or programs under Codex's code mode.
        """
        return {
            name: fn.snapshot()
            for name, fn in self._bound_tools(target).items()
        }

    def _tool_state(self) -> SessionState | None:
        return (
            self.state if self._ws._session_mgr.has(self.session_id) else None
        )

    def _bound_mcp(self, name: str) -> ToolFunction | None:
        session = self._tool_state()
        if session is None:
            return None
        registry = self._ws.registry
        fn = compiled_tools(registry.tools).resolve("mcp").get(name)
        if fn is not None and function_visible(registry, session, fn):
            return fn
        return None

    def _bound_tools(
        self, target: Literal["code", "mcp", "codex"]
    ) -> dict[str, ToolFunction]:
        session = self._tool_state()
        if session is None:
            return {}
        return visible_functions(
            self._ws.registry,
            session,
            compiled_tools(self._ws.registry.tools).resolve(target),
        )

    def code_runtimes(self) -> tuple[CodeRuntime, ...]:
        """The sandboxes this session can run inline code on.

        A stored session reports the workspace's bindings until loaded.
        A shell function or an active alias can replace an interpreter
        even when the tool selects its machine explicitly.
        """
        bound = self._ws.code_runtimes()
        if not bound:
            return ()
        session = self._tool_state()
        if session is None:
            return bound
        registry = self._ws.registry
        if not registry.is_exec_allowed(session_access(session)):
            return ()
        aliases = expanding_aliases(session)
        return tuple(
            runtime
            for runtime in bound
            if (name := INTERPRETERS[runtime]) not in aliases
            and lookup(name, session, registry) != Consumer.FUNCTION
            and runs(name, session.commands)
        )

    def code_machine(self, runtime: CodeRuntime) -> str:
        """The machine ``code_execute`` places a ``runtime`` program on.

        Args:
            runtime (CodeRuntime): one of ``code_runtimes()``.
        """
        return self._ws.code_machine(runtime)

    @property
    def _code_cells(self) -> CodeCells:
        return self._ws._code_cells

    async def _code_shell(
        self, command: str, machine: str, control: CodeControl
    ) -> ShellExecution:
        line = LineHandle(
            new_line_id(self._ws._ids),
            self.session_id,
            command,
            now=self._ws._clock.now,
        )
        line.code_control = control
        return await self._ws.shell(
            command,
            session_id=self.session_id,
            stream=True,
            line_handle=line,
            machine=machine,
        )

    @property
    def vfs(self) -> Files:
        """The file API run as this session."""
        if self._id is None:
            return self._ws.vfs
        return self._ws.vfs._for_session(self._id)

    @property
    def explain(self) -> Explainer:
        """This session's calls explained instead of run, under the same
        names: ``explain.shell(line)``, ``explain.vfs.<call>(...)``."""
        return Explainer(self._ws.explain, self._id, self.vfs)

    @property
    def tools(self) -> MirageToolOperations:
        """The agent tools run as this session: one table per session,
        shared by every caller in the process."""
        return self._ws._session_tools(self._id)

    async def _loaded(self) -> None:
        """Hydrate the workspace's sessions, so a stored one is known."""
        await self._ws.ensure_sessions_loaded()

    async def _reads(self) -> FileVersionTracker:
        """The read history the session's agent tools share."""
        return await self._ws._session_reads(self._id)

    @overload
    async def shell(
        self,
        command: str,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        *,
        stream: Literal[True],
        machine: str | None = None,
    ) -> ShellExecution: ...

    @overload
    async def shell(
        self,
        command: str,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        *,
        stream: Literal[False] = False,
        machine: str | None = None,
    ) -> IOResult: ...

    @overload
    async def shell(
        self,
        command: str,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        *,
        stream: bool,
        machine: str | None = None,
    ) -> IOResult | ShellExecution: ...

    async def shell(
        self,
        command: str,
        stdin: ByteSource | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        cancel: asyncio.Event | None = None,
        record: bool = True,
        *,
        stream: bool = False,
        machine: str | None = None,
    ) -> IOResult | ShellExecution:
        """Run a shell line as this session; ``Workspace.shell`` with
        the session fixed.

        Args:
            command (str): the shell line.
            stdin (ByteSource | None): stdin payload.
            cwd (str | None): per-call working directory, run in an
                ephemeral clone of the session.
            env (dict[str, str] | None): per-call env overrides, run in
                an ephemeral clone of the session.
            cancel (asyncio.Event | None): abort signal.
            record (bool): whether the line enters history.
            machine (str | None): the machine to route the line to.
            stream (bool): return bounded live events and a final status handle.
        """
        return await self._ws.shell(
            command,
            session_id=self._id,
            stdin=stdin,
            cwd=cwd,
            env=env,
            cancel=cancel,
            record=record,
            stream=stream,
            machine=machine,
        )

    async def glob(self, pattern: str) -> list[str]:
        """The paths a pattern matches as this session;
        ``Workspace.glob`` with the session fixed.

        Args:
            pattern (str): the pattern, such as ``/src/**/*.py``.
        """
        return await self._ws.glob(pattern, session_id=self._id)

    async def vfs_md(self, path: str | PathSpec | None = None) -> str:
        """Render this session's VFS Markdown, optionally at a virtual path.

        Args:
            path (str | PathSpec | None): destination inside this workspace.
        """
        return await self._ws.vfs_md(path, session_id=self._id)

    async def skill_md(self, path: str | PathSpec | None = None) -> str:
        """Render this session's CLI skill, optionally at a virtual path.

        Args:
            path (str | PathSpec | None): destination inside this workspace.
        """
        return await self._ws.skill_md(path, session_id=self._id)
