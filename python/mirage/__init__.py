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

from typing import TYPE_CHECKING

from mirage.utils.loader import lazy_exports
from mirage.version import __version__ as __version__

# The authoring surface: what a host reaches for to bring its own
# VFS, CLI, policy, runtime or secrets source, and the types the
# Workspace's own signatures hand back. One entry point, the way
# @struktoai/mirage-core's index.ts is. Each name resolves on first use,
# so a leaf such as the `mirage` CLI imports without loading the package.
if TYPE_CHECKING:
    from mirage.auth.types import Auth, Connection
    from mirage.cache.index import NULL_INDEX, IndexCacheStore, IndexConfig
    from mirage.commands.builtin.generic_bind import generic
    from mirage.commands.cli import (
        CLI,
        CLIHandler,
        register_cli_spec,
    )
    from mirage.commands.cli.functions import FunctionsError, functions_cli
    from mirage.commands.cli.mcp import MCPToolsError, mcp_cli
    from mirage.commands.cli.openapi import openapi_cli
    from mirage.commands.errors import UsageError
    from mirage.commands.registry import command
    from mirage.commands.spec import (
        SPECS,
        Argument,
        CommandSpec,
        FlagView,
    )
    from mirage.commands.spec.types import UsageStyle
    from mirage.commands.types import Context
    from mirage.core.api.base import BackendClient, ConfigClient
    from mirage.core.api.responses import ResponseCache
    from mirage.core.openapi.errors import OpenAPISpecError
    from mirage.errors.fs import MissingPathError
    from mirage.io import IOResult
    from mirage.io.config import IOConfig
    from mirage.machine import MachineConfig, MachineHandle
    from mirage.policy import (
        Action,
        Ask,
        CommandContext,
        CommandExplanation,
        Decision,
        Decisions,
        Deny,
        Explanation,
        Outcome,
        Policy,
        PolicyDenied,
        PolicyError,
        Scope,
        SessionProfile,
        ShellExplanation,
        ShellNode,
        VfsExplanation,
    )
    from mirage.policy.types import RouteContext, VfsContext
    from mirage.runtime.base import Runtime
    from mirage.runtime.binding import RuntimeContext, WorkspaceBinding
    from mirage.runtime.config import RuntimeConfig
    from mirage.runtime.constants import EXTERNAL_COMMANDS
    from mirage.runtime.errors import UnsupportedExecutionError
    from mirage.runtime.language import LanguageRuntime
    from mirage.runtime.mixin import LineExecutorMixin, ProcessExecutorMixin
    from mirage.runtime.table import (
        build_runtime,
        known_runtimes,
        register_runtime,
    )
    from mirage.runtime.types import (
        ExecutionKind,
        FilesystemOperation,
        Program,
        RunResult,
    )
    from mirage.secrets.registry import known_sources, register_secrets
    from mirage.tools.base import Tool
    from mirage.tools.sources import CLITool, GraphQLTool, MCPTool, OpenAPITool
    from mirage.types import (
        ContentType,
        DirListing,
        DriftPolicy,
        FileEntry,
        FileRead,
        FileSearchQuery,
        FileStat,
        FileType,
        Limit,
        MetadataFields,
        MountBackend,
        MountMode,
        PathSpec,
        ReadPolicy,
        ReadSpec,
        SearchMode,
        SearchSyntax,
        VFSName,
        WritePolicy,
    )
    from mirage.utils.glob_walk import make_resolve_glob
    from mirage.utils.ids import new_session_id, new_workspace_id, uuid7
    from mirage.utils.log import configure_logging
    from mirage.vfs.base import VFS
    from mirage.vfs.discord import DiscordVFS
    from mirage.vfs.disk import DiskVFS
    from mirage.vfs.mcp import MCPVFS
    from mirage.vfs.ram import RAMVFS
    from mirage.vfs.registry import build_vfs, known_vfs_names, register_vfs
    from mirage.vfs.slack import SlackVFS
    from mirage.vfs.testing import (
        MutationFixture,
        ReadFixture,
        check_mutation_contract,
        check_read_contract,
        run_with_versions,
    )
    from mirage.vfs.types import FileSearchControls, ReadDirOptions
    from mirage.workspace import (
        ExecutionNode,
        Session,
        SessionState,
        Workspace,
        WorkspaceRunner,
    )
    from mirage.workspace.agent.operations import code_mode
    from mirage.workspace.code_mode.config import CodeModeLimits
    from mirage.workspace.fuse import FuseManager
    from mirage.workspace.mount.spec import Mount
    from mirage.workspace.shell_execution import ShellExecution

