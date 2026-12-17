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

import re
from collections import Counter
from collections.abc import Collection, Mapping, Sequence

from mirage.commands.cli.constants import (
    FLAG_SCHEMA_HEADING,
    JSON_SCHEMA_HEADING,
)
from mirage.commands.cli.types import FlagInput, FlagKind
from mirage.commands.spec.constants import flag_kwarg_name
from mirage.commands.spec.types import Argument, CommandSpec, ValueType
from mirage.core.render.json import ecma_json_text
from mirage.types import JsonValue
from mirage.utils.naming import slug

# The JSON Schema types a flag carries as one word, and how it reads it.
_SCALAR_KINDS: dict[str, FlagKind] = {
    "string": "str",
    "integer": "int",
    "number": "float",
    "boolean": "bool",
}


def _epilog(
    description: str,
    heading: str,
    schema: Mapping[str, JsonValue] | None,
    limit: int | None,
) -> tuple[str, str]:
    """A leaf's first description line, and the rest followed by a schema
    under its heading, cut past ``limit`` characters.

    Args:
        description (str): what the leaf does, possibly several lines.
        heading (str): what the schema describes.
        schema (Mapping[str, JsonValue] | None): the schema shown; None
            shows none.
        limit (int | None): the characters of schema shown.
    """
    first, _, rest = description.strip().partition("\n")
    if schema is None:
        return first, rest.strip()
    text = ecma_json_text(schema)
    label = f"{heading} (schema):"
    if limit is not None and len(text) > limit:
        label = (
            f"{heading} (schema, cut at {limit} of {len(text)} characters):"
        )
        text = text[:limit]
    return first, f"{rest.strip()}\n\n{label}\n{text}".lstrip()


def json_leaf(
    name: str,
    description: str,
    schema: Mapping[str, JsonValue],
    help: str,
) -> CommandSpec:
    """A subcommand taking one JSON object: the description's first line,
    then the rest and the object's compact schema as its epilog.

    Args:
        name (str): the subcommand.
        description (str): what it does, possibly several lines.
        schema (Mapping[str, JsonValue]): the JSON schema of its object.
        help (str): the help of its one positional.
    """
    first, epilog = _epilog(description, JSON_SCHEMA_HEADING, schema, None)
    return CommandSpec(
        name=name,
        description=first,
        epilog=epilog,
        arguments=(Argument("JSON", nargs="?", help=help),),
    )


def inputs_note(strings: Sequence[str] = ()) -> str:
    """The line a source CLI's help ends with, saying how its subcommands
    take their arguments.

    Args:
        strings (Sequence[str]): the subcommands that keep a single JSON
            string, their schema having no flag form.
    """
    if strings:
        verb = "takes" if len(strings) == 1 else "take"
        return (
            f"Each subcommand takes its arguments as flags, except "
            f"{', '.join(strings)}, which {verb} a single JSON string; "
            "a subcommand's --help shows its usage."
        )
    return (
        "Each subcommand takes its arguments as flags; its --help lists them."
    )


def _beside(
    target: Mapping[str, JsonValue], own: Mapping[str, JsonValue]
) -> dict[str, JsonValue]:
    """A ref's target with the keys written beside the ref: their
    ``properties``, ``required`` and ``allOf`` joined with the target's (a
    property both declare kept as ``allOf`` of the two), any other key
    kept over the target's."""
    merged = {**target, **own}
    theirs, ours = target.get("properties"), own.get("properties")
    if isinstance(theirs, dict) and isinstance(ours, dict):
        properties = dict(theirs)
        for name, prop in ours.items():
            properties[name] = (
                {"allOf": [properties[name], prop]}
                if name in properties and properties[name] != prop
                else prop
            )
        merged["properties"] = properties
    needed, wanted = target.get("required"), own.get("required")
    if isinstance(needed, list) and isinstance(wanted, list):
        merged["required"] = [
            *needed,
            *(key for key in wanted if key not in needed),
        ]
    first, then = target.get("allOf"), own.get("allOf")
    if isinstance(first, list) and isinstance(then, list):
        merged["allOf"] = [*first, *then]
    return merged


