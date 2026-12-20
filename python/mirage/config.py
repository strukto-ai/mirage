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

import logging
import os
import re
from collections.abc import Awaitable, Callable, Mapping, Set
from dataclasses import replace
from pathlib import Path
from typing import Annotated, Any, Literal, TypedDict

import aiofiles
from pydantic import (
    BaseModel,
    ConfigDict,
    Discriminator,
    Field,
    PrivateAttr,
    StrictBool,
    StrictFloat,
    Tag,
    TypeAdapter,
    field_serializer,
    field_validator,
    model_validator,
)
from pydantic.json_schema import SkipJsonSchema

from mirage.accessor.base import Accessor
from mirage.cache.file.config import CacheConfig, RedisCacheConfig
from mirage.cache.index.config import IndexConfig, RedisIndexConfig
from mirage.commands.cli import mcp, openapi
from mirage.commands.cli.constants import SOURCE_CLIS
from mirage.commands.cli.functions.build import functions_cli
from mirage.commands.cli.mcp.errors import MCPToolsError
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.specs import cli_spec_for
from mirage.commands.cli.types import CLI, StructuredSource, placement_error
from mirage.commands.spec.types import CommandSpec
from mirage.connections.bindings import bind_mount, bind_tool
from mirage.connections.config import (
    check_connection_name,
    check_connections,
    resolve_connections,
)
from mirage.connections.types import Connection
from mirage.core.graphql.spec import build_source as build_graphql_source
from mirage.core.mcp.config import MCPConfig
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.spec import load_document
from mirage.core.openapi.types import OpenAPISource
from mirage.execution.process.config import ProcessPermissions
from mirage.io.config import IOConfig
from mirage.io.network import (
    NetworkRule,
    NetworkSetting,
    narrowed,
    network_bound,
    network_layer,
    network_routes,
    run_with_network,
)
from mirage.machine.handle import MachineHandle
from mirage.machine.sync.config import check_mount_sync, dump_mount_sync
from mirage.machine.sync.types import MountSyncConfig, MountSyncInput
from mirage.machine.sync.validation import (
    validate_mounted_sync,
    validate_sync_machine,
    validate_sync_prefixes,
    validate_sync_profile,
    validate_sync_storage,
)
from mirage.policy.constants import METHODS
from mirage.policy.profile import (
    ProfilePolicy,
    SessionProfile,
    compile_program,
    folder_mount_key,
    parse_program,
)
from mirage.policy.types import ProfileScript, ProfileScripts
from mirage.resources.constants import STRUKTO
from mirage.rs.document import validate_document
from mirage.runtime.base import Runtime
from mirage.runtime.constants import HOST, IN_PROCESS, REMOTE
from mirage.runtime.table import build_entry
from mirage.runtime.types import CodeMode, Language, ScriptSource
from mirage.secrets.config import EnvVar, SecretSource
from mirage.secrets.sources import (
    config_holds_pointer,
    fetched_values,
    is_config_pointer,
    resolve_config_secrets,
    resolve_sources_for,
)
from mirage.secrets.summary import mask_values
from mirage.secrets.types import ResolvedSource
from mirage.shell.constants import BIN_PREFIX
from mirage.types import (
    KERNEL_BACKENDS,
    Limit,
    MountBackend,
    MountMode,
    ReadPolicy,
    VFSName,
    WritePolicy,
    parse_mount_mode,
)
from mirage.utils.clock import parse_system_time
from mirage.utils.loader import (
    is_module_path,
    load_attr,
    optional_attr,
    split_ref,
)
from mirage.utils.path import norm
from mirage.utils.size import parse_limit
from mirage.utils.yaml import parse_yaml
from mirage.vfs.history.history import HISTORY_PREFIX
from mirage.vfs.machine.constants import MACHINE_MARK
from mirage.vfs.registry import build_vfs
from mirage.vfs.s3.config import S3Config
from mirage.workspace.mount.read_policy import (
    coerce_read_policy,
    coerce_read_ttl,
    resolve_read_spec,
)
from mirage.workspace.mount.registry import DEV_PREFIX
from mirage.workspace.mount.spec import Mount
from mirage.workspace.mount.write_policy import coerce_write_policy
from mirage.workspace.store import (
    DEFAULT_STATE_ROOT,
    DiskWorkspaceStateStore,
    RAMWorkspaceStateStore,
    WorkspaceStateStore,
)
from mirage.workspace.tools.registry import check_interfaces, check_source_name
from mirage.workspace.tools.types import (
    ResolvedToolInterfaces,
    ToolRegistration,
)

logger = logging.getLogger(__name__)


def _coerce_mount_mode(value: Any) -> Any:
    if isinstance(value, MountMode):
        return value
    if isinstance(value, str):
        return parse_mount_mode(value.lower())
    return value


_VAR_RE = re.compile(r"\$\{([A-Z_][A-Z0-9_]*)\}")


def _walk_interpolate(
    value: Any, env: dict[str, str], missing: list[str]
) -> Any:
    if isinstance(value, str):

        def sub(m: re.Match[str]) -> str:
            name = m.group(1)
            if name not in env:
                missing.append(name)
                return ""
            return env[name]

        return _VAR_RE.sub(sub, value)
    if isinstance(value, dict):
        return {
            k: _walk_interpolate(v, env, missing) for k, v in value.items()
        }
    if isinstance(value, list):
        return [_walk_interpolate(v, env, missing) for v in value]
    return value


def _interpolate_env(value: Any, env: dict[str, str]) -> Any:
    """Replace ``${VAR}`` placeholders with values from ``env``.

    Args:
        value (Any): scalar, dict, or list to walk.
        env (dict[str, str]): environment mapping to read from.

    Returns:
        Any: ``value`` with every ``${VAR}`` placeholder replaced.

    Raises:
        ValueError: any referenced variable is missing from ``env``.
    """
    missing: list[str] = []
    out = _walk_interpolate(value, env, missing)
    if missing:
        unique_missing = sorted(set(missing))
        raise ValueError(f"missing environment variables: {unique_missing}")
    return out


class RamIndexBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["ram"] = "ram"
    ttl: StrictFloat = 600


class RedisIndexBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["redis"]
    ttl: StrictFloat = 600
    url: str = "redis://localhost:6379/0"
    key_prefix: str | None = None


IndexBlock = Annotated[
    RamIndexBlock | RedisIndexBlock,
    Field(discriminator="type"),
]


class RamStoreBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["ram"] = "ram"


class DiskStoreBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["disk"]
    root: str = DEFAULT_STATE_ROOT


class RedisStoreBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["redis"]
    url: str = "redis://localhost:6379/0"
    key_prefix: str = "mirage:"