_EXPORTS: dict[str, tuple[str, ...]] = {
    "mirage.tools.base": ("Tool",),
    "mirage.tools.sources": (
        "CLITool",
        "GraphQLTool",
        "MCPTool",
        "OpenAPITool",
    ),
    "mirage.io.config": ("IOConfig",),
    "mirage.workspace.shell_execution": ("ShellExecution",),
    "mirage.vfs.discord": ("DiscordVFS",),
    "mirage.vfs.disk": ("DiskVFS",),
    "mirage.vfs.mcp": ("MCPVFS",),
    "mirage.vfs.ram": ("RAMVFS",),
    "mirage.vfs.slack": ("SlackVFS",),
    "mirage.commands.types": ("Context",),
    "mirage.commands.registry": ("command",),
    "mirage.commands.cli": (
        "CLI",
        "CLIHandler",
        "register_cli_spec",
    ),
    "mirage.commands.cli.functions": (
        "FunctionsError",
        "functions_cli",
    ),
    "mirage.commands.cli.mcp": (
        "MCPToolsError",
        "mcp_cli",
    ),
    "mirage.commands.cli.openapi": ("openapi_cli",),
    "mirage.core.openapi.errors": ("OpenAPISpecError",),
    "mirage.commands.spec": (
        "Argument",
        "SPECS",
        "CommandSpec",
        "FlagView",
    ),
    "mirage.errors.fs": ("MissingPathError",),
    "mirage.vfs.types": (
        "FileSearchControls",
        "ReadDirOptions",
    ),
    "mirage.types": (
        "SearchMode",
        "SearchSyntax",
        "FileEntry",
        "FileSearchQuery",
        "FileRead",
        "FileStat",
        "MetadataFields",
        "MountBackend",
        "MountMode",
        "ReadPolicy",
        "ReadSpec",
        "WritePolicy",
        "ContentType",
        "DirListing",
        "DriftPolicy",
        "FileType",
        "Limit",
        "PathSpec",
        "VFSName",
    ),
    "mirage.policy": (
        "Action",
        "CommandContext",
        "Deny",
        "Policy",
        "Ask",
        "Decision",
        "Decisions",
        "Explanation",
        "CommandExplanation",
        "ShellExplanation",
        "ShellNode",
        "VfsExplanation",
        "Outcome",
        "PolicyDenied",
        "PolicyError",
        "Scope",
        "SessionProfile",
    ),
    "mirage.workspace": (
        "ExecutionNode",
        "Workspace",
        "WorkspaceRunner",
        "Session",
        "SessionState",
    ),
    "mirage.workspace.fuse": ("FuseManager",),
    "mirage.workspace.mount.spec": ("Mount",),
    "mirage.workspace.agent.operations": ("code_mode",),
    "mirage.workspace.code_mode.config": ("CodeModeLimits",),
    "mirage.utils.ids": (
        "new_session_id",
        "new_workspace_id",
        "uuid7",
    ),
    "mirage.core.api.base": (
        "BackendClient",
        "ConfigClient",
    ),
    "mirage.core.api.responses": ("ResponseCache",),
    "mirage.cache.index": (
        "NULL_INDEX",
        "IndexCacheStore",
        "IndexConfig",
    ),
    "mirage.commands.builtin.generic_bind": ("generic",),
    "mirage.commands.errors": ("UsageError",),
    "mirage.commands.spec.types": ("UsageStyle",),
    "mirage.io": ("IOResult",),
    "mirage.policy.types": (
        "RouteContext",
        "VfsContext",
    ),
    "mirage.vfs.base": ("VFS",),
    "mirage.vfs.testing": (
        "MutationFixture",
        "ReadFixture",
        "check_mutation_contract",
        "check_read_contract",
        "run_with_versions",
    ),
    "mirage.vfs.registry": (
        "build_vfs",
        "known_vfs_names",
        "register_vfs",
    ),
    "mirage.runtime.base": ("Runtime",),
    "mirage.auth.types": (
        "Auth",
        "Connection",
    ),
    "mirage.runtime.config": ("RuntimeConfig",),
    "mirage.runtime.constants": ("EXTERNAL_COMMANDS",),
    "mirage.runtime.binding": (
        "RuntimeContext",
        "WorkspaceBinding",
    ),
    "mirage.runtime.errors": ("UnsupportedExecutionError",),
    "mirage.runtime.language": ("LanguageRuntime",),
    "mirage.runtime.mixin": (
        "LineExecutorMixin",
        "ProcessExecutorMixin",
    ),
    "mirage.machine": (
        "MachineConfig",
        "MachineHandle",
    ),
    "mirage.runtime.table": (
        "build_runtime",
        "known_runtimes",
        "register_runtime",
    ),
    "mirage.runtime.types": (
        "Program",
        "RunResult",
        "ExecutionKind",
        "FilesystemOperation",
    ),
    "mirage.secrets.registry": (
        "known_sources",
        "register_secrets",
    ),
    "mirage.utils.glob_walk": ("make_resolve_glob",),
    "mirage.utils.log": ("configure_logging",),
}

