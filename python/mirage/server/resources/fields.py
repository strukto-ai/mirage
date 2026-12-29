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


import ast
import dataclasses
import enum
import inspect
import logging
import textwrap
import types
import typing
from functools import cache
from itertools import pairwise
from typing import Annotated, Any, Literal, Union, get_args, get_origin

from pydantic import BaseModel, SecretStr, TypeAdapter, ValidationError
from pydantic_core import PydanticUndefined

from mirage.auth.constants import CONNECTION_PROVIDERS
from mirage.commands.cli.graphql.constants import NAME as GRAPHQL_CLI
from mirage.commands.cli.mcp.constants import NAME as MCP_CLI
from mirage.commands.cli.openapi.constants import NAME as OPENAPI_CLI
from mirage.commands.cli.specs import cli_spec_for, known_cli_names
from mirage.core.github.config import GhConfig
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.mcp.config import MCPConfig
from mirage.core.openapi.config import OpenAPIConfig
from mirage.machine.config import MachineConfig
from mirage.machine.registry import known_providers, machine_class
from mirage.resources.types import EntryKind
from mirage.runtime.constants import (
    HOST,
    IN_PROCESS,
    REMOTE,
    SECRET_CONFIG_FIELDS,
)
from mirage.runtime.python.local import LocalRuntime
from mirage.runtime.python.monty.config import MontyConfig
from mirage.runtime.python.monty.runtime import MontyRuntime
from mirage.runtime.sandlock import SandlockRuntime
from mirage.runtime.table import in_process_runtimes, runtime_class
from mirage.server.resources.types import Field, FieldType, TypeTable
from mirage.vfs.registry import known_vfs_names, resolve_entry
from mirage.vfs.secrets import secret_field_names

logger = logging.getLogger(__name__)

SCALARS: dict[type, FieldType] = {
    bool: "boolean",
    int: "number",
    float: "number",
    str: "string",
    SecretStr: "string",
}

LISTS = (list, tuple, set, frozenset)


def members(annotation: Any) -> list[Any]:
    """An annotation's members without None, each without its checks:
    ``Annotated[str, ...] | None`` is ``[str]``.

    Args:
        annotation (Any): the annotation.
    """
    origin = get_origin(annotation)
    if origin is Annotated:
        return members(get_args(annotation)[0])
    if origin in (Union, types.UnionType):
        return [
            member
            for one in get_args(annotation)
            if one is not type(None)
            for member in members(one)
        ]
    return [annotation]


def nested_model(annotation: Any) -> type[BaseModel] | None:
    found = members(annotation)
    if (
        len(found) == 1
        and isinstance(found[0], type)
        and issubclass(found[0], BaseModel)
    ):
        return found[0]
    return None


def kind_of(annotation: Any) -> tuple[FieldType, list[str] | None] | None:
    """The field type a config writes for ``annotation``, with its
    options, or None for one a config cannot write (a function, a map).

    Args:
        annotation (Any): the field's annotation.
    """
    found = members(annotation)
    if len(found) > 1:
        if any(kind_of(m) == ("string", None) for m in found):
            return ("string", None)
        return None
    one = found[0]
    if get_origin(one) is Literal:
        values = list(get_args(one))
        numeric = all(
            isinstance(v, (int, float)) and not isinstance(v, bool)
            for v in values
        )
        return ("number" if numeric else "string", [str(v) for v in values])
    if isinstance(one, type) and issubclass(one, enum.Enum):
        return ("string", [str(m.value) for m in one])
    if get_origin(one) in LISTS:
        element = get_args(one)[:1]
        if element and kind_of(element[0]) == ("string", None):
            return ("list", None)
        return None
    if isinstance(one, type) and one in SCALARS:
        return (SCALARS[one], None)
    return None


@cache
def attribute_docs(model: type[BaseModel]) -> dict[str, str]:
    """The string under each field a config class itself declares.

    Only the source holds these, and it is read when a list is first asked
    for. Pydantic's ``use_attribute_docstrings`` reads it as each class is
    made, which every import of mirage would wait for.

    Args:
        model (type[BaseModel]): the class, its bases left out.
    """
    try:
        tree = ast.parse(textwrap.dedent(inspect.getsource(model)))
    except (OSError, TypeError, SyntaxError) as e:
        logger.debug("no source for %s: %s", model.__name__, e)
        return {}
    body = tree.body[0].body if isinstance(tree.body[0], ast.ClassDef) else []
    return {
        node.target.id: after.value.value
        for node, after in pairwise(body)
        if isinstance(node, ast.AnnAssign)
        and isinstance(node.target, ast.Name)
        and isinstance(after, ast.Expr)
        and isinstance(after.value, ast.Constant)
        and isinstance(after.value.value, str)
    }


