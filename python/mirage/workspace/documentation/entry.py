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

import json
import logging
import re
from collections.abc import Iterator, Mapping

from mirage.commands.cli.constants import (
    FLAG_SCHEMA_HEADING,
    JSON_SCHEMA_HEADING,
)
from mirage.commands.cli.types import CLI
from mirage.commands.cli.walk import owns_argv
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.types import JsonValue

logger = logging.getLogger(__name__)

# The words a note may share with its flag and command and still say
# nothing new.
NOTE_STOP = frozenset(
    {
        "the",
        "of",
        "a",
        "an",
        "to",
        "for",
        "in",
        "on",
        "is",
        "be",
        "name",
        "id",
        "ids",
        "identifier",
    }
)
NOTE_LIMIT = 100

ENTRY_ACTIONS = frozenset({"store", "store_true", "append", "extend"})
SCHEMAS = re.compile(
    rf"^({re.escape(FLAG_SCHEMA_HEADING)}|{re.escape(JSON_SCHEMA_HEADING)})"
    r" \(schema\):\n",
    re.MULTILINE,
)


def _entry_argument(argument: Argument) -> bool:
    option = argument.names[0].startswith("-")
    return (
        argument.action in ENTRY_ACTIONS
        and argument.env is None
        and not argument.provided_by
        and not argument.text_when
        and not argument.numeric_shorthand
        and argument.short_value
        and not argument.attached_only
        and all(re.fullmatch(r"[^|\s]+", c) for c in argument.choices)
        and argument.nargs in ((None,) if option else (None, "?", "*"))
    )


def entry_node(node: CommandSpec) -> bool:
    """Whether one line states the node's whole grammar: a subcommand
    whose every argument is a plain flag, boolean, repeatable flag or
    operand, or a group that takes no options over such subcommands.

    Args:
        node (CommandSpec): the node.
    """
    if node.subcommands:
        return not node.arguments and all(
            entry_node(child) for child in node.subcommands
        )
    return (
        not node.old_option_style
        and node.operand_base is None
        and not node.ignore_tokens
        and all(_entry_argument(argument) for argument in node.arguments)
    )


def expressible(cli: CLI) -> bool:
    """Whether one line per subcommand states the CLI's whole grammar: it
    parses its arguments through its spec, no group above a subcommand
    takes options, and every option is a plain flag, a boolean or a
    repeatable flag that takes its value as the next word, with every choice
    a word holding no ``|``.

    Args:
        cli (CLI): the registered CLI.
    """
    return not owns_argv(cli) and entry_node(cli.spec)


def leaves(
    node: CommandSpec, path: tuple[str, ...] = ()
) -> Iterator[tuple[tuple[str, ...], CommandSpec]]:
    """Every subcommand under ``node`` that runs, with its verbs.

    Args:
        node (CommandSpec): the node.
        path (tuple[str, ...]): the verbs from the root to ``node``.
    """
    if not node.subcommands:
        yield path, node
        return
    for child in node.subcommands:
        yield from leaves(child, (*path, child.name))


def _words(text: str) -> list[str]:
    return re.findall(r"[a-z]+", text.lower())


def _type_word(argument: Argument) -> str:
    if argument.metavar == "JSON":
        return "json"
    if argument.choices:
        return "|".join(argument.choices)
    if argument.type == "int":
        return "int"
    if argument.type == "float":
        return "num"
    return "path" if argument.type == "path" else "str"


def _split_default(text: str | None) -> tuple[str, str | None]:
    plain = (text or "").strip()
    found = re.search(r"\s*\(default: (.*)\)$", plain)
    if found is None or " " in found.group(1):
        return plain, None
    value = found.group(1)
    shown = None if value in ("null", "[]", '""') else value
    return plain[: found.start()].strip(), shown


def note_of(text: str, known: frozenset[str]) -> str | None:
    """The first sentence of a help text, link targets dropped, cut at a
    word past ``NOTE_LIMIT`` characters; None when every word it has but
    a ``NOTE_STOP`` word is already in ``known``.

    Args:
        text (str): the help text.
        known (frozenset[str]): the words the entry already says.
    """
    plain = " ".join(re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text).split())
    sentence = re.split(r"(?<!e\.g\.)(?<!i\.e\.)(?<=[.!?])\s", plain)[
        0
    ].strip()
    if all(w in known for w in _words(sentence) if w not in NOTE_STOP):
        return None
    if len(sentence) <= NOTE_LIMIT:
        return sentence
    cut = sentence.rfind(" ", 0, NOTE_LIMIT + 1)
    return sentence[: cut if cut > 0 else NOTE_LIMIT] + "…"


