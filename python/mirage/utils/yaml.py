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
from typing import Any

import yaml


class _YamlLoader(getattr(yaml, "CSafeLoader", yaml.SafeLoader)):  # type: ignore[misc]
    """Resolve exponent numbers and booleans, and leave a timestamp a
    string, as TypeScript's YAML 1.2 loader does.

    It parses with libyaml when PyYAML ships it, several times faster on
    a large document, and with PyYAML's own parser otherwise; both read
    the resolvers below. The remaining PyYAML resolvers stay unchanged,
    and this subclass leaves ``yaml.safe_load`` untouched for other
    consumers. Aliases are limited as TypeScript's loader limits them.
    """

    def get_single_data(self) -> Any:
        try:
            node = self.get_single_node()
        except RecursionError as error:
            raise yaml.YAMLError("the document nests too deep") from error
        if node is None:
            return None
        if _shares(node):
            check_expansion(node)
        return self.construct_document(node)


# Nodes a document's aliases may add, each read as a copy of its node.
MAX_EXPANDED = 1_000_000
_EXPANDS = f"the document's aliases add more than {MAX_EXPANDED} nodes"
_RECURSIVE = "an alias names a node that holds it"
_MERGE = "tag:yaml.org,2002:merge"


def _children(node: yaml.Node) -> list[yaml.Node]:
    if isinstance(node, yaml.MappingNode):
        return [part for pair in node.value for part in pair]
    if isinstance(node, yaml.SequenceNode):
        return list(node.value)
    return []


def _shares(root: yaml.Node) -> bool:
    """Whether a node appears twice: PyYAML composes an alias as the node
    it names, so a document without one has no alias. Refuses a mapping
    with several merge keys on the way.

    Args:
        root (yaml.Node): the composed document.

    Raises:
        yaml.YAMLError: a mapping has more than one merge key.
    """
    seen: set[int] = set()
    stack = [root]
    while stack:
        node = stack.pop()
        if id(node) in seen:
            return True
        seen.add(id(node))
        _one_merge(node)
        stack.extend(_children(node))
    return False


def _one_merge(node: yaml.Node) -> None:
    """Refuse a mapping with several merge keys, a repeated key yaml@2
    refuses: PyYAML flattens each again, doubling per key when they
    alias the mapping itself.

    Args:
        node (yaml.Node): a composed node.

    Raises:
        yaml.YAMLError: the mapping has more than one merge key.
    """
    if isinstance(node, yaml.MappingNode) and (
        sum(key.tag == _MERGE for key, _ in node.value) > 1
    ):
        raise yaml.YAMLError("a mapping has more than one merge key (<<)")


def check_expansion(root: yaml.Node) -> None:
    """Refuse a document whose aliases, each read as a copy of the node
    it names, add more than ``MAX_EXPANDED`` nodes to the ones it holds,
    or whose alias names a node that holds it. A block reused many times
    adds little, as a generated OpenAPI spec reuses one security block
    per operation, and a large document with no alias adds none; an
    anchor of anchors (billion laughs) grows by a factor per level.

    Args:
        root (yaml.Node): the composed document, where an alias is the
            node it names.

    Raises:
        yaml.YAMLError: the aliases add too many nodes, one names a
            node that holds it, or a mapping has more than one merge key.
    """
    sizes: dict[int, int] = {}
    opened: set[int] = set()
    stack: list[tuple[yaml.Node, bool]] = [(root, False)]
    while stack:
        node, closing = stack.pop()
        key = id(node)
        if closing:
            opened.discard(key)
            size = 1 + sum(sizes[id(child)] for child in _children(node))
            sizes[key] = size
        elif key in opened:
            raise yaml.YAMLError(_RECURSIVE)
        elif key not in sizes:
            _one_merge(node)
            opened.add(key)
            stack.append((node, True))
            stack.extend((child, False) for child in _children(node))
    if sizes[id(root)] - len(sizes) > MAX_EXPANDED:
        raise yaml.YAMLError(_EXPANDS)


# What YAML 1.1 reads as a type of its own and 1.2 as text. A timestamp
# (`system_time: 2026-03-02T09:00:00Z`) and a lone `=` stay as written, and so
# does `yes`, `no`, `on` or `off`: only `true` and `false` are booleans.
_YamlLoader.yaml_implicit_resolvers = {
    first: [
        (tag, regexp)
        for tag, regexp in resolvers
        if tag.rpartition(":")[2] not in ("bool", "timestamp", "value")
    ]
    for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
}
_YamlLoader.add_implicit_resolver(
    "tag:yaml.org,2002:bool",
    re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$"),
    list("tTfF"),
)
_YamlLoader.add_implicit_resolver(
    "tag:yaml.org,2002:float",
    re.compile(r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)[eE][+-]?[0-9]+$"),
    list("+-0123456789."),
)


def parse_yaml(text: str) -> Any:
    """Parse config scalars identically for validation and CLI transport.

    Args:
        text (str): Workspace YAML or JSON document.

    Raises:
        yaml.YAMLError: the text is not YAML, or holds a character UTF-8
            cannot carry, such as a lone surrogate from stdin read with
            ``surrogateescape``.
    """
    try:
        return yaml.load(text, Loader=_YamlLoader)
    except UnicodeEncodeError as error:
        raise yaml.YAMLError(
            f"the text is not valid UTF-8: {error}"
        ) from error


OCTAL = re.compile(r"^0o[0-7]+$")


class _YamlDumper(yaml.SafeDumper):
    """Quote every string that either host's loader would read as
    something else, so YAML written by one reads back the same on both.

    The loader's resolvers, plus YAML 1.2's ``0o`` octal, which
    TypeScript reads as a number, and the words a YAML 1.1 reader takes
    for something else.
    """


_YamlDumper.yaml_implicit_resolvers = {
    first: list(resolvers)
    for first, resolvers in _YamlLoader.yaml_implicit_resolvers.items()
}
_YamlDumper.add_implicit_resolver("tag:yaml.org,2002:int", OCTAL, ["0"])
_YamlDumper.add_implicit_resolver(
    "tag:yaml.org,2002:bool",
    re.compile(r"^(?:yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF|=)$"),
    list("yYnNoO="),
)


class _BlockDumper(_YamlDumper):
    def represent_str(self, data: str) -> yaml.ScalarNode:
        return self.represent_scalar(
            "tag:yaml.org,2002:str", data, style="|" if "\n" in data else None
        )


_BlockDumper.add_representer(str, _BlockDumper.represent_str)


def dump_yaml(
    obj: Any, *, sort_keys: bool = False, multiline: bool = False
) -> str:
    """Write YAML that ``parse_yaml`` and TypeScript's loader both read
    back as ``obj``.

    Args:
        sort_keys (bool): order each mapping by key.
        multiline (bool): use literal blocks for multi-line strings.
        obj (Any): plain data.

    Returns:
        str: the YAML document.
    """
    text: str = yaml.dump(
        obj,
        Dumper=_BlockDumper if multiline else _YamlDumper,
        sort_keys=sort_keys,
        allow_unicode=True,
    )
    return text