class S3StoreBlock(S3Config):
    """An ``S3Config`` plus the union discriminator: the block IS the
    backend config, so new S3Config fields flow into the store block
    without re-declaring them here."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    type: Literal["s3"]
    key_prefix: str | None = "mirage/"


StoreGroupBlock = Annotated[
    RamStoreBlock | DiskStoreBlock | RedisStoreBlock | S3StoreBlock,
    Field(discriminator="type"),
]


class StoreBlock(BaseModel):
    """The workspace state store: one block, five planes.

    The top-level type/url/key_prefix pick the default backend for
    every control-plane group (namespace nodes, command logs,
    sessions + workspace metadata, execution). The optional per-group
    overrides redirect one group to a different backend, e.g. large
    command logs to a separate server (``logs``). Sessions and workspace
    metadata move together by design (the default-session pointer must
    live beside the session table it points into), so there is one
    ``sessions`` override, not two. An ``s3`` group hosts only the
    sessions+meta group (conditional-PUT CAS), so it is valid as the
    ``sessions`` override, never as the top-level default. A ``disk``
    store hosts the other planes under ``root`` (lockfile CAS,
    machine-local) and keeps jobs in memory, since a job's console is a
    stream other processes follow; ``root`` is only read when a disk
    store is selected. The ``execution`` group (job lists, consoles, the
    workspace's lease, process records) is therefore ram or redis.
    """

    model_config = ConfigDict(extra="forbid")

    type: Literal["ram", "disk", "redis"] = "ram"
    url: str = "redis://localhost:6379/0"
    key_prefix: str = "mirage:"
    root: str = DEFAULT_STATE_ROOT
    namespace: StoreGroupBlock | None = None
    logs: StoreGroupBlock | None = None
    sessions: StoreGroupBlock | None = None
    execution: StoreGroupBlock | None = None

    @model_validator(mode="after")
    def _s3_hosts_only_the_sessions_group(self) -> "StoreBlock":
        """Refuse an override on a plane its store cannot host.

        The type alone permits it on any group, but ``S3WorkspaceStateStore``
        raises when asked to build a namespace or logs plane, so
        without this the config loads and the workspace fails to
        construct. History stays off Redis, and execution off disk.

        Raises:
            ValueError: an s3 group was given for namespace, logs or
                execution, redis for logs, or disk for execution.
        """
        validate_document("config", self.model_dump(), "store", names="store")
        return self


class ToolSource(TypedDict, total=False):
    """Exactly one provider and its reference."""

    cli: str
    script: str
    functions: str
    mcp: str | dict[str, Any]
    graphql: str
    openapi: str | dict[str, Any]
    program: str


def stdio_command(source: Mapping[str, Any] | str) -> dict[str, Any] | None:
    """An MCP source a machine runs over stdio, as its ``command``,
    ``args`` and ``cwd`` when set; None for any other source. Each may
    name a saved tool's field (``{from: strukto, ref, key}``), which the
    server fills in before the workspace builds.

    Args:
        source (Mapping[str, Any] | str): a tool block's source.

    Raises:
        ValueError: a command source of the wrong shape.
    """
    ref = None if isinstance(source, str) else source.get("mcp")
    if not isinstance(ref, dict) or "command" not in ref:
        return None
    if set(ref) - {"command", "args", "cwd"}:
        raise ValueError(
            "an MCP server's command takes only command, args and cwd"
        )
    command, args = ref["command"], ref.get("args", [])
    if not _saved(command) and (
        not isinstance(command, str) or not command.strip()
    ):
        raise ValueError("an MCP server's command must not be empty")
    if not _saved(args) and (
        not isinstance(args, list) or not all(isinstance(a, str) for a in args)
    ):
        raise ValueError("an MCP server's args must be a list of strings")
    cwd = ref.get("cwd", "")
    if not _saved(cwd) and not isinstance(cwd, str):
        raise ValueError("an MCP server's cwd must be a string")
    found = {"command": command, "args": args if _saved(args) else list(args)}
    return found if "cwd" not in ref else {**found, "cwd": cwd}


def _saved(value: Any) -> bool:
    """Whether a value names a saved entry's field (``{from: strukto, ref,
    key}``).

    Args:
        value (Any): a config value.
    """
    return is_config_pointer(value) and value["from"] == STRUKTO


class ToolInterfaces(TypedDict, total=False):
    cli: str | StrictBool
    mcp: StrictBool
    code_mode: StrictBool


class ToolBlock(BaseModel):
    """One registration shared by shell commands, MCP and Code Mode."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    source: ToolSource | Literal["mcp", "openapi"]
    connection: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    _v_connection = field_validator("connection")(check_connection_name)
    interfaces: ToolInterfaces = Field(default_factory=ToolInterfaces)
    machine: str = IN_PROCESS
    runtime: str | None = None
    config: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _v_source(self) -> "ToolBlock":
        source = self.source
        if isinstance(source, str):
            if self.connection is None:
                raise ValueError("source shorthand requires a connection")
        else:
            ref = next(iter(source.values()), None)
            if len(source) != 1 or not (
                isinstance(ref, str)
                and ref.strip()
                or isinstance(ref, dict)
                and is_config_pointer(ref)
                and ref["from"] == STRUKTO
                and ref.get("ref")
                or stdio_command(source) is not None
            ):
                raise ValueError(
                    "source takes exactly one nonempty tool reference. "
                    "Keep credentials in config"
                )
            if source.get("cli") in SOURCE_CLIS:
                raise ValueError(f"use source.{source['cli']} directly")
        if "program" in source:
            if not self.machine.strip() or self.machine in (HOST, IN_PROCESS):
                raise ValueError("program requires a named sandbox machine")
            if self.runtime is not None or self.config:
                raise ValueError("program takes no runtime or config")
            return self
        if stdio_command(source) is not None:
            if not self.machine.strip() or self.machine in (HOST, IN_PROCESS):
                raise ValueError(
                    "an MCP server's command requires a named sandbox machine"
                )
            if self.runtime is not None:
                raise ValueError("an MCP server's command takes no runtime")
            if set(self.config) - {"env"}:
                raise ValueError(
                    "an MCP server's command takes only env in config"
                )
            if not isinstance(self.config.get("env", {}), dict):
                raise ValueError("env must be a mapping")
            return self
        refused = placement_error(
            self.machine, self.runtime, "script" in source
        )
        if refused is not None:
            raise ValueError(refused)
        if "script" in source and config_holds_pointer(self.config):
            raise ValueError(
                "a script's config is opaque and a pointer in it would be "
                "written into every snapshot; read the credential from a "
                "managed env var instead"
            )
        if "mcp" in source:
            for key in self.config:
                if key not in ("auth", "headers", "oauth"):
                    raise ValueError(f"unknown MCP config key {key!r}")
            for key in ("auth", "headers", "oauth"):
                if self.config.get(key) is not None and not isinstance(
                    self.config[key], dict
                ):
                    raise ValueError(f"{key} must be a mapping")
        if "openapi" in source and "spec" in self.config:
            raise ValueError("set the spec once in source.openapi")
        if "graphql" in source and config_holds_pointer(
            {key: self.config.get(key) for key in ("schema_sdl", "schemaSdl")}
        ):
            raise ValueError("GraphQL schema_sdl must be public")
        return self

    async def resolved(
        self, name: str, sources: Mapping[str, ResolvedSource] | None
    ) -> "ToolBlock":
        settings = await resolve_config_secrets(
            self.config, sources, f"tools.{name}.config"
        )
        return self.model_copy(update={"config": settings})

    @property
    def shell(self) -> str | bool:
        return self.interfaces.get("cli", "mcp" not in self.source)


def _machine_run(block: ToolBlock) -> bool:
    """Whether a machine runs the entry's MCP server.

    Args:
        block (ToolBlock): one tool registration.
    """
    return stdio_command(block.source) is not None


def tool_settings(block: ToolBlock) -> dict[str, Any]:
    """Return provider settings, including the endpoint or spec.

    Args:
        block (ToolBlock): one tool registration.
    """
    if block.connection is not None or isinstance(block.source, str):
        raise ValueError("resolve tool connections before use")
    if config_holds_pointer(block.source) or (
        ("openapi" in block.source or "graphql" in block.source)
        and config_holds_pointer(
            {key: block.config.get(key) for key in ("base_url", "baseUrl")}
        )
    ):
        raise ValueError(
            "tool source must be public. Put credentials in config.auth"
        )
    stdio = stdio_command(block.source)
    if stdio is not None:
        return {**block.config, **stdio, "machine": block.machine}
    if "mcp" in block.source:
        return {**block.config, "url": block.source["mcp"]}
    if "openapi" in block.source:
        return {**block.config, "spec": block.source["openapi"]}
    return dict(block.config)


class MountBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    vfs: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    connection: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    _v_connection = field_validator("connection")(check_connection_name)
    mode: MountMode | None = None
    config: dict[str, Any] = Field(default_factory=dict)
    command_limits: dict[str, Limit] = Field(default_factory=dict)
    # How the mount is exposed: workspace (default, mirage's own filesystem
    # only), fuse, or fskit. mountpoint is honored by the kernel backends.
    backend: MountBackend = MountBackend.WORKSPACE
    mountpoint: str | None = None
    # How cached bytes for this mount are revalidated, and the bound
    # that goes with `bounded`. The bound lives only in a mount block:
    # at workspace level it would sit beside `index: {ttl:}`.
    read: ReadPolicy | None = None
    ttl: int | None = None
    # Overrides the workspace `write:` as `mode` does.
    write: WritePolicy | None = None
    # Replaces the workspace `index:` whole; nothing is inherited.
    index: IndexBlock | None = None
    sync: MountSyncConfig | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    _v_sync = field_validator(
        "sync", mode="before", json_schema_input_type=MountSyncInput
    )(check_mount_sync)

    _dump_sync = field_serializer("sync", when_used="unless-none")(
        dump_mount_sync
    )

    @field_validator("mode", mode="before")
    @classmethod
    def _v_mode(cls, v: Any) -> Any:
        if v is None:
            return v
        return _coerce_mount_mode(v)

    @field_validator("read", mode="before")
    @classmethod
    def _v_read(cls, v: Any) -> ReadPolicy | None:
        if v is None:
            return v
        return coerce_read_policy(v)

    @field_validator("write", mode="before")
    @classmethod
    def _v_write(cls, v: Any) -> WritePolicy | None:
        if v is None:
            return v
        return coerce_write_policy(v)

    @field_validator("ttl", mode="before")
    @classmethod
    def _v_ttl(cls, v: Any) -> int | None:
        # Ahead of pydantic's own coercion, which is lax where this key
        # cannot afford to be: `ttl: "30"` arrives as 30 and `ttl: true`
        # as 1, so a document TypeScript refuses outright would load
        # here and the two hosts would disagree about the same bytes --
        # `ttl: true` silently bounding the mount at one second. The
        # snapshot loader reads its bound through the same coercer.
        if v is None:
            return v
        return coerce_read_ttl(v)

    @model_validator(mode="after")
    def _v_bound(self) -> "MountBlock":
        if self.vfs is None and self.connection is None:
            raise ValueError("mount requires vfs or connection")
        if self.vfs is not None and not self.vfs.strip():
            raise ValueError("mount requires a nonempty vfs")
        # Two dependent-key rules, refused here rather than in the mount
        # verdict: by the time a ReadSpec exists its ttl has already
        # defaulted, so `bounded` written without a bound is
        # indistinguishable from `read:` left out entirely.
        if self.ttl is not None and self.read is None:
            raise ValueError("ttl pins the read bound; it takes read: bounded")
        if self.read is ReadPolicy.BOUNDED and self.ttl is None:
            raise ValueError("read: bounded needs a bound; set ttl:")
        # Last, so the dependent-key rules name the missing key first,
        # as TypeScript's `validateReadBlock` does. `resolve_read_spec`
        # refuses this too, but only at `to_workspace_kwargs`, which is
        # a step later than the one TypeScript refuses it at: the
        # shared `integ/fixtures/config/rejected.json` loads the config and
        # nothing more.
        if self.ttl is not None and self.ttl < 1:
            raise ValueError(f"ttl must be at least 1 second, got {self.ttl}")
        return self


def _is_script_path(value: str) -> bool:
    """True for the docker-style single-line script path form.

    Args:
        value (str): a yaml ``script`` value.
    """
    return "\n" not in value and value.strip().endswith((".py", ".js", ".mjs"))


def _load_script_source(value: str) -> ScriptSource:
    """Embed the referenced script file as source.

    Config carries a reference, the wire carries content (the docker
    build-context model): the value must be a path to a ``.py``,
    ``.js`` or ``.mjs`` file, read at load time. In code, a program is
    passed as ``ScriptSource``.

    Args:
        value (str): the yaml ``script`` value.

    Raises:
        ValueError: the value is not a script path.
        FileNotFoundError: the referenced file does not exist.
    """
    if not _is_script_path(value):
        raise ValueError(
            "a config script must reference a .py/.js file "
            f"(e.g. script: guard.py), got {value!r}"
        )
    path = Path(value.strip())
    language: Language = "js" if path.suffix in (".js", ".mjs") else "python"
    return ScriptSource(
        path.read_text(), language=language, module=path.suffix == ".mjs"
    )


def _load_functions_source(value: str) -> str:
    """Read the Python file a ``functions`` entry references, as
    ``_load_script_source`` reads a script's.

    Args:
        value (str): the yaml ``functions`` value.

    Raises:
        ValueError: the value is not a path to a ``.py`` file.
        FileNotFoundError: the referenced file does not exist.
    """
    if "\n" in value or not value.strip().endswith(".py"):
        raise ValueError(
            "a config functions must reference a .py file "
            f"(e.g. functions: orders.py), got {value!r}"
        )
    return Path(value.strip()).read_text()


def _load_program(program: ProfilePolicy) -> ProfilePolicy:
    """Embed a path-form policy program as source.

    Args:
        program (ProfilePolicy): the program as validated; returned as
            is when it already carries source.
    """
    if not isinstance(program.script, str):
        return program
    return program.model_copy(
        update={"script": _load_script_source(program.script)}
    )


def _load_profile_policy(profile: SessionProfile) -> SessionProfile:
    """Embed a profile's path-form policy programs as source.

    Args:
        profile (SessionProfile): the profile as validated; returned
            as is when it states no policy.
    """
    if profile.policy is None:
        return profile
    loaded = {
        method: [_load_program(program) for program in programs]
        for method, programs in profile.policy.items()
    }
    return profile.model_copy(update={"policy": loaded})


def _absolutize_scripts(raw: dict[str, Any], base: Path) -> None:
    """Resolve relative script paths against the config file's dir.

    A path-form ``script`` in a config file means "next to the file"
    (the docker build-context model), never "wherever the server
    happens to run". Mutates the parsed mapping in place;
    in-memory dict configs are untouched by the loader.

    Args:
        raw (dict[str, Any]): the parsed config mapping.
        base (Path): directory containing the config file.
    """
    route = raw.get("route_policy")
    if isinstance(route, dict):
        _absolutize_script_key(route, base)
    machines = raw.get("machines")
    if isinstance(machines, dict):
        for block in machines.values():
            if isinstance(block, dict):
                _absolutize_code_ref(block, "runtime", base)
    tools = raw.get("tools")
    if isinstance(tools, dict):
        for block in tools.values():
            source = block.get("source") if isinstance(block, dict) else None
            if isinstance(source, dict):
                _absolutize_script_key(source, base)
                _absolutize_code_ref(source, "cli", base)
                _absolutize_spec(source, base)
    mounts = raw.get("mounts")
    if isinstance(mounts, dict):
        for block in mounts.values():
            if isinstance(block, dict):
                _absolutize_code_ref(block, "vfs", base)
    profiles = raw.get("profiles")
    if isinstance(profiles, dict):
        for block in profiles.values():
            # A profile's policy programs carry their scripts the way a
            # tool entry does, so each rebases the same way.
            policy = block.get("policy") if isinstance(block, dict) else None
            if isinstance(policy, dict):
                for programs in policy.values():
                    for program in (
                        programs if isinstance(programs, list) else ()
                    ):
                        if isinstance(program, dict):
                            _absolutize_script_key(program, base)


