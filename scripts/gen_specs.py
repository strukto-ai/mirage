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
import json
import logging
import os
import pkgutil
import sys
import tempfile
from collections.abc import Sequence
from dataclasses import MISSING, Field, asdict, fields
from enum import Enum
from pathlib import Path
from typing import Any, Literal, get_args, get_origin

from pydantic import BaseModel

import mirage.commands.builtin
from mirage.commands.builtin.generic_bind.factory import declared_facts
from mirage.commands.cli.commander import CommanderCommand
from mirage.commands.cli.specs import BUILTIN_CLI_SPECS, cli_spec_for
from mirage.commands.config import Command
from mirage.commands.spec import SPECS
from mirage.commands.spec.shell import SHELL_SPECS
from mirage.commands.spec.synopsis import SHELL_SYNOPSES, SYNOPSES
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.core.api.config import HTTPAuth
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.mcp.config import MCPAuth, MCPConfig
from mirage.core.openapi.config import OpenAPIConfig
from mirage.server.app import build_app
from mirage.types import LineFacts
from mirage.vfs.base import BaseVFS
from mirage.vfs.registry import REGISTRY, resolve_class
from mirage.workspace.lookup import line_facts

logger = logging.getLogger(__name__)

ROOT = Path(__file__).resolve().parent.parent
OUT = (
    Path(os.environ.get("MIRAGE_SPEC_DIR", ROOT / ".cache" / "spec"))
    / "python"
    / "general"
)
VFS_COMMANDS = OUT.parent / "vfs_commands"
FACT_LINES = ROOT / "scripts" / "parity" / "fact_lines.json"
FACT_CWD = "/home"

# The functions a backend may define, as BaseVFS declares them. Which ones
# a class overrides decides what its mount and its commands can do.
VFS_FUNCTIONS = (
    "readdir",
    "read",
    "stat",
    "exists",
    "first_lines",
    "last_lines",
    "line_count",
    "checksum",
    "follow",
    "read_tree",
    "batch_read",
    "write",
    "append",
    "pwrite",
    "create",
    "mkdir",
    "unlink",
    "rmdir",
    "rm_r",
    "rename",
    "copy",
    "copy_from",
    "dir_copy",
    "truncate",
    "setattr",
    "search",
    "search_many",
    "files_containing",
    "lines_containing",
    "before_full_walk",
    "is_mounted",
)


def _walk_pkg(pkg: Any) -> list[str]:
    """Import every builtin command module, reporting the ones that failed.

    A module that will not import registers nothing, so its mounts
    silently vanish from the dump. That reads as a legitimate deletion in
    the committed spec rather than as the under-provisioned environment it
    actually is, so the caller turns any failure into a hard error.

    Args:
        pkg (Any): the package to walk.
    """
    failed: list[str] = []
    for _finder, name, _ispkg in pkgutil.walk_packages(
        pkg.__path__, pkg.__name__ + "."
    ):
        try:
            importlib.import_module(name)
        except ImportError as e:
            logger.debug("skip %s: %s", name, e)
            failed.append(f"{name}: {e}")
    return failed


def _collect_registrations() -> dict[str, list[Command]]:
    out: dict[str, list[Command]] = {}
    seen: set[int] = set()
    for mod_name, mod in list(sys.modules.items()):
        if mod is None or not mod_name.startswith("mirage.commands."):
            continue
        candidates = list(vars(mod).values())
        for name, commands in vars(mod).items():
            if name.endswith("COMMANDS") and isinstance(commands, Sequence):
                candidates.extend(commands)
        for attr in candidates:
            if id(attr) in seen:
                continue
            seen.add(id(attr))
            rcs = (
                [attr]
                if isinstance(attr, Command)
                else getattr(attr, "_registered_commands", None)
            )
            if not rcs:
                continue
            for rc in rcs:
                out.setdefault(rc.name, []).append(rc)
    return out