def description_of(model: type[BaseModel], name: str) -> str:
    """A field's ``Field(description=...)`` or the string under it, on one
    line.

    A subclass that redeclares a field only to change its default or
    requiredness keeps the meaning its base documented, so the classes
    are searched in MRO order for the first that says something.

    Args:
        model (type[BaseModel]): the config model.
        name (str): the field's attribute name.
    """
    for cls in model.__mro__:
        if not issubclass(cls, BaseModel) or name not in cls.model_fields:
            continue
        stated = cls.model_fields[name].description
        if text := stated or attribute_docs(cls).get(name):
            return " ".join(text.split())
    return ""


def described(
    name: str,
    kind: tuple[FieldType, list[str] | None],
    secret: bool,
    required: bool,
    description: str | None,
    default: Any,
) -> Field:
    field = Field(name=name, type=kind[0], secret=secret, required=required)
    if kind[1] is not None:
        field["options"] = kind[1]
    if description:
        field["description"] = description
    if not secret and isinstance(default, (str, int, float, bool)):
        field["default"] = default
    return field


def model_fields(model: type[BaseModel]) -> list[Field]:
    """A config model's fields as a config writes them: wire names, a
    nested block's fields as ``block.field`` in its ``group``, and only
    the fields a config can hold.

    Args:
        model (type[BaseModel]): the config model.
    """
    secret = set(secret_field_names(model))
    out: list[Field] = []
    for attr, info in model.model_fields.items():
        name = info.alias or attr
        block = nested_model(info.annotation)
        if block is not None:
            for inner in model_fields(block):
                inner["name"] = f"{name}.{inner['name']}"
                inner["group"] = name
                out.append(inner)
            continue
        kind = kind_of(info.annotation)
        if kind is None:
            continue
        default = None if info.default is PydanticUndefined else info.default
        out.append(
            described(
                name,
                kind,
                attr in secret,
                info.is_required(),
                description_of(model, attr),
                default,
            )
        )
    return out


def written_config(
    model: type[BaseModel], config: dict[str, Any]
) -> dict[str, Any]:
    """A config as a config file writes it: each key, and those of its
    blocks, under the name ``types_of`` lists, a field's alias where it has
    one, and each true/false or number as one, which the model reads from
    text too. A key the model lacks stays.

    Args:
        model (type[BaseModel]): the config model.
        config (dict[str, Any]): the config, in any way a loader takes it.
    """
    fields = {}
    for attr, info in model.model_fields.items():
        name = info.alias or attr
        fields[attr] = fields[name] = (name, info.annotation)
    out: dict[str, Any] = {}
    for key, value in config.items():
        name, annotation = fields.get(key, (key, None))
        block = nested_model(annotation)
        if block is not None and isinstance(value, dict):
            out[name] = written_config(block, value)
        else:
            out[name] = _written_scalar(name, annotation, value)
    return out


def _written_scalar(name: str, annotation: Any, value: Any) -> Any:
    """A true/false or number setting as one, any other as it is.

    Args:
        name (str): the setting, for the log.
        annotation (Any): the field's annotation, None for no field.
        value (Any): the value as written.
    """
    kind = kind_of(annotation)
    if (
        kind is None
        or kind[0] not in ("boolean", "number")
        or not isinstance(value, (str, int, float))
    ):
        return value
    try:
        return TypeAdapter(annotation).validate_python(value)
    except ValidationError:
        # The loader refuses it, with the setting named.
        logger.debug("setting %s is not a %s", name, kind[0])
        return value


def config_fields(config: type) -> list[Field]:
    """A config dataclass's fields, its credentials secret.

    Args:
        config (type): an engine's or a machine's ``config_cls``.
    """
    hints = typing.get_type_hints(config)
    out: list[Field] = []
    for f in dataclasses.fields(config):
        kind = kind_of(hints[f.name])
        if kind is None:
            continue
        required = (
            f.default is dataclasses.MISSING
            and f.default_factory is dataclasses.MISSING
        )
        default = None if f.default is dataclasses.MISSING else f.default
        out.append(
            described(
                f.name,
                kind,
                f.name in SECRET_CONFIG_FIELDS,
                required,
                None,
                default,
            )
        )
    return out


def vfs_model(name: str) -> type[BaseModel] | None:
    """The config model a registered VFS is built from, or None when it
    takes none or its extra is not installed.

    Args:
        name (str): the registry name.
    """
    entry = resolve_entry(name)
    if entry is None:
        return None
    try:
        model = entry.config_class()
    except ImportError as e:
        logger.debug("vfs %s is not installed: %s", name, e)
        return None
    if isinstance(model, type) and issubclass(model, BaseModel):
        return model
    return None