def _absolutize_script_key(entry: dict[str, Any], base: Path) -> None:
    """Rebase one mapping's relative ``script`` path, and a ``tools``
    entry's ``functions`` file, onto ``base``.

    Args:
        entry (dict[str, Any]): a ``tools`` entry, a profile ``policy``
            program or the ``route_policy`` block, mutated in place.
        base (Path): directory containing the config file.
    """
    script = entry.get("script")
    if (
        isinstance(script, str)
        and _is_script_path(script)
        and not Path(script.strip()).is_absolute()
    ):
        entry["script"] = str(base / script.strip())
    functions = entry.get("functions")
    if (
        isinstance(functions, str)
        and "\n" not in functions
        and not Path(functions.strip()).is_absolute()
    ):
        entry["functions"] = str(base / functions.strip())


def _absolutize_spec(entry: dict[str, Any], base: Path) -> None:
    """Resolve a relative OpenAPI spec beside the workspace file.

    Args:
        entry (dict[str, Any]): tool source, mutated in place.
        base (Path): directory containing the config file.
    """
    spec = entry.get("openapi")
    if (
        isinstance(spec, str)
        and not spec.startswith(("http://", "https://"))
        and not Path(spec).is_absolute()
    ):
        entry["openapi"] = str(base / spec)


def _absolutize_code_ref(entry: dict[str, Any], key: str, base: Path) -> None:
    """Rebase a path-form colon reference under ``key``.

    ``cli: ./tool.py:TREE``, ``vfs: ./wiki.py:WikiVFS`` and a
    machine's ``runtime: ./box.py:EchoBox`` all mean "next to the
    config file", the same build-context rule ``script:`` follows;
    without this the pointer reaches ``load_attr`` relative and resolves
    against the server process's cwd. A module dotpath (``pkg.mod:TREE``)
    is left alone: importlib resolves it, not the filesystem. The split
    matches ``load_attr``'s own test, so the two cannot disagree about
    what a path is.

    Args:
        entry (dict[str, Any]): a ``tools``, ``mounts`` or ``machines``
            mapping entry, mutated in place.
        key (str): the field holding the reference, ``cli``,
            ``vfs`` or ``runtime``.
        base (Path): directory containing the config file.
    """
    ref = entry.get(key)
    if isinstance(ref, str):
        entry[key] = _rebase_code_ref(ref, base)


def _rebase_code_ref(ref: str, base: Path) -> str:
    """``ref`` with a relative path-form source rebased onto ``base``.

    Anything that is not a relative path-form reference (a bare name, a
    module dotpath, an absolute path) comes back unchanged.

    Args:
        ref (str): a config value that may be a ``source:attr`` reference.
        base (Path): directory containing the config file.
    """
    if ":" not in ref:
        return ref
    source, attr = split_ref(ref)
    if not is_module_path(source):
        return ref
    if Path(source).is_absolute():
        return ref
    return f"{base / source}:{attr}"


def _build_machines(
    machines: dict[str, dict[str, Any]],
    secrets: dict[str, tuple[str, ...]],
) -> dict[str, MachineHandle | Runtime[Any]]:
    """Turn the ``machines:`` block into each machine: its handle, or
    the engine an engine provider runs.

    Args:
        machines (dict[str, dict[str, Any]]): each entry by name: its
            ``provider``, what it captures and how to reach it.
        secrets (dict[str, tuple[str, ...]]): per machine, the values
            its entry read from a secret, which a refusal of it masks.

    Raises:
        ValueError: an entry ``build_entry`` refuses.
    """
    out: dict[str, MachineHandle | Runtime[Any]] = {}
    for name, entry in machines.items():
        try:
            handle, runtime = build_entry(name, entry)
            out[name] = runtime if handle is None else handle
        except Exception as exc:
            # A check that quotes the value it refused would hand back a
            # secret the config read, and the create route answers this
            # message as its detail. The chain is cut for the same reason.
            masked = mask_values(str(exc), secrets.get(name, ()))
            if masked == str(exc):
                raise
            raise ValueError(masked) from None
    return out


def _cli_entry(name: str, block: ToolBlock) -> CLI:
    """Build a local CLI from a tool source.

    Args:
        name (str): the installed command name.
        block (ToolBlock): validated registration.
    """
    source = block.source
    if isinstance(source, str):
        raise ValueError("resolve tool connections before use")
    if "program" in source:
        return CLI(
            spec=CommandSpec(name=name),
            program=source["program"],
            machine=block.machine,
        )
    if "script" in source:
        return CLI(
            spec=CommandSpec(name=name),
            script=_load_script_source(source["script"]),
            machine=block.machine,
            runtime=block.runtime,
        )
    if "functions" in source:
        return functions_cli(_load_functions_source(source["functions"]))
    ref = source["cli"]
    resolved = cli_spec_for(ref)
    if resolved.machine != block.machine:
        raise ValueError(
            f"tools entry {name!r}: cli {ref!r} runs on "
            f"{resolved.machine!r}, not {block.machine!r}"
        )
    return resolved


def _tool_interfaces(name: str, block: ToolBlock) -> ResolvedToolInterfaces:
    shell = block.shell
    return ResolvedToolInterfaces(
        alias=shell if isinstance(shell, str) else name,
        shell=shell is not False,
        code_mode=block.interfaces.get(
            "code_mode", "program" not in block.source
        ),
        mcp=block.interfaces.get("mcp", "mcp" in block.source),
    )


def _registrations(
    blocks: Mapping[str, ToolBlock],
    built: Mapping[str, MCPSource | OpenAPISource],
) -> dict[str, ToolRegistration]:
    entries: dict[str, ToolRegistration] = {}
    for name, block in blocks.items():
        interfaces = _tool_interfaces(name, block)
        key = interfaces.alias
        source = block.source
        spec: CLI | StructuredSource
        if "mcp" in source or "openapi" in source:
            if name not in built:
                raise ValueError(
                    f"tools entry {name!r} needs discovery: "
                    "pass discovered=await discover_tools(config)"
                )
            spec = built[name]
        elif not isinstance(source, str) and "graphql" in source:
            spec = build_graphql_source(
                source["graphql"], block.config.get("schema_sdl")
            )
        else:
            spec = _cli_entry(key, block)
        if isinstance(spec, CLI) and spec.program is not None:
            interfaces = replace(
                interfaces, code_mode=block.interfaces.get("code_mode", False)
            )
        entries[name] = ToolRegistration(
            spec=spec, config=tool_settings(block), interfaces=interfaces
        )
    return entries


def expand_mounts(mounts: dict[str, Any]) -> dict[str, Any]:
    """Expand a machine mount shorthand for config validation and binding."""
    return {
        prefix: (
            {
                "vfs": VFSName.MACHINE.value,
                "config": {
                    "root": norm(prefix),
                    "machines": [block.removeprefix(MACHINE_MARK)],
                },
            }
            if isinstance(block, str) and block.startswith(MACHINE_MARK)
            else block
        )
        for prefix, block in mounts.items()
    }


