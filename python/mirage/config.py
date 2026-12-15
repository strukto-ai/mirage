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

import os
import re
from collections.abc import Callable, Mapping
from dataclasses import replace
from pathlib import Path
from typing import Annotated, Any, Literal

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
    field_serializer,
    field_validator,
    model_validator,
)

from mirage.cache.file.config import CacheConfig, RedisCacheConfig
from mirage.cache.index.config import IndexConfig, RedisIndexConfig
from mirage.commands.cli import mcp, openapi
from mirage.commands.cli.constants import SOURCE_CLIS
from mirage.commands.cli.functions.build import functions_cli
from mirage.commands.cli.mcp.constants import NAME as MCP_CLI
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.openapi.constants import NAME as OPENAPI_CLI
from mirage.commands.cli.specs import cli_spec_for
from mirage.commands.cli.types import CLI, placement_error
from mirage.commands.spec.types import CommandSpec
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.spec import load_document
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
from mirage.rs.document import validate_document
from mirage.runtime.base import Runtime
from mirage.runtime.constants import HOST, IN_PROCESS, REMOTE
from mirage.runtime.table import build_entry
from mirage.runtime.types import CodeMode, Language, ScriptSource
from mirage.secrets.config import EnvVar, SecretSource
from mirage.secrets.sources import (
    config_holds_pointer,
    fetched_values,
    resolve_config_secrets,
    resolve_sources_for,
)
from mirage.secrets.summary import mask_values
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
from mirage.workspace.cli.types import CLIEntry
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


class MCPServerBlock(BaseModel):
    """An upstream MCP server and its optional virtual command name."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    url: str
    auth: dict[str, Any] | None = None
    flags: StrictBool = True
    cli: str | None = None
    code_mode: StrictBool = True
    mcp: StrictBool = True

    def connection(self) -> dict[str, Any]:
        """Only the settings used to contact the upstream server."""
        return self.model_dump(
            include={"url", "auth", "flags"}, exclude_none=True
        )


class CLIBlock(BaseModel):
    """One ``clis:`` entry: install a named CLI with its own config.

    The section key is the installed head word. Exactly one handler
    source: ``cli`` names a registered spec tree; ``script`` references
    a program file whose content is embedded at load (the docker
    build-context model); ``functions`` references a Python file, read
    the same way, whose functions are the subcommands. ``machine``,
    required, is the machine it runs
    on: ``in_process``, the only one for a ``cli`` entry, or for a
    script also ``host``; ``runtime`` names the runtime that runs a
    script there, else the first speaking its language.
    ``config`` validates through the spec's
    ``config_model`` at install time. Set ``code_mode`` to false to
    omit this CLI's functions from programs while keeping the command
    available in the shell. Set ``mcp`` to true to offer its operations
    as individual MCP tools.
    """

    model_config = ConfigDict(extra="forbid")

    cli: str | None = None
    script: str | None = None
    functions: str | None = None
    machine: str
    runtime: str | None = None
    code_mode: StrictBool = True
    mcp: StrictBool = False
    config: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _v_handler(self) -> "CLIBlock":
        given = (self.cli, self.script, self.functions)
        if sum(value is not None for value in given) != 1:
            raise ValueError(
                "a clis entry takes exactly one of cli, script or functions"
            )
        refused = placement_error(
            self.machine, self.runtime, self.script is not None
        )
        if refused is not None:
            raise ValueError(refused)
        # A pointer may only fill a config that a model validates,
        # because the model is what a snapshot redacts by. A script's
        # config is opaque: nothing declares which key is a credential,
        # so the snapshot captures it verbatim, and a pointer resolved
        # into it would be written out as the value it fetched. The
        # block refuses rather than the dump, so every loader that reads
        # a config inherits the rule.
        if self.script is not None and config_holds_pointer(self.config):
            raise ValueError(
                "a script's config is opaque and a pointer in it would be "
                "written into every snapshot; read the credential from a "
                "managed env var instead"
            )
        return self


class MountBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    vfs: str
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
    clis = raw.get("clis")
    if isinstance(clis, dict):
        for block in clis.values():
            if isinstance(block, dict):
                _absolutize_script_key(block, base)
                _absolutize_code_ref(block, "cli", base)
                _absolutize_spec(block, base)
    mounts = raw.get("mounts")
    if isinstance(mounts, dict):
        for block in mounts.values():
            if isinstance(block, dict):
                _absolutize_code_ref(block, "vfs", base)
    profiles = raw.get("profiles")
    if isinstance(profiles, dict):
        for block in profiles.values():
            # A profile's policy programs carry their scripts the way a
            # clis entry does, so each rebases the same way.
            policy = block.get("policy") if isinstance(block, dict) else None
            if isinstance(policy, dict):
                for programs in policy.values():
                    for program in (
                        programs if isinstance(programs, list) else ()
                    ):
                        if isinstance(program, dict):
                            _absolutize_script_key(program, base)


def _absolutize_script_key(entry: dict[str, Any], base: Path) -> None:
    """Rebase one mapping's relative ``script`` path, and a ``clis``
    entry's ``functions`` file, onto ``base``.

    Args:
        entry (dict[str, Any]): a ``clis`` entry, a profile ``policy``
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
    """Rebase a ``cli: openapi`` entry's relative spec path onto ``base``.

    Args:
        entry (dict[str, Any]): a ``clis`` entry, mutated in place.
        base (Path): directory containing the config file.
    """
    config = entry.get("config")
    if entry.get("cli") != OPENAPI_CLI or not isinstance(config, dict):
        return
    spec = config.get("spec")
    if (
        isinstance(spec, str)
        and not spec.startswith(("http://", "https://"))
        and not Path(spec).is_absolute()
    ):
        config["spec"] = str(base / spec)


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
        entry (dict[str, Any]): a ``clis``, ``mounts`` or ``machines``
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