def _by_vfs(rcs: list[Command]) -> dict[str, Any]:
    """Per-registration metadata, keyed by VFS.

    The union flags below cannot say *which* VFS carries an aggregate,
    the write flag or a filetype, so dropping one backend's aggregate
    while another keeps it leaves every union unchanged. Key the same
    facts by VFS so the parity check sees that difference.

    Args:
        rcs (list[Command]): every registration for one command.
    """
    out: dict[str, Any] = {}
    for rc in rcs:
        entry = out.setdefault(
            rc.vfs if rc.vfs is not None else "",
            {
                "has_aggregate": False,
                "has_write": False,
                "filetypes": set(),
            },
        )
        entry["has_aggregate"] |= rc.aggregate is not None
        entry["has_write"] |= bool(rc.write)
        if rc.filetype is not None:
            entry["filetypes"].add(rc.filetype)
    return out


def _meta_for(rcs: list[Command]) -> dict[str, Any]:
    vfs_names = sorted({rc.vfs for rc in rcs if rc.vfs is not None})
    filetypes = sorted({rc.filetype for rc in rcs if rc.filetype is not None})
    return {
        "has_aggregate": any(rc.aggregate is not None for rc in rcs),
        "has_write": any(rc.write for rc in rcs),
        "vfs_names": vfs_names,
        "filetypes": filetypes,
        "by_vfs": _by_vfs(rcs),
    }


def _default(o: object) -> object:
    if isinstance(o, (set, frozenset)):
        return sorted(o)
    if isinstance(o, Enum):
        return o.value
    raise TypeError(f"unserializable: {type(o)}")


def _default_of(f: "Field[Any]") -> Any:
    if f.default_factory is not MISSING:
        return f.default_factory()
    return f.default


def _prune(payload: dict[str, Any], cls: type) -> dict[str, Any]:
    """``payload`` without the fields ``cls`` would have defaulted anyway.

    A spec dump is a cross-language contract, and restating every
    default in all 93 files buries the handful of facts each command
    actually declares. The defaults come from the dataclass rather than
    a second table, so a field added to a spec type cannot fall out of
    step with this. ``type`` survives even at its default, because what
    a token *is* is the first thing a reader looks for.

    The typescript side prunes against a default-constructed instance
    for the same reason; the two must drop exactly the same keys or the
    parity gate reports every command.

    Args:
        payload (dict[str, Any]): one ``asdict`` level, every key
            present.
        cls (type): the dataclass the payload came from.
    """
    kept: dict[str, Any] = {}
    for f in fields(cls):
        value = payload[f.name]
        if f.name != "type" and value == _default_of(f):
            continue
        kept[f.name] = value
    return kept


def _spec_payload(spec: CommandSpec) -> dict[str, Any]:
    payload = _prune(asdict(spec), type(spec))
    if "arguments" in payload:
        # Parsing and help partition options from positionals. Keep the
        # order within each partition while comparing the shared grammar.
        payload["arguments"] = [
            _prune(argument, Argument)
            for argument in sorted(
                payload["arguments"],
                key=lambda arg: not arg["names"][0].startswith("-"),
            )
        ]
    if "subcommands" in payload:
        payload["subcommands"] = [
            _spec_payload(child) for child in spec.subcommands
        ]
    if isinstance(spec, CommanderCommand):
        if "topics" in payload:
            payload["topics"] = [_spec_payload(topic) for topic in spec.topics]
        if "group_options" in payload:
            payload["group_options"] = [
                _prune(argument, Argument)
                for argument in payload["group_options"]
            ]
    return payload


def _cli_specs() -> dict[str, Any]:
    """Dump every bundled CLI grammar and canonical handler policy."""
    programs = {}
    for name in sorted(BUILTIN_CLI_SPECS):
        cli = cli_spec_for(name)
        programs[name] = {
            "grammar": _spec_payload(cli.spec),
            "handlers": {
                path: {
                    "write": handler.write,
                    "limit": handler.limit.model_dump(mode="json")
                    if handler.limit is not None
                    else None,
                }
                for path, handler in sorted(cli.handlers.items())
            },
            "config_model": cli.config_model is not None,
            "vfs_only": cli.vfs_only,
        }
    return programs