def check_mount_machines(
    mounts: Mapping[str, "MountBlock"],
    machines: Mapping[str, dict[str, Any]] | None,
) -> None:
    """A machine mount names machines the document defines, wherever in
    it they sit; one without a ``machines:`` block gets its machines from
    the caller, which checks them when it binds.

    Args:
        mounts (Mapping[str, MountBlock]): the document's mounts, each
            ``"@<machine>"`` already a machine block.
        machines (Mapping[str, dict[str, Any]] | None): its machines.

    Raises:
        ValueError: a machine mount names a machine the document lacks.
    """
    if machines is None:
        return
    known = ", ".join(repr(m) for m in machines) or "none"
    for prefix, block in mounts.items():
        if block.vfs != VFSName.MACHINE.value:
            continue
        listed = block.config.get("machines")
        if listed is None:
            listed = ()
        if not isinstance(listed, (tuple, list)) or not all(
            isinstance(name, str) for name in listed
        ):
            raise ValueError(
                f"mount {prefix!r}: machines must be a list of machine names"
            )
        chosen = block.config.get("default_machine")
        if chosen is not None and not isinstance(chosen, str):
            raise ValueError(
                f"mount {prefix!r}: default_machine must be a machine name"
            )
        for name in [
            *listed,
            *([chosen] if chosen is not None else []),
        ]:
            if name not in machines:
                raise ValueError(
                    f"mount {prefix!r}: no machine {name!r} "
                    f"(machines: {known})"
                )


def _sandbox_names(machines: Mapping[str, dict[str, Any]]) -> set[str]:
    return {
        name
        for name, entry in machines.items()
        if entry.get("provider") not in (None, IN_PROCESS, HOST, REMOTE)
    }


def check_tools(tools: Mapping[str, ToolBlock], machines: Set[str]) -> None:
    """Reject colliding names and programs without a sandbox before discovery.

    Args:
        tools (Mapping[str, ToolBlock]): registrations by name.
        machines (Set[str]): machines that run their own programs.
    """
    names: set[str] = set()
    for name, block in tools.items():
        interfaces = _tool_interfaces(name, block)
        key = interfaces.alias
        check_source_name(name)
        if not key or any(ch.isspace() for ch in key) or key in names:
            raise ValueError(
                f"invalid or duplicate registration name: {key!r}"
            )
        names.add(key)
        check_interfaces(
            name,
            interfaces.shell,
            interfaces.code_mode,
            interfaces.mcp,
        )
        if "program" in block.source and block.machine not in machines:
            raise ValueError(
                f"program {name!r} requires a named sandbox machine"
            )
        if (
            stdio_command(block.source) is not None
            and block.machine not in machines
        ):
            raise ValueError(
                f"MCP server {name!r} requires a named sandbox machine"
            )


class WorkspaceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    # Only the SDK accepts declarations. The daemon publishes this model
    # as its request schema and accepts references to saved accounts.
    connections: SkipJsonSchema[dict[str, dict[str, Any]]] = Field(
        default_factory=dict, exclude=True, repr=False
    )
    _v_connections = field_validator("connections", mode="before")(
        check_connections
    )
    _connections: dict[str, Connection] = PrivateAttr(default_factory=dict)
    _mount_connections: dict[str, str] = PrivateAttr(default_factory=dict)
    mounts: dict[str, MountBlock]
    io: IOConfig = Field(default_factory=IOConfig)
    command_limits: dict[str, Limit] | None = None
    # What the RAM mounts store and what a command builds may hold
    # together; null runs uncapped. Unset = the Workspace default.
    max_memory: str | int | None = None
    max_body_bytes: str | int | None = None
    # The bytes each session's variables, functions and aliases may hold:
    # a size, 2MB by default, null for no cap.
    max_env: str | int | None = None
    # Where the workspace's connections may go: true for anywhere, false
    # for nowhere, or {allow: [hosts and ranges]}.
    network: bool | dict[str, list[str] | dict[str, str]] = True
    # The workspace's time when it starts, an ISO 8601 instant with an
    # offset (2026-03-02T09:00:00Z); unset is the host's time.
    system_time: str | None = None
    # Whose code mode a program's functions answer as: what a call
    # returns and how one that fails says so. Unset = codex.
    code_mode: CodeMode | None = None
    tools: dict[str, ToolBlock] | None = None
    # The machines commands run on, by name, in capture order: each a
    # provider, what it captures and how to reach it ({provider: docker,
    # container: tools, captures: ["@external"]}, {provider: in_process,
    # runtime: monty}). Unset = none: the workspace runs every
    # command itself.
    machines: dict[str, dict[str, Any]] | None = None
    # Per machine, the values `resolve_secrets` read into its entry,
    # which a refusal of it masks.
    _machine_secrets: dict[str, tuple[str, ...]] = PrivateAttr(
        default_factory=dict
    )
    # The route policy, a program the way a profile's policy names one:
    # {script: route.py, runtime: monty}. The script is embedded at load;
    # it prints {"kind": "route", "machine": ...} to place a line, or
    # nothing to leave each command on its first capturer.
    route_policy: ProfilePolicy | None = None
    # The permission documents: one profile per name. A profile is the whole
    # document a session runs under, so there is no workspace-wide
    # block; route_policy is the one program every session shares.
    profiles: dict[str, SessionProfile] | None = None
    # The profile a session gets when it names none; `default` when unset
    # and a profile of that name exists.
    profile: str | None = None
    # The one workspace-wide block a profile overrides, field by field:
    # whose processes a session sees and stops, and how many it holds.
    processes: ProcessPermissions | None = None
    mode: MountMode = MountMode.WRITE
    # The read policy a mount inherits when it declares none. There is
    # deliberately no workspace-level bound: `ttl:` exists only inside a
    # mount block, where it cannot be confused with `index: {ttl:}`.
    read: ReadPolicy | None = None
    # The write policy a mount inherits when it declares none.
    write: WritePolicy | None = None
    default_session_id: str | None = None
    workspace_id: str | None = None
    cache: (
        Annotated[
            Annotated[CacheConfig, Tag("ram")]
            | Annotated[RedisCacheConfig, Tag("redis")],
            Discriminator(
                lambda block: (
                    block.get("type")
                    if isinstance(block, dict)
                    else getattr(block, "type", None)
                )
            ),
        ]
        | None
    ) = None
    index: IndexBlock | None = None
    store: StoreBlock | None = None
    # The environment plane: one map, name -> entry. A bare string is
    # the literal short form; a mapping is an EnvVar, either a literal
    # with attrs or a managed pointer (`from`/`ref`/`key`/`fetch`).
    env: dict[str, str | EnvVar] | None = None
    # The source table: one map, instance name -> declaration, spelled
    # the way `mounts:` is. A managed env entry's `from` names an
    # instance here, or a source directly when the deployment has one
    # account of it and nothing to configure.
    secrets: dict[str, SecretSource] | None = None

    @model_validator(mode="after")
    def _v_tools(self) -> "WorkspaceConfig":
        check_tools(self.tools or {}, _sandbox_names(self.machines or {}))
        return self

    @field_validator("mounts", mode="before")
    @classmethod
    def _v_mounts(cls, v: Any) -> Any:
        return expand_mounts(v) if isinstance(v, dict) else v

    @field_validator("mode", mode="before")
    @classmethod
    def _v_mode(cls, v: Any) -> Any:
        return _coerce_mount_mode(v)

    @field_validator("read", mode="before")
    @classmethod
    def _v_read_default(cls, v: Any) -> ReadPolicy | None:
        if v is None:
            return v
        return coerce_read_policy(v)

    @field_validator("write", mode="before")
    @classmethod
    def _v_write_default(cls, v: Any) -> WritePolicy | None:
        if v is None:
            return v
        return coerce_write_policy(v)

    @field_validator("max_body_bytes", mode="before")
    @classmethod
    def _v_max_body_bytes(cls, v: Any) -> int | None:
        return v if v is None else parse_limit(v, "max_body_bytes")

    @field_validator("max_memory", mode="before")
    @classmethod
    def _v_max_memory(cls, v: Any) -> int | None:
        return v if v is None else parse_limit(v, "max_memory")

    @field_validator("max_env", mode="before")
    @classmethod
    def _v_max_env(cls, v: Any) -> int | None:
        return v if v is None else parse_limit(v, "max_env")

    @field_validator("network", mode="before")
    @classmethod
    def _v_network(cls, v: Any) -> NetworkSetting:
        layer = network_layer(v)
        NetworkRule(
            [layer] if layer is not None else [], False, network_routes(v)
        )
        return (
            bool(v)
            if isinstance(v, bool)
            else {
                key: dict(value) if key == "routes" else list(value)
                for key, value in v.items()
            }
        )

    @field_validator("system_time")
    @classmethod
    def _v_system_time(cls, v: str | None) -> str | None:
        if v is not None:
            parse_system_time(v)
        return v

    @model_validator(mode="after")
    def _v_profile(self) -> "WorkspaceConfig":
        # The workspace's default profile must be one it defines; the
        # loader's contract is a ValueError for a bad document.
        if self.profile is not None and self.profile not in (
            self.profiles or {}
        ):
            raise ValueError(f"unknown profile {self.profile!r}")
        return self

    @model_validator(mode="after")
    def _v_profile_mounts(self) -> "WorkspaceConfig":
        for name, doc in (self.profiles or {}).items():
            key = folder_mount_key(
                doc, [*self.mounts, BIN_PREFIX, DEV_PREFIX, HISTORY_PREFIX]
            )
            if key is not None:
                raise ValueError(
                    f"profile {name}: mounts key {key} is not a mount"
                )
        return self

    @model_validator(mode="after")
    def _v_mount_machines(self) -> "WorkspaceConfig":
        check_mount_machines(self.mounts, self.machines)
        return self

    @model_validator(mode="after")
    def _v_mount_sync(self) -> "WorkspaceConfig":
        self._check_sync_mounts()
        return self

    def _check_sync_mounts(self) -> None:
        synced = {}
        for prefix, block in self.mounts.items():
            if block.sync is None:
                continue
            if block.vfs != VFSName.SQL.value:
                raise ValueError(f"mount {prefix!r}: sync requires vfs: sql")
            validate_sync_storage(prefix, block.config)
            synced[prefix] = block.sync
        roots = validate_sync_prefixes(self.mounts, synced)
        modes = list(synced.values())
        for name, machine in (self.machines or {}).items():
            if machine.get("provider") not in (HOST, IN_PROCESS, REMOTE):
                validate_sync_machine(name, machine.get("mount_type"), modes)
        for name, profile in (self.profiles or {}).items():
            validate_sync_profile(name, profile, roots)

    def to_workspace_kwargs(
        self, discovered: Mapping[str, MCPSource | OpenAPISource] | None = None
    ) -> dict[str, Any]:
        """Produce kwargs ready to splat into ``Workspace(**kwargs)``.

        Synchronous, and must stay that way: this is the YAML loader, and
        :func:`mirage.vfs.registry.build_vfs` behind it is the
        one every embedder calls. A backend needing I/O hydrates lazily
        instead of moving that cost into construction; see
        ``build_vfs`` for the full rule. Deliberately diverges from
        the TypeScript ``configToWorkspaceArgs``, which is async.

        Args:
            discovered (Mapping[str, MCPSource | OpenAPISource] | None): the discovered
                MCP and OpenAPI sources from :func:`discover_tools`.

        Raises:
            ValueError: an MCP server or OpenAPI entry needs discovery.

        Returns:
            dict[str, Any]: VFS instances, cache config, and
                workspace-level settings, in the shape the
                ``Workspace`` constructor expects.
        """
        # Secret resolution can replace a mount's path or machine mount type.
        self._check_sync_mounts()
        if self.connections:
            raise ValueError("resolve workspace connections before use")
        mounts: dict[str, Mount] = {}
        peers: dict[str, Accessor] = {}
        default_read = resolve_read_spec(self.read, None)
        for prefix, block in self.mounts.items():
            if block.connection is not None or block.vfs is None:
                raise ValueError("resolve mount connections before use")
            prov = build_vfs(block.vfs, block.config)
            connection = self._mount_connections.get(prefix)
            if connection is not None:
                if connection in peers:
                    prov.accessor.join([peers[connection]])
                else:
                    peers[connection] = prov.accessor
            if block.sync is not None:
                validate_mounted_sync(prefix, prov)
            mode = block.mode if block.mode is not None else self.mode
            read = (
                default_read
                if block.read is None
                else resolve_read_spec(block.read, block.ttl)
            )
            mounts[prefix] = Mount(
                vfs=prov,
                mode=mode,
                command_limits=block.command_limits,
                read=read,
                write=(
                    block.write
                    if block.write is not None
                    else coerce_write_policy(self.write)
                ),
                vfs_ref=block.vfs,
                index=(
                    _build_index_config(block.index)
                    if block.index is not None
                    else None
                ),
                sync=block.sync,
            )
        kwargs: dict[str, Any] = {
            "mounts": mounts,
            "io": self.io,
            "command_limits": self.command_limits,
            "mode": self.mode,
            "read": default_read,
            "write": self.write,
            "session_id": self.default_session_id,
        }
        if self._connections:
            kwargs["connections"] = self._connections
        kwargs["max_body_bytes"] = self.max_body_bytes
        if "max_memory" in self.model_fields_set:
            kwargs["max_memory"] = self.max_memory
        if "max_env" in self.model_fields_set:
            kwargs["max_env"] = self.max_env
        if "network" in self.model_fields_set:
            kwargs["network"] = self.network
        if self.system_time is not None:
            kwargs["system_time"] = self.system_time
        if self.code_mode is not None:
            kwargs["code_mode"] = self.code_mode
        if self.cache is not None:
            kwargs["cache"] = self.cache.model_copy()
        if self.index is not None:
            kwargs["index"] = _build_index_config(self.index)
        if self.workspace_id is not None:
            kwargs["workspace_id"] = self.workspace_id
        if self.store is not None:
            kwargs["store"] = _build_state_store(self.store)
            kwargs["owns_store"] = True
        if self.machines is not None:
            kwargs["machines"] = _build_machines(
                self.machines, self._machine_secrets
            )
        if self.route_policy is not None:
            kwargs["route_policy"] = _load_program(self.route_policy)
        if self.profiles is not None:
            kwargs["profiles"] = {
                name: _load_profile_policy(profile)
                for name, profile in self.profiles.items()
            }
        if self.profile is not None:
            kwargs["profile"] = self.profile
        if self.processes is not None:
            kwargs["processes"] = self.processes
        # Passed through as-is: this method is sync, and env-plane
        # resolution is async at command time, so no fetching here.
        if self.env is not None:
            kwargs["env"] = self.env
        # Same reason: building a source reads its bootstrap pointers,
        # which the workspace does once, before its first fetch.
        if self.secrets is not None:
            kwargs["secrets"] = self.secrets

        if self.tools is not None:
            kwargs["tools"] = _registrations(
                {
                    name: block
                    for name, block in self.tools.items()
                    if not _machine_run(block)
                },
                discovered or {},
            )
        return kwargs

    def kernel_mounts(self) -> dict[str, tuple[MountBackend, str | None]]:
        """Declarative kernel mounts keyed by mount prefix.

        Mounts left on the default ``workspace`` backend are absent: they are
        served inside mirage's own filesystem and register nothing with the
        kernel.

        Returns:
            dict[str, tuple[MountBackend, str | None]]: prefix to
                (backend, mountpoint) for mounts that request one.
        """
        return {
            prefix: (block.backend, block.mountpoint)
            for prefix, block in self.mounts.items()
            if block.backend in KERNEL_BACKENDS
        }