def _pointed(
    root: Mapping[str, JsonValue], node: JsonValue
) -> dict[str, JsonValue] | None:
    """A schema with its local ``$ref`` chain followed, the keys beside
    the ref merged with the target's (``_beside``); None for a ref
    outside the schema, to nothing, or around a cycle."""
    seen: set[str] = set()
    while isinstance(node, dict) and "$ref" in node:
        ref = node["$ref"]
        if not isinstance(ref, str) or not ref.startswith("#/") or ref in seen:
            return None
        seen.add(ref)
        target: JsonValue = dict(root)
        for part in ref[2:].split("/"):
            key = part.replace("~1", "/").replace("~0", "~")
            if not isinstance(target, dict) or key not in target:
                return None
            target = target[key]
        if not isinstance(target, dict):
            return None
        node = _beside(target, {k: v for k, v in node.items() if k != "$ref"})
    return node if isinstance(node, dict) else None


def flattened(schema: Mapping[str, JsonValue]) -> Mapping[str, JsonValue]:
    """An object schema as plain ``properties``, where it can be: a root
    ``$ref`` followed, ``allOf`` objects merged into one (their
    properties and required keys together, a property two of them
    declare kept as ``allOf`` of both), and a property's own ``$ref``, or
    an ``allOf`` of one schema, read in place, so an enum a server keeps
    in ``$defs`` still lists its choices. A schema that cannot merge (a
    branch that is not an object, takes free-form keys or is a ref that
    points nowhere) comes back as it was, and keeps its JSON string.

    Args:
        schema (Mapping[str, JsonValue]): the JSON schema of the object.
    """
    own = schema.get("properties")
    if not (
        {"$ref", "allOf"} & schema.keys()
        or isinstance(own, dict)
        and any(_inlined(schema, prop) is not prop for prop in own.values())
    ):
        return schema
    root = _pointed(schema, dict(schema))
    every = root.get("allOf", []) if root is not None else None
    if root is None or not isinstance(every, list):
        return schema
    properties: dict[str, JsonValue] = {}
    required: list[JsonValue] = []
    for branch in [{k: v for k, v in root.items() if k != "allOf"}, *every]:
        part = _pointed(schema, branch)
        if (
            part is None
            or {"anyOf", "oneOf", "not", "allOf"} & part.keys()
            or part.get("type", "object") != "object"
            or part.get("additionalProperties", False) is not False
            or "patternProperties" in part
        ):
            return schema
        listed = part.get("properties")
        for name, prop in (listed if isinstance(listed, dict) else {}).items():
            properties[name] = (
                {"allOf": [properties[name], prop]}
                if name in properties and properties[name] != prop
                else prop
            )
        wanted = part.get("required")
        required += [
            key
            for key in (wanted if isinstance(wanted, list) else [])
            if key not in required
        ]
    out: dict[str, JsonValue] = {
        k: v
        for k, v in root.items()
        if k not in ("allOf", "properties", "required")
    }
    out["type"] = "object"
    out["properties"] = {
        name: _inlined(schema, prop) for name, prop in properties.items()
    }
    if required:
        out["required"] = required
    return out


def _inlined(root: Mapping[str, JsonValue], prop: JsonValue) -> JsonValue:
    """A property's own ``$ref``, or ``allOf`` of one schema, read in
    place, its own keys joined with the target's (``_beside``); the
    property itself when it has neither or they point nowhere."""
    if not isinstance(prop, dict):
        return prop
    every = prop.get("allOf")
    if isinstance(every, list) and len(every) == 1:
        target = _pointed(root, every[0])
        if target is None:
            return prop
        return _beside(target, {k: v for k, v in prop.items() if k != "allOf"})
    if "$ref" in prop:
        return _pointed(root, prop) or prop
    return prop