def _cli_config(*models: type[BaseModel]) -> dict[str, Any]:
    """The fields a generated CLI's config takes,
    per model: what such a CLI can be told, gated as a VFS config is.

    Args:
        *models (type[BaseModel]): the config model and its nested ones.

    Returns:
        dict[str, Any]: per model, each field's wire name mapped to
            whether it is required and, for an enum, its values.
    """
    return {
        model.__name__: {
            name: {
                "required": field.is_required(),
                **(
                    {"values": list(get_args(field.annotation))}
                    if get_origin(field.annotation) is Literal
                    else {}
                ),
            }
            for name, field in model.model_fields.items()
        }
        for model in models
    }


def _emit_one(
    name: str, spec: Any, rcs: list[Command], out: Path = OUT
) -> None:
    payload = _spec_payload(spec)
    payload["_meta"] = _meta_for(rcs)
    path = out / f"{name.replace(' ', '_')}.json"
    path.write_text(
        json.dumps(payload, indent=2, sort_keys=True, default=_default) + "\n"
    )


def _emit_vfs_commands(registry: dict[str, list[Command]]) -> None:
    """Dump every registered command SPECS does not declare.

    A backend verb carries its spec inline, so the SPECS loop never
    sees it and the parity gate could not tell a flag one language
    dropped. Each name gets the spec its registrations share; two
    registrations of one name with different specs is itself a failure.
    The directory is rewritten whole so a removed verb leaves no file
    behind.

    Args:
        registry (dict[str, list[Command]]): registrations keyed
            by command name, as collected for the spec dump.
    """
    names = sorted(name for name in registry if name not in SPECS)
    VFS_COMMANDS.mkdir(parents=True, exist_ok=True)
    for stale in VFS_COMMANDS.glob("*.json"):
        stale.unlink()
    for name in names:
        rcs = registry[name]
        payloads = {
            json.dumps(
                _spec_payload(rc.spec), sort_keys=True, default=_default
            )
            for rc in rcs
        }
        if len(payloads) > 1:
            raise SystemExit(
                f"{name!r} is registered with {len(payloads)} different specs"
            )
        _emit_one(name, rcs[0].spec, rcs, VFS_COMMANDS)
    print(f"emitted {len(names)} backend command specs to {VFS_COMMANDS}")


def _vfs_class(name: str, ref: str | type) -> type[BaseVFS]:
    """The registry reference resolved to the class the spec reads slots off.

    Refuses rather than coerces, for the reason the typescript twin's
    ``numericCapability`` does: the six capability slots are read off the
    class, so a reference resolving to something that is not a VFS
    would emit a spec full of defaults and surface later as a
    ``check_spec_parity.py`` mismatch naming no class.

    Args:
        name (str): The registry name, for the refusal.
        ref (str | type): The entry's ``vfs_path``.

    Returns:
        type[BaseVFS]: The resolved VFS class.

    Raises:
        TypeError: The reference does not resolve to a ``BaseVFS``.
    """
    cls = resolve_class(ref)
    if not issubclass(cls, BaseVFS):
        raise TypeError(
            f"{name}: {ref!r} resolves to {cls.__name__}, which "
            f"is not a BaseVFS; its capability slots would "
            f"read as defaults"
        )
    return cls


def _config_model(name: str, ref: str | type) -> type[BaseModel]:
    """The registry reference resolved to the config model the spec dumps.

    Args:
        name (str): The registry name, for the refusal.
        ref (str | type): The entry's ``config_path`` or ``CONFIG_CLS``.

    Returns:
        type[BaseModel]: The resolved pydantic model.

    Raises:
        TypeError: The reference does not resolve to a ``BaseModel``.
    """
    cls = resolve_class(ref) if isinstance(ref, str) else ref
    if not isinstance(cls, type) or not issubclass(cls, BaseModel):
        raise TypeError(
            f"{name}: {ref!r} does not resolve to a pydantic "
            f"model, so it declares no config fields to compare"
        )
    return cls