def _build_index_config(block: RamIndexBlock | RedisIndexBlock) -> IndexConfig:
    if isinstance(block, RedisIndexBlock):
        return RedisIndexConfig(
            ttl=block.ttl,
            url=block.url,
            key_prefix=block.key_prefix,
        )
    return IndexConfig(ttl=block.ttl)


def _redis_state_store() -> Callable[..., WorkspaceStateStore]:
    store: Callable[..., WorkspaceStateStore] = optional_attr(
        "mirage.workspace.store.redis:RedisWorkspaceStateStore",
        "redis",
        "A redis store",
    )
    return store


def _build_store_group(
    block: RamStoreBlock | DiskStoreBlock | RedisStoreBlock | S3StoreBlock,
) -> WorkspaceStateStore:
    if isinstance(block, DiskStoreBlock):
        return DiskWorkspaceStateStore(root=block.root)
    if isinstance(block, RedisStoreBlock):
        return _redis_state_store()(url=block.url, key_prefix=block.key_prefix)
    if isinstance(block, S3StoreBlock):
        try:
            s3_store: Callable[[S3StoreBlock], WorkspaceStateStore] = (
                load_attr("mirage.workspace.store.s3:S3WorkspaceStateStore")
            )
        except ImportError as exc:
            raise ImportError(
                "An s3 store requires the 's3' extra. "
                "Install with: pip install mirage-ai[s3]"
            ) from exc
        return s3_store(block)
    return RAMWorkspaceStateStore()


def config_state_store(config: WorkspaceConfig) -> WorkspaceStateStore | None:
    """The store a config's ``store:`` block names; None when it names
    none.

    Args:
        config (WorkspaceConfig): the workspace config.
    """
    return None if config.store is None else _build_state_store(config.store)


def _build_state_store(block: StoreBlock) -> WorkspaceStateStore:
    namespace = (
        _build_store_group(block.namespace)
        if block.namespace is not None
        else None
    )
    logs = _build_store_group(block.logs) if block.logs is not None else None
    sessions = (
        _build_store_group(block.sessions)
        if block.sessions is not None
        else None
    )
    execution = (
        _build_store_group(block.execution)
        if block.execution is not None
        else None
    )
    if block.type == "redis":
        return _redis_state_store()(
            url=block.url,
            key_prefix=block.key_prefix,
            root=block.root,
            namespace=namespace,
            logs=logs,
            sessions=sessions,
            execution=execution,
        )
    if block.type == "disk":
        return DiskWorkspaceStateStore(
            root=block.root,
            namespace=namespace,
            logs=logs,
            sessions=sessions,
            execution=execution,
        )
    return RAMWorkspaceStateStore(
        namespace=namespace,
        logs=logs,
        sessions=sessions,
        execution=execution,
    )


def _bind_mounts(
    blocks: Mapping[str, MountBlock], connections: Mapping[str, Connection]
) -> dict[str, MountBlock]:
    bound = {}
    for prefix, block in blocks.items():
        if block.connection is None:
            bound[prefix] = block
        else:
            mount = bind_mount(
                block.connection, connections, block.vfs, block.config
            )
            bound[prefix] = block.model_copy(
                update={**mount, "connection": None}
            )
    return bound


def _bind_tools(
    blocks: Mapping[str, ToolBlock],
    connections: Mapping[str, Connection] | None,
) -> dict[str, ToolBlock]:
    bound = {}
    for key, block in blocks.items():
        if block.connection is None:
            bound[key] = block
        else:
            tool = bind_tool(
                block.connection, connections, block.source, block.config
            )
            bound[key] = block.model_copy(update={**tool, "connection": None})
    return bound


async def resolve_secrets(
    config: "WorkspaceConfig",
    *,
    connections: Mapping[str, Connection] | None = None,
) -> "WorkspaceConfig":
    """A config with every mount, CLI and machine pointer replaced by its secret.

    The async half of the YAML loader, and the reason
    :meth:`WorkspaceConfig.to_workspace_kwargs` can stay sync: a
    `{from, ref, key}` in `connections.*`, `mounts.*.config`, `tools.*.config` or a
    `machines` entry is fetched here, so `build_vfs` and `build_entry`
    receive the credential itself and no VFS config, engine, machine,
    client or
    backend learns that this plane exists. Mirrors
    the TypeScript `configToWorkspaceArgs`, which does the same thing
    inline because it is async already.

    A `secrets:` block is not required: `fetch_secret` builds an
    undeclared builtin source from ambient defaults, so
    `{from: env, key: TOKEN}` resolves with no block at all and the
    walk runs either way. A config holding no pointer does no I/O.

    Args:
        config (WorkspaceConfig): the validated config.
        connections (Mapping[str, Connection] | None): host credentials by name.

    Returns:
        WorkspaceConfig: the same config, pointers resolved.

    Raises:
        SecretsError: a source could not answer, or answered without
            the wanted field.
    """
    configs = list(config.connections.values())
    configs += [block.config for block in config.mounts.values()]
    configs += [
        block.config if block.connection is not None else tool_settings(block)
        for block in (config.tools or {}).values()
    ]
    configs += list((config.machines or {}).values())
    sources = await resolve_sources_for(config.secrets, configs)
    accounts = await resolve_connections(
        config.connections, connections, sources
    )
    tools = _bind_tools(config.tools or {}, accounts)
    mounts = _bind_mounts(config.mounts, accounts)
    mounts = {
        prefix: block.model_copy(
            update={
                "config": await resolve_config_secrets(
                    block.config, sources, f"mounts.{prefix}.config"
                )
            }
        )
        for prefix, block in mounts.items()
    }
    update: dict[str, Any] = {"mounts": mounts, "connections": {}}
    if config.tools is not None:
        update["tools"] = {
            name: await tool.resolved(name, sources)
            for name, tool in tools.items()
        }
    held: dict[str, tuple[str, ...]] = {}
    if config.machines is not None:
        machines: dict[str, dict[str, Any]] = {}
        for name, raw in config.machines.items():
            read = await resolve_config_secrets(
                raw, sources, f"machines.{name}"
            )
            machines[name] = read
            held[name] = tuple(fetched_values(raw, read))
        update["machines"] = machines
    resolved = config.model_copy(update=update)
    if accounts:
        resolved._connections = accounts
        resolved._mount_connections = {
            prefix: block.connection
            for prefix, block in config.mounts.items()
            if block.connection is not None
        }
    if any(held.values()):
        resolved._machine_secrets = held
    return resolved


async def discover_tools(
    config: "WorkspaceConfig",
) -> dict[str, MCPSource | OpenAPISource]:
    """Discover MCP tools and parse OpenAPI specifications.

    Call after :func:`resolve_secrets`. Network access honors the workspace
    and caller rules. An OpenAPI spec given as a path is read from disk.
    Mirrors the TypeScript ``configToWorkspaceArgs``.

    Args:
        config (WorkspaceConfig): a config whose pointers are resolved.

    An MCP server a machine runs is left out: the workspace lists it on
    its own machine (:func:`machine_tools`).

    Raises:
        ValidationError: a source has invalid settings.
        MCPToolsError: a server could not be listed.
        OpenAPISpecError: a spec could not be read or parsed.
    """
    tools = {
        name: block
        for name, block in (config.tools or {}).items()
        if not _machine_run(block)
    }
    return await _discover(tools, config.network, {})