def takes_flags(schema: Mapping[str, JsonValue]) -> bool:
    """Whether an object's arguments are its root ``properties``, so each
    can become a flag; a schema composed with ``allOf``, ``anyOf``,
    ``oneOf``, ``not`` or ``$ref``, or one taking free-form keys
    (``additionalProperties`` or ``patternProperties``) with no named
    ``properties``, keeps its single JSON string.

    Args:
        schema (Mapping[str, JsonValue]): the JSON schema of the object.
    """
    if {"allOf", "anyOf", "oneOf", "not", "$ref"} & schema.keys():
        return False
    if schema.get("properties"):
        return True
    return (
        schema.get("additionalProperties", False) is False
        and "patternProperties" not in schema
    )


def _non_null(schema: JsonValue) -> Mapping[str, JsonValue] | None:
    """The one schema a value matches once null is set aside: the only
    other ``anyOf`` or ``oneOf`` branch, or the only other type of a type
    list; None for a union of several.

    Args:
        schema (JsonValue): a property's schema.
    """
    if not isinstance(schema, dict):
        return None
    branches = schema.get("anyOf", schema.get("oneOf"))
    if isinstance(branches, list) and not (
        {"allOf", "type", "$ref"} & schema.keys()
        or {"anyOf", "oneOf"} <= schema.keys()
    ):
        rest = [
            branch
            for branch in branches
            if not (isinstance(branch, dict) and branch.get("type") == "null")
        ]
        inner = _non_null(rest[0]) if len(rest) == 1 else None
        outer = schema.get("enum")
        if inner is not None and isinstance(outer, list):
            own = inner.get("enum")
            allowed = (
                [item for item in own if item in outer]
                if isinstance(own, list)
                else outer
            )
            inner = {**inner, "enum": allowed}
        return inner
    if {"anyOf", "oneOf", "allOf", "$ref"} & schema.keys():
        return None
    kind = schema.get("type")
    if isinstance(kind, list):
        rest = [item for item in kind if item != "null"]
        return {**schema, "type": rest[0]} if len(rest) == 1 else None
    return schema


def _value_or_list(schema: JsonValue) -> dict[str, JsonValue] | None:
    """The value's own schema where a property takes one scalar or a list
    of that scalar (``anyOf`` or ``oneOf`` of ``T`` and an array of ``T``,
    null set aside); None for any other schema.

    Args:
        schema (JsonValue): a property's schema.
    """
    if not isinstance(schema, dict):
        return None
    branches = schema.get("anyOf", schema.get("oneOf"))
    if not isinstance(branches, list) or (
        {"allOf", "type", "$ref", "enum"} & schema.keys()
        or {"anyOf", "oneOf"} <= schema.keys()
    ):
        return None
    rest = [
        _non_null(branch)
        for branch in branches
        if not (isinstance(branch, dict) and branch.get("type") == "null")
    ]
    plain = [branch for branch in rest if branch is not None]
    if len(rest) != 2 or len(plain) != 2:
        return None
    lists = [branch for branch in plain if branch.get("type") == "array"]
    values = [branch for branch in plain if branch.get("type") != "array"]
    if len(lists) != 1 or len(values) != 1:
        return None
    value = dict(values[0])
    kind, many, _ = _flag_type(value)
    item = _flag_type(lists[0].get("items"))
    if many or kind in ("bool", "json") or item[:2] != (kind, False):
        return None
    return value