def _capabilities() -> dict[str, dict[str, Any]]:
    """Per-VFS behavior values, read off the class, never an instance.

    Registry membership only says a backend can be built. How it behaves
    once mounted is a second hand-maintained surface that drifted just as
    quietly: python kept the 600 s ``index_ttl`` default for postgres and
    mongodb where typescript pins 0, so an ``ls`` of a live schema could
    be ten minutes stale. ``storage_location`` and ``capacity`` are reported as
    "does this class override the base" rather than by value, because the
    base answers are per-instance identity and UNKNOWN. ``has_vfs_md``
    says whether the mount describes its layout in VFS.md; the text's
    parity is gated on its own, but its absence belongs here: node's
    GitHubVFS once carried none, so VFS.md left every GitHub layout out
    while python and the browser described theirs.
    ``functions`` lists the ``BaseVFS`` functions the class overrides: a
    backend that drops ``read_tree`` quietly falls back to the capped
    readdir walk while its twin lists the subtree in one call, and the
    list turns that omission into a spec diff.
    """
    out: dict[str, dict[str, Any]] = {}
    for name in sorted(REGISTRY):
        cls = _vfs_class(name, REGISTRY[name].vfs_path)
        out[name] = {
            "index_ttl": cls.index_ttl,
            "caches_reads": cls.caches_reads,
            "read_revalidatable": cls.read_revalidatable,
            "supports_snapshot": cls.supports_snapshot,
            "sizes_always_known": cls.sizes_always_known,
            "listing_version": cls.listing_version.value,
            "storage_location": cls.storage_location
            is not BaseVFS.storage_location,
            "capacity": cls.capacity is not BaseVFS.capacity,
            "has_vfs_md": bool(cls.vfs_md),
            "functions": [
                fn
                for fn in sorted(VFS_FUNCTIONS)
                if getattr(cls, fn) is not getattr(BaseVFS, fn)
            ],
            "reads_ranges": cls.reads_ranges,
            "local": cls.local,
            "whole_word_search": cls.whole_word_search,
        }
    return out


def _configs() -> dict[str, dict[str, Any] | None]:
    """Per-VFS config field sets, read off the pydantic model.

    Registry membership says a backend can be built; ``capabilities`` says
    how it behaves; this says what it can be *told*. A YAML block is
    written once in python's snake_case and has to reach both
    implementations, and nothing compared the two field sets: TypeScript
    accepted a Google ``access_token`` it never read, dropped an ``oci``
    ``path_style`` its rename map had lost, and refused an ``ntn``
    ``api_version`` python had declared. Keys are wire names -- the alias
    when a field carries one (``DatabricksVolumeConfig.schema_name`` is
    ``schema`` on the wire) -- so the parity check compares what a config
    block says, not what an attribute is called. A VFS whose entry
    names no config class (ram, disk, redis take raw kwargs) dumps null.

    Returns:
        dict[str, dict[str, Any] | None]: per registry name, ``fields``
            mapping each wire name to whether it is required.
    """
    out: dict[str, dict[str, Any] | None] = {}
    for name in sorted(REGISTRY):
        entry = REGISTRY[name]
        ref = entry.config_path
        if ref is None:
            ref = getattr(resolve_class(entry.vfs_path), "CONFIG_CLS", None)
        if ref is None:
            out[name] = None
            continue
        model = _config_model(name, ref)
        out[name] = {
            "fields": {
                (field.alias or fname): {"required": field.is_required()}
                for fname, field in model.model_fields.items()
            }
        }
    return out


def _facts_payload(facts: LineFacts) -> dict[str, Any]:
    return {
        "follows": facts.follows.value,
        "walks": facts.walks,
        "reads_subtree": facts.reads_subtree,
        "writes": facts.writes,
        "subtree": facts.subtree,
        "move_target": facts.move_target,
    }