def _cli_entry(name: str, block: CLIBlock) -> str | CLI:
    """Resolve one ``clis:`` entry to a spec key or synthesized spec.

    A ``cli`` entry naming a registered CLI stays that name for the
    workspace to resolve; a ``source:ATTR`` reference becomes the CLI it
    loads, so its file runs once. Either is first checked to run on the
    entry's machine. A ``script`` entry becomes a single-node CLI carrying
    the embedded source, so the install is self-contained (the docker
    build-context model), and a ``functions`` entry the CLI its file's
    functions make.

    Args:
        name (str): the section key, the installed head word.
        block (CLIBlock): the validated entry.
    """
    if block.script is not None:
        return CLI(
            spec=CommandSpec(name=name),
            script=_load_script_source(block.script),
            machine=block.machine,
            runtime=block.runtime,
        )
    if block.functions is not None:
        return functions_cli(_load_functions_source(block.functions))
    if block.cli is None:
        raise ValueError(f"clis entry {name!r} takes cli, script or functions")
    resolved = cli_spec_for(block.cli)
    if resolved.machine != block.machine:
        raise ValueError(
            f"clis entry {name!r}: cli {block.cli!r} runs on "
            f"{resolved.machine!r}, not {block.machine!r}"
        )
    return resolved if ":" in block.cli else block.cli


def _build_cli_entries(
    blocks: Mapping[str, CLIBlock],
    built: Mapping[str, CLI | MCPSource],
) -> dict[str, CLIEntry]:
    missing = [
        name
        for name, block in blocks.items()
        if block.cli in SOURCE_CLIS and name not in built
    ]
    if missing:
        raise ValueError(
            f"clis entries {missing!r} are built from their server or "
            "spec: pass source_clis=await build_source_clis(config)"
        )
    entries: dict[str, CLIEntry] = {}
    for name, block in blocks.items():
        spec = (
            built[name]
            if block.cli in SOURCE_CLIS
            else _cli_entry(name, block)
        )
        if isinstance(spec, MCPSource):
            raise ValueError(f"expected a CLI for {name!r}")
        config = dict(block.config)
        if block.mcp:
            entries[name] = (spec, config, block.code_mode, True)
        elif not block.code_mode:
            entries[name] = (spec, config, False)
        else:
            entries[name] = (spec, config)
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


class WorkspaceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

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
    # Installed CLIs, fully separate from mounts: key = installed head
    # word, value names a registered CLI plus its own config.
    clis: dict[str, CLIBlock] | None = None
    mcp_servers: dict[str, MCPServerBlock] | None = None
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
    def _v_mcp_servers(self) -> "WorkspaceConfig":
        names = set(self.clis or {})
        for name, server in (self.mcp_servers or {}).items():
            key = name if server.cli is None else server.cli
            if not key or any(ch.isspace() for ch in key) or key in names:
                raise ValueError(
                    f"invalid or duplicate registration name: {key!r}"
                )
            names.add(key)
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
        self, source_clis: Mapping[str, CLI | MCPSource] | None = None
    ) -> dict[str, Any]:
        """Produce kwargs ready to splat into ``Workspace(**kwargs)``.

        Synchronous, and must stay that way: this is the YAML loader, and
        :func:`mirage.vfs.registry.build_vfs` behind it is the
        one every embedder calls. A backend needing I/O hydrates lazily
        instead of moving that cost into construction; see
        ``build_vfs`` for the full rule. Deliberately diverges from
        the TypeScript ``configToWorkspaceArgs``, which is async.

        Args:
            source_clis (Mapping[str, CLI | MCPSource] | None): the discovered
                servers and generated CLIs from :func:`build_source_clis`.

        Raises:
            ValueError: an MCP server or OpenAPI entry needs discovery.

        Returns:
            dict[str, Any]: VFS instances, cache config, and
                workspace-level settings, in the shape the
                ``Workspace`` constructor expects.
        """
        # Secret resolution can replace a mount's path or machine mount type.
        self._check_sync_mounts()
        mounts: dict[str, Mount] = {}
        default_read = resolve_read_spec(self.read, None)
        for prefix, block in self.mounts.items():
            prov = build_vfs(block.vfs, block.config)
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

        if self.clis is not None or self.mcp_servers:
            built = source_clis or {}
            entries = _build_cli_entries(self.clis or {}, built)
            for name, server in (self.mcp_servers or {}).items():
                key = name if server.cli is None else server.cli
                if key not in built:
                    raise ValueError(
                        f"mcp_servers entry {name!r} needs discovery: "
                        "pass source_clis=await build_source_clis(config)"
                    )
                entries[key] = (
                    built[key],
                    server.connection(),
                    server.code_mode,
                    server.mcp,
                )
            kwargs["clis"] = entries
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