def _flag_type(schema: JsonValue) -> tuple[FlagKind, bool, tuple[str, ...]]:
    """How a property becomes an option: the kind its value reads as,
    whether it repeats (a list of scalars), and its choices (an enum of
    strings). Anything else, an object or a union, reads as JSON.

    Args:
        schema (JsonValue): the property's schema.
    """
    plain = _non_null(schema)
    if plain is None:
        return "json", False, ()
    kind = plain.get("type")
    enum = plain.get("enum")
    members = (
        [item for item in enum if item is not None]
        if isinstance(enum, list)
        else []
    )
    choices = (
        tuple(str(item) for item in members)
        if members and all(isinstance(item, str) for item in members)
        else ()
    )
    if kind == "array":
        item, many, inner = _flag_type(plain.get("items"))
        if many or item in ("bool", "json"):
            return "json", False, ()
        return item, True, inner
    if kind is None and choices:
        return "str", False, choices
    if isinstance(kind, str) and kind in _SCALAR_KINDS:
        return _SCALAR_KINDS[kind], False, choices if kind == "string" else ()
    return "json", False, ()


def _options_of(keys: Sequence[str], taken: set[str]) -> list[str]:
    """The option each property becomes: its name in dashed words, or,
    where two properties would read as one option, each its own name;
    each claims its dest in ``taken``.

    Args:
        keys (Sequence[str]): the properties' names, in order.
        taken (set[str]): the dests already claimed.

    Raises:
        ValueError: a property's option is empty, holds ``=`` or a space,
            or reads as another's.
    """
    dashed = [f"--{slug(key)}" for key in keys]
    dests = [flag_kwarg_name(option) for option in dashed]
    counts = Counter(dests)
    options = [
        option
        if dest and dest not in taken and counts[dest] == 1
        else f"--{key}"
        for key, option, dest in zip(keys, dashed, dests)
    ]
    for key, option in zip(keys, options):
        dest = flag_kwarg_name(option)
        if (
            not dest
            or dest in taken
            or option.startswith("---")
            or re.search(r"[= \t\n\r\f\v]", option)
        ):
            raise ValueError(f"property {key!r} has no option name of its own")
        taken.add(dest)
    return options


def _flag_help(schema: JsonValue) -> str | None:
    """An option's help: its description's first line and its default.

    Args:
        schema (JsonValue): the property's schema.
    """
    if not isinstance(schema, dict):
        return None
    described = schema.get("description")
    text = (
        described.strip().partition("\n")[0]
        if isinstance(described, str)
        else ""
    )
    if "default" in schema:
        default = ecma_json_text(schema["default"])
        text = f"{text} (default: {default})".strip()
    return text or None


def _defaulted(schema: JsonValue) -> bool:
    """Whether a property's schema gives it a default."""
    return isinstance(schema, dict) and "default" in schema