__all__ = [
    "DirListing",
    "SearchMode",
    "SearchSyntax",
    "ShellExecution",
    "IOConfig",
    "MutationFixture",
    "ReadFixture",
    "check_mutation_contract",
    "check_read_contract",
    "run_with_versions",
    "__version__",
    "Workspace",
    "WorkspaceRunner",
    "RAMVFS",
    "SlackVFS",
    "DiscordVFS",
    "DiskVFS",
    "MCPVFS",
    "Action",
    "CommandContext",
    "Deny",
    "ExecutionNode",
    "FileEntry",
    "FileSearchControls",
    "FileSearchQuery",
    "FileRead",
    "FileStat",
    "MetadataFields",
    "FuseManager",
    "Policy",
    "Mount",
    "MountBackend",
    "MountMode",
    "ReadDirOptions",
    "ReadPolicy",
    "ReadSpec",
    "WritePolicy",
    "CLI",
    "CLIHandler",
    "Argument",
    "register_cli_spec",
    "FunctionsError",
    "MCPToolsError",
    "OpenAPISpecError",
    "functions_cli",
    "mcp_cli",
    "openapi_cli",
    "code_mode",
    "CodeModeLimits",
    "command",
    "new_session_id",
    "new_workspace_id",
    "uuid7",
    # authoring surface
    "Ask",
    "BackendClient",
    "ConfigClient",
    "VFS",
    "CommandSpec",
    "Context",
    "ContentType",
    "Decision",
    "Decisions",
    "DriftPolicy",
    "Explanation",
    "CommandExplanation",
    "ShellExplanation",
    "ShellNode",
    "VfsExplanation",
    "FileType",
    "FlagView",
    "IOResult",
    "IndexCacheStore",
    "IndexConfig",
    "LanguageRuntime",
    "Limit",
    "LineExecutorMixin",
    "ProcessExecutorMixin",
    "NULL_INDEX",
    "VfsContext",
    "Outcome",
    "PathSpec",
    "PolicyDenied",
    "PolicyError",
    "MachineHandle",
    "MissingPathError",
    "ResponseCache",
    "VFSName",
    "RouteContext",
    "ExecutionKind",
    "RuntimeContext",
    "FilesystemOperation",
    "Auth",
    "CLITool",
    "GraphQLTool",
    "MCPTool",
    "OpenAPITool",
    "Tool",
    "Connection",
    "WorkspaceBinding",
    "UnsupportedExecutionError",
    "Program",
    "RunResult",
    "Runtime",
    "RuntimeConfig",
    "EXTERNAL_COMMANDS",
    "SPECS",
    "MachineConfig",
    "Scope",
    "Session",
    "SessionProfile",
    "SessionState",
    "UsageError",
    "UsageStyle",
    "build_vfs",
    "build_runtime",
    "known_vfs_names",
    "known_runtimes",
    "known_sources",
    "generic",
    "make_resolve_glob",
    "configure_logging",
    "register_vfs",
    "register_runtime",
    "register_secrets",
]

__getattr__ = lazy_exports(__name__, _EXPORTS)