def vfs_types() -> TypeTable:
    """Every registered VFS that takes a config, with its fields."""
    out: TypeTable = {}
    for name in known_vfs_names():
        model = vfs_model(name)
        if model is not None:
            out[name] = model_fields(model)
    return out


def connection_types() -> TypeTable:
    """Connection settings and the credentials each provider accepts."""
    out: TypeTable = {}
    for kind, provider in CONNECTION_PROVIDERS.items():
        if kind == "github":
            out[kind] = [
                f
                for f in model_fields(GhConfig)
                if f["name"] == provider.credential or f.get("group") == "app"
            ]
            continue
        out[kind] = [
            Field(name=name, type="string", secret=False, required=True)
            for name in provider.endpoints
        ]
        if provider.auth_types:
            out[kind].append(
                Field(
                    name="auth.type",
                    type="string",
                    secret=False,
                    required=False,
                    default=provider.auth_types[0],
                    options=list(provider.auth_types),
                    group="auth",
                )
            )
            out[kind].extend(
                Field(
                    name=name,
                    type="string",
                    secret=False,
                    required=False,
                    group="auth",
                )
                for name in ("auth.name", "auth.username")
            )
        out[kind].append(
            Field(
                name=provider.credential,
                type="string",
                secret=True,
                required=True,
            )
        )
    return out


def tool_types() -> TypeTable:
    """Configuration fields for registered tool sources.

    An MCP entry names its server by URL or command. The workspace tool
    block names the machine that runs the command."""
    out: TypeTable = {
        MCP_CLI: [
            field
            for field in model_fields(MCPConfig)
            if field["name"] != "machine"
        ],
        GRAPHQL_CLI: model_fields(GraphQLConfig),
        OPENAPI_CLI: sorted(
            model_fields(OpenAPIConfig),
            key=lambda field: field["name"] != "spec",
        ),
    }
    for name in known_cli_names():
        try:
            model = cli_spec_for(name).config_model
        except ImportError as e:
            logger.debug("cli %s is not installed: %s", name, e)
            continue
        if model is not None:
            out[name] = model_fields(model)
    return dict(sorted(out.items()))


# The keys only a ``remote`` machine takes.
_REMOTE_KEYS = frozenset({"url", "api_key"})


def machine_types() -> TypeTable:
    """Every machine provider and engine provider, with its fields: an
    ``in_process`` machine's are those of each runtime it may run, none
    required, a ``host`` machine's include its ``sandbox`` block's as
    ``sandbox.<field>`` in that group, and a ``remote`` machine's are the
    runtime it names and monty's."""
    captures = described("captures", ("list", None), False, False, None, None)
    engine: dict[str, Field] = {}
    for name in in_process_runtimes():
        try:
            config = runtime_class(name).config_cls
        except ImportError as e:
            logger.debug("runtime %s is not installed: %s", name, e)
            continue
        for field in config_fields(config):
            if config is MontyConfig and field["name"] in _REMOTE_KEYS:
                continue
            field["required"] = False
            engine.setdefault(field["name"], field)
    base = {f.name for f in dataclasses.fields(MachineConfig)}
    sandbox = [
        field
        for field in config_fields(SandlockRuntime.config_cls)
        if field["name"] not in base
    ]
    for field in sandbox:
        field["name"] = f"sandbox.{field['name']}"
        field["group"] = "sandbox"
    out: TypeTable = {
        IN_PROCESS: [
            described(
                "runtime",
                ("string", in_process_runtimes()),
                False,
                True,
                None,
                None,
            ),
            *engine.values(),
            captures,
        ],
        HOST: [*config_fields(LocalRuntime.config_cls), *sandbox, captures],
        REMOTE: [
            described(
                "runtime",
                ("string", [MontyRuntime.name]),
                False,
                True,
                None,
                None,
            ),
            *config_fields(MontyConfig),
            captures,
        ],
    }
    for provider in known_providers():
        try:
            cls = machine_class(provider)
        except ImportError as e:
            logger.debug("machine %s is not installed: %s", provider, e)
            continue
        out[provider] = config_fields(cls.config_cls)
    return dict(sorted(out.items()))


TYPES = {
    "connection": connection_types,
    "vfs": vfs_types,
    "tool": tool_types,
    "machine": machine_types,
}


def types_of(kind: EntryKind) -> TypeTable:
    """The types an entry of ``kind`` can be, each with its fields, read
    off mirage's registries and config schemas.

    Args:
        kind (EntryKind): the entry kind.
    """
    return TYPES[kind]()