def keys_of(schema: JsonValue) -> str | None:
    """The keys a JSON value's schema names, as ``{a, b: x|y}`` or
    ``[{…}]``, reading a union with one non-null branch as that branch;
    ``any JSON object`` for an object naming none; None for no shape.

    Args:
        schema (JsonValue): the value's schema.
    """
    if not isinstance(schema, dict):
        return None
    for union in ("anyOf", "oneOf"):
        branches = schema.get(union)
        if isinstance(branches, list):
            kept = [b for b in branches if b != {"type": "null"}]
            return keys_of(kept[0]) if len(kept) == 1 else None
    if schema.get("type") == "array":
        inner = keys_of(schema.get("items"))
        return None if inner is None else f"[{inner}]"
    props = schema.get("properties")
    if isinstance(props, dict) and props:
        keys = []
        for key, prop in props.items():
            choices = prop.get("enum") if isinstance(prop, dict) else None
            if (
                isinstance(choices, list)
                and choices
                and all(isinstance(c, str) for c in choices)
            ):
                keys.append(f"{key}: {'|'.join(str(c) for c in choices)}")
            else:
                keys.append(key)
        return "{" + ", ".join(keys) + "}"
    if schema.get("type") == "object":
        return "any JSON object"
    return None


def _schemas(epilog: str | None) -> Mapping[str, JsonValue]:
    found = SCHEMAS.search(epilog or "")
    if found is None or epilog is None:
        return {}
    try:
        parsed = json.loads(epilog[found.end() :])
    except json.JSONDecodeError as exc:
        logger.debug("skill entry: unreadable schema: %s", exc)
        return {}
    if found.group(1) == JSON_SCHEMA_HEADING:
        return {"": parsed}
    return parsed if isinstance(parsed, dict) else {}


def entry_of(words: tuple[str, ...], spec: CommandSpec) -> str:
    """One subcommand's entry: its complete usage on one line, then its
    description and what each argument's help adds, then the keys of its
    JSON values.

    Args:
        words (tuple[str, ...]): the CLI's name and the verbs to ``spec``.
        spec (CommandSpec): the subcommand.
    """
    known = frozenset(_words(" ".join(words)))
    booleans = {
        argument.names[0]
        for argument in spec.arguments
        if argument.action == "store_true"
    }
    paired = {
        f"--no-{argument.names[0][2:]}"
        for argument in spec.arguments
        if argument.action == "store_true"
        and argument.names[0].startswith("--")
    } & booleans
    either = {
        f"--no-{argument.names[0][2:]}"
        for argument in spec.arguments
        if argument.action in ("append", "extend")
        and argument.names[0].startswith("--")
        and "(required: " in (argument.help or "")
    } & booleans
    schemas = _schemas(spec.epilog)
    slots: list[str] = []
    notes: list[str] = []
    shapes: list[str] = []
    for argument in spec.arguments:
        name = next(
            (n for n in argument.names if n.startswith("--")),
            argument.names[0],
        )
        if name in ("--help", "-h") or name in paired:
            continue
        help_text = argument.help or ""
        if argument.default is not None and "(default: " not in help_text:
            help_text = f"{help_text} (default: {argument.default})"
        text, fallback = _split_default(help_text)
        own = known | frozenset(_words(name))
        if not name.startswith("-"):
            label = argument.metavar or name.upper()
            word = "|".join(argument.choices) or label
            slot = f"{word}..." if argument.nargs == "*" else word
            slots.append(f"[{slot}]" if argument.nargs in ("?", "*") else slot)
            note = note_of(text, own) if text else None
            if note is not None:
                notes.append(f"{label}: {note}")
            shape = keys_of(schemas.get(""))
            if shape is not None:
                shapes.append(f"{label} {shape}")
            continue
        required = argument.required or "(required: " in text
        if argument.action == "store_true":
            negated = f"--no-{name[2:]}" in paired
            slot = f"--[no-]{name[2:]}" if negated else name
        else:
            slot = f"{name} {_type_word(argument)}"
            if fallback is not None:
                slot += f"={fallback}"
            if argument.action in ("append", "extend"):
                slot += f" (repeat: {name} a {name} b)"
            if f"--no-{name[2:]}" in either:
                slot = f"({slot} | --no-{name[2:]})"
        if name not in either:
            slots.append(slot if required else f"[{slot}]")
        note = note_of(re.sub(r"\s*\(required: .*\)$", "", text), own)
        if argument.action == "store_true" and fallback not in (None, "false"):
            note = " ".join(t for t in (note, f"(default: {fallback})") if t)
        if note is not None:
            notes.append(f"{name}: {note}")
        if argument.metavar == "JSON":
            shape = keys_of(schemas.get(name))
            if shape is not None:
                shapes.append(f"{name} {shape}")
    lines = [" ".join((*words, *slots))]
    about = [
        t for t in (" ".join((spec.description or "").split()), *notes) if t
    ]
    if about:
        lines.append(
            "  " + " ".join(t if t[-1] in ".!?…" else f"{t}." for t in about)
        )
    if shapes:
        lines.append("  " + " · ".join(shapes))
    return "\n".join(lines)