def machine_tools(config: "WorkspaceConfig") -> dict[str, ToolBlock]:
    """The ``tools`` entries whose MCP server a machine runs, which
    ``to_workspace_kwargs`` leaves out: the workspace's ``add_tools`` lists
    them once it holds its machines, so a server reaches the machine the
    workspace records (an e2b sandbox it remembers). Mirrors the
    TypeScript ``machineTools``.

    Args:
        config (WorkspaceConfig): a config whose pointers are resolved.
    """
    return {
        name: block
        for name, block in (config.tools or {}).items()
        if _machine_run(block)
    }


async def build_tool_entries(
    tools: Mapping[str, Any],
    *,
    machines: Mapping[str, MachineHandle],
    secrets: Mapping[str, SecretSource],
    network: NetworkSetting,
    connections: Mapping[str, Connection] | None = None,
    admit: Callable[[str, MCPConfig], Awaitable[None]] | None = None,
) -> dict[str, ToolRegistration]:
    """Build a live workspace's tools using the YAML registration rules.

    Args:
        tools (Mapping[str, Any]): tool blocks keyed by registration name.
        machines (Mapping[str, MachineHandle]): the machines that run
            their own programs, by name.
        secrets (Mapping[str, SecretSource]): workspace secret declarations.
        network (NetworkSetting): workspace discovery restrictions.
        connections (Mapping[str, Connection] | None): host credentials by name.
        admit (Callable[[str, MCPConfig], Awaitable[None]] | None): judges
            each MCP server, by its entry (``tools.<key>``) and the config
            it starts with, right before it starts; None judges none.
    """
    blocks = TypeAdapter(
        dict[str, ToolBlock], config=ConfigDict(hide_input_in_errors=True)
    ).validate_python(tools)
    if not blocks:
        raise ValueError("tools must be a nonempty mapping")
    check_tools(blocks, machines.keys())
    blocks = _bind_tools(blocks, connections)
    sources = await resolve_sources_for(
        secrets, [tool_settings(block) for block in blocks.values()]
    )
    resolved = {
        name: await block.resolved(name, sources)
        for name, block in blocks.items()
    }
    return _registrations(
        resolved, await _discover(resolved, network, machines, admit)
    )


async def _discover(
    tools: Mapping[str, ToolBlock],
    network: NetworkSetting,
    machines: Mapping[str, MachineHandle],
    admit: Callable[[str, MCPConfig], Awaitable[None]] | None = None,
) -> dict[str, MCPSource | OpenAPISource]:
    blocks = {
        name: block
        for name, block in tools.items()
        if "mcp" in block.source or "openapi" in block.source
    }
    if not blocks:
        return {}
    rule = narrowed(network_bound(), network)
    built: dict[str, MCPSource | OpenAPISource] = {}
    for name, block in blocks.items():
        try:
            built[name] = await run_with_network(
                rule, _discover_source(name, block, machines, admit)
            )
        except (MCPToolsError, OpenAPISpecError) as error:
            raise _named(name, error) from error
    return built


def _named(
    name: str, error: MCPToolsError | OpenAPISpecError
) -> MCPToolsError | OpenAPISpecError:
    """The same error, its message led by the tool entry it is about, so
    a workspace with several sources says which one failed.

    Args:
        name (str): the entry's name under ``tools``.
        error (MCPToolsError | OpenAPISpecError): what building it raised.
    """
    return type(error)(f"tools.{name}: {error}")


async def _discover_source(
    name: str,
    block: ToolBlock,
    machines: Mapping[str, MachineHandle],
    admit: Callable[[str, MCPConfig], Awaitable[None]] | None = None,
) -> MCPSource | OpenAPISource:
    config = tool_settings(block)
    if "mcp" in block.source:
        server = MCPConfig.model_validate(config)
        if admit is not None:
            await admit(f"tools.{name}", server)
        return await mcp.mcp_source(server, machines.get(block.machine))
    spec = config["spec"]
    if spec.startswith(("http://", "https://")):
        return await openapi.discover_source(config, shell=bool(block.shell))
    try:
        async with aiofiles.open(spec, encoding="utf-8") as file:
            text = await file.read()
    except OSError as error:
        raise OpenAPISpecError(f"cannot read the spec: {error}") from error
    return await openapi.discover_source(
        config, load_document(text), shell=bool(block.shell)
    )


def load_config(
    source: str | Path | dict[str, Any], env: dict[str, str] | None = None
) -> WorkspaceConfig:
    """Load a workspace config from a YAML / JSON file or a raw dict.

    Performs ``${VAR}`` env interpolation before validation. If any
    referenced variable is missing, raises with the full list of
    missing names rather than failing lazily on first use.

    Args:
        source (str | Path | dict): path to a YAML / JSON file, or
            an already-parsed dict.
        env (dict[str, str] | None): environment mapping to read for
            interpolation. Defaults to ``os.environ``.

    Returns:
        WorkspaceConfig: validated config object.
    """
    base: Path | None = None
    if isinstance(source, (str, Path)):
        raw = parse_yaml(Path(source).read_text(encoding="utf-8"))
        base = Path(source).resolve().parent
    else:
        raw = dict(source)
    if not isinstance(raw, dict):
        raise ValueError(
            f"config source must be a mapping, got {type(raw).__name__}"
        )
    use_env = env if env is not None else dict(os.environ)
    interpolated = _interpolate_env(raw, use_env)
    if base is not None:
        _absolutize_scripts(interpolated, base)
    return WorkspaceConfig.model_validate(interpolated)


def load_policy_file(
    path: str | Path, env: dict[str, str] | None = None
) -> ProfileScripts:
    """Load a server's policy file: a profile's ``policy`` block, a
    mapping of method to programs, plus ``pre_workspace``, which a
    server asks before it builds a workspace. A relative ``script``
    path is read next to the file, after ``${VAR}`` interpolation.

    Args:
        path (str | Path): the YAML or JSON file.
        env (dict[str, str] | None): environment mapping to read for
            interpolation. Defaults to ``os.environ``.

    Raises:
        ValueError: the file is not a mapping of method to programs.
        FileNotFoundError: the file or a script it names is missing.
    """
    source = Path(path)
    raw = _interpolate_env(
        parse_yaml(source.read_text(encoding="utf-8")),
        env if env is not None else dict(os.environ),
    )
    methods = (*METHODS, "pre_workspace")
    if not isinstance(raw, dict):
        raise ValueError(
            f"{source}: a policy file is a mapping of method to programs"
        )
    unknown = sorted(str(key) for key in raw if key not in methods)
    if unknown:
        raise ValueError(
            f"{source}: names {', '.join(unknown)}; a program answers at "
            f"{', '.join(methods)}"
        )
    scripts: dict[str, tuple[ProfileScript, ...]] = {}
    for method, programs in raw.items():
        if not isinstance(programs, list):
            raise ValueError(f"{source}: {method} is a list of programs")
        loaded = []
        for program in programs:
            if isinstance(program, dict):
                _absolutize_script_key(program, source.resolve().parent)
            loaded.append(
                compile_program(
                    _load_program(parse_program(program)),
                    source.name,
                )
            )
        scripts[method] = tuple(loaded)
    return scripts