async def resolve_secrets(config: "WorkspaceConfig") -> "WorkspaceConfig":
    """A config with every mount, CLI and machine pointer replaced by its secret.

    The async half of the YAML loader, and the reason
    :meth:`WorkspaceConfig.to_workspace_kwargs` can stay sync: a
    `{from, ref, key}` in `mounts.*.config`, `clis.*.config` or a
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

    Returns:
        WorkspaceConfig: the same config, pointers resolved.

    Raises:
        SecretsError: a source could not answer, or answered without
            the wanted field.
    """
    configs = [block.config for block in config.mounts.values()]
    configs += [block.config for block in (config.clis or {}).values()]
    configs += [
        block.connection() for block in (config.mcp_servers or {}).values()
    ]
    configs += list((config.machines or {}).values())
    sources = await resolve_sources_for(config.secrets, configs)
    mounts = {
        prefix: block.model_copy(
            update={
                "config": await resolve_config_secrets(
                    block.config, sources, f"mounts.{prefix}.config"
                )
            }
        )
        for prefix, block in config.mounts.items()
    }
    update: dict[str, Any] = {"mounts": mounts}
    if config.clis is not None:
        update["clis"] = {
            name: block.model_copy(
                update={
                    "config": await resolve_config_secrets(
                        block.config, sources, f"clis.{name}.config"
                    )
                }
            )
            for name, block in config.clis.items()
        }
    if config.mcp_servers is not None:
        update["mcp_servers"] = {
            name: block.model_copy(
                update=await resolve_config_secrets(
                    block.connection(), sources, f"mcp_servers.{name}"
                )
            )
            for name, block in config.mcp_servers.items()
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
    if any(held.values()):
        resolved._machine_secrets = held
    return resolved


async def build_source_clis(
    config: "WorkspaceConfig",
) -> dict[str, CLI | MCPSource]:
    """Discover native MCP tools and build any requested command trees.

    Call after :func:`resolve_secrets`. Network access honors the workspace
    and caller rules. An OpenAPI spec given as a path is read from disk.
    Mirrors the TypeScript ``configToWorkspaceArgs``.

    Args:
        config (WorkspaceConfig): a config whose pointers are resolved.

    Raises:
        ValidationError: an entry's config is not its CLI's config.
        MCPToolsError: a server could not be listed, its network refused
            it, or its tools cannot be made into a CLI.
        OpenAPISpecError: a spec could not be read, its network refused
            it, or it cannot be made into a CLI.
    """
    blocks = {
        name: block
        for name, block in (config.clis or {}).items()
        if block.cli in SOURCE_CLIS
    }
    if not blocks and not config.mcp_servers:
        return {}
    rule = narrowed(network_bound(), config.network)
    built: dict[str, CLI | MCPSource] = {
        name: await run_with_network(rule, _source_cli(block))
        for name, block in blocks.items()
    }
    for name, server in (config.mcp_servers or {}).items():
        source = await run_with_network(
            rule, mcp.mcp_source(server.connection())
        )
        if server.cli is None:
            built[name] = source
        else:
            built[server.cli] = mcp.build_cli(replace(source, server=name))
    return built


async def _source_cli(block: CLIBlock) -> CLI:
    if block.cli == MCP_CLI:
        return await mcp.mcp_cli(block.config)
    spec = block.config.get("spec")
    if not isinstance(spec, str) or spec.startswith(("http://", "https://")):
        return await openapi.openapi_cli(block.config)
    try:
        async with aiofiles.open(spec, encoding="utf-8") as file:
            text = await file.read()
    except OSError as error:
        raise OpenAPISpecError(f"cannot read the spec: {error}") from error
    return await openapi.openapi_cli(block.config, load_document(text))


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