def flag_leaf(
    name: str,
    description: str,
    schema: Mapping[str, JsonValue],
    limit: int | None = None,
    files: Collection[str] = (),
) -> tuple[CommandSpec, tuple[FlagInput, ...]]:
    """A subcommand taking one option per property of its object, and how
    each option sets its property.

    A property's option is its name in dashed words (``pull_number`` and
    ``pullNumber`` read ``--pull-number``), or, where two would read as
    one option, each its own name. A boolean also takes ``--no-<name>``,
    or ``true`` or ``false`` where another property holds that name; a
    list of scalars repeats, as does a scalar that may also come as a list
    of it, and its ``--no-<name>``, where no other property holds that
    name, sends it empty; an object or any other union takes JSON text,
    whose schemas the epilog shows; a property in ``files`` takes a
    workspace file's path, repeating for a list. A property the schema
    both requires and gives a default may be left out, as the server
    applies its default, except a file, whose default sends no file.
    Long options are never abbreviated.

    Args:
        name (str): the subcommand.
        description (str): what it does, possibly several lines.
        schema (Mapping[str, JsonValue]): the JSON schema of its object.
        limit (int | None): the characters of the JSON options' schema
            shown; None shows it whole.
        files (Collection[str]): the properties that are files, whose
            bytes the leaf reads from the workspace.

    Raises:
        ValueError: a property has no usable option name.
    """
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        properties = {}
    wanted = schema.get("required")
    required = {
        key
        for key in (wanted if isinstance(wanted, list) else ())
        if isinstance(key, str)
        and (key in files or not _defaulted(properties.get(key)))
    }
    taken = {flag_kwarg_name("--help")}
    options = _options_of(list(properties), taken)
    arguments: list[Argument] = []
    inputs: list[FlagInput] = []
    shown: dict[str, JsonValue] = {}
    for (key, prop), option in zip(properties.items(), options):
        if key in files:
            kind = prop.get("type") if isinstance(prop, dict) else None
            many = kind == "array" or (
                isinstance(kind, list) and "array" in kind
            )
            help_text = _flag_help(prop)
            arguments.append(
                Argument(
                    option,
                    type="path",
                    action="append" if many else "store",
                    required=key in required,
                    metavar="PATH",
                    help=f"{help_text or ''} (a workspace file)".strip(),
                )
            )
            inputs.append(FlagInput(option, key, "file", many))
            continue
        either = _value_or_list(prop)
        kind, many, choices = _flag_type(prop if either is None else either)
        many = many or either is not None
        text = _flag_help(prop)
        negation = f"--no-{option[2:]}"
        if kind == "bool" and flag_kwarg_name(negation) not in taken:
            taken.add(flag_kwarg_name(negation))
            if key in required:
                text = (
                    f"{text or ''} (required: {option} or {negation})".strip()
                )
            arguments.append(Argument(option, action="store_true", help=text))
            arguments.append(
                Argument(
                    negation,
                    action="store_true",
                    help=f"set {option} to false",
                )
            )
            inputs.append(
                FlagInput(
                    option,
                    key,
                    kind,
                    negation=negation,
                    required=key in required,
                )
            )
            continue
        if kind == "bool":
            choices = ("true", "false")
        if kind == "json":
            shown[option] = prop
        emptied = many and flag_kwarg_name(negation) not in taken
        if emptied:
            taken.add(flag_kwarg_name(negation))
            if key in required:
                text = (
                    f"{text or ''} (required: {option} or {negation})".strip()
                )
        value_type: ValueType = kind if kind in ("int", "float") else "str"
        arguments.append(
            Argument(
                option,
                type=value_type,
                action="append" if many else "store",
                choices=choices,
                required=key in required and not emptied,
                metavar="JSON" if kind == "json" else None,
                help=text,
            )
        )
        if emptied:
            arguments.append(
                Argument(
                    negation,
                    action="store_true",
                    help=f"set {option} to an empty list",
                )
            )
        inputs.append(
            FlagInput(
                option,
                key,
                kind,
                many,
                bare_when_one=either is not None,
                negation=negation if emptied else None,
                required=key in required and emptied,
            )
        )
    for defs in ("$defs", "definitions"):
        if shown and defs in schema:
            shown[defs] = schema[defs]
    first, epilog = _epilog(
        description, FLAG_SCHEMA_HEADING, shown or None, limit
    )
    return (
        CommandSpec(
            name=name,
            description=first,
            epilog=epilog or None,
            arguments=tuple(arguments),
            allow_abbrev=False,
        ),
        tuple(inputs),
    )


def command_clash(names: Sequence[tuple[str, str]], noun: str) -> str | None:
    """Why the subcommands some named things become cannot share one CLI:
    a name that reads as an option, or two that become one.

    Args:
        names (Sequence[tuple[str, str]]): each thing's own name and the
            subcommand it becomes, in order.
        noun (str): what the things are, such as ``tool``.

    Returns:
        str | None: the refusal, or None when every subcommand is usable.
    """
    seen: dict[str, str] = {}
    for own, command in names:
        if command.startswith("-"):
            return f"{noun} {own!r} would become the option {command!r}"
        if command in seen:
            return f"{noun}s {seen[command]!r} and {own!r} both become {command!r}"
        seen[command] = own
    return None