def _facts() -> dict[str, Any]:
    """What each command declares a line of it does, and what each line
    of the shared fixture does, so the parity gate sees a host that
    reads a command's options differently."""
    declared = {}
    for name in sorted(SPECS):
        facts = declared_facts(name)
        declared[name] = (
            _facts_payload(facts)
            if isinstance(facts, LineFacts)
            else "per_line"
        )
    lines = {
        " ".join(words): _facts_payload(line_facts(words[0], words, FACT_CWD))
        for words in json.loads(FACT_LINES.read_text())
    }
    return {"declared": declared, "lines": lines}


def _emit_vfs_names(registry: dict[str, list[Command]]) -> None:
    """Dump the two VFS-name sets the parity gate compares.

    ``registry`` is what ``build_vfs`` can construct by name — the
    hand-maintained table workspace YAML and snapshots go through.
    ``command_vfs_names`` is what the spec tree already knew: every
    VFS registering at least one builtin command. A name in the
    second but not the first registers commands yet cannot be mounted by
    name, which is how SharePoint stayed unconstructible in python while
    appearing in every command's ``_meta``.

    Args:
        registry (dict[str, list[Command]]): registrations keyed
            by command name, as collected for the spec dump.
    """
    command_vfs_names: set[str] = set()
    for rcs in registry.values():
        for rc in rcs:
            if rc.vfs is not None:
                command_vfs_names.add(str(rc.vfs))
    payload = {
        "registry": sorted(REGISTRY),
        "command_vfs_names": sorted(command_vfs_names),
        "capabilities": _capabilities(),
        "configs": _configs(),
        "cli_specs": _cli_specs(),
        "mcp_config": _cli_config(MCPConfig, MCPAuth),
        "graphql_config": _cli_config(GraphQLConfig, HTTPAuth),
        "openapi_config": _cli_config(OpenAPIConfig, HTTPAuth),
        "shell_specs": {
            name: _spec_payload(spec)
            for name, spec in sorted(SHELL_SPECS.items())
        },
        "synopses": {
            "programs": dict(sorted(SYNOPSES.items())),
            "shell": dict(sorted(SHELL_SYNOPSES.items())),
        },
        "facts": _facts(),
    }
    path = OUT.parent / "vfs.json"
    path.write_text(
        json.dumps(payload, indent=2, sort_keys=True, default=_default) + "\n"
    )
    print(f"emitted {len(payload['registry'])} registry names to {path}")


def _emit_http_api() -> None:
    saved = {
        key: os.environ.pop(key)
        for key in list(os.environ)
        if key.startswith("MIRAGE_") and key != "MIRAGE_SPEC_DIR"
    }
    with tempfile.TemporaryDirectory() as home:
        os.environ["MIRAGE_HOME"] = home
        try:
            document = build_app().openapi()
        finally:
            del os.environ["MIRAGE_HOME"]
            os.environ.update(saved)
    path = OUT.parent / "openapi.json"
    path.write_text(json.dumps(document, indent=2, sort_keys=True) + "\n")
    print(f"emitted the daemon's OpenAPI document to {path}")


def main() -> None:
    failed = _walk_pkg(mirage.commands.builtin)
    if failed:
        raise SystemExit(
            "command modules failed to import, so their registrations would "
            "be missing from the dump:\n  "
            + "\n  ".join(failed)
            + "\n\nInstall the optional dependencies first:\n"
            "  cd python && uv sync --all-extras"
        )
    registry = _collect_registrations()
    OUT.mkdir(parents=True, exist_ok=True)
    for stale in OUT.glob("*.json"):
        stale.unlink()
    for name, spec in sorted(SPECS.items()):
        _emit_one(name, spec, registry.get(name, []))
    print(f"emitted {len(SPECS)} specs to {OUT}")
    _emit_vfs_commands(registry)
    _emit_vfs_names(registry)
    _emit_http_api()


if __name__ == "__main__":
    main()
