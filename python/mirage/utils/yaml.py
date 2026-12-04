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
    """Resolve exponent numbers, and leave a timestamp a string, as
    TypeScript's YAML 1.2 loader does.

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
            _Aliases().check(node)
        return self.construct_document(node)


# yaml@2's default maxAliasCount.
MAX_ALIAS_COUNT = 100
# Nodes the alias check may revisit; past it the document is refused too.
MAX_ALIAS_WALK = 1_000_000
_EXCESSIVE = "Excessive alias count indicates a resource exhaustion attack"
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


class _Aliases:
    """yaml@2's alias limit over a composed document: an anchor is
    refused once its uses, itself included, times the widest alias chain
    within it pass ``MAX_ALIAS_COUNT``. A node met again in document
    order is an alias of it."""

    def __init__(self) -> None:
        self.anchors: dict[int, list[int]] = {}
        self.origin: dict[int, tuple[int, int]] = {}
        self.walked = 0

    def check(self, root: yaml.Node) -> None:
        """Walk ``root`` in document order, counting each alias.

        Args:
            root (yaml.Node): the composed document.

        Raises:
            yaml.YAMLError: the aliases pass the limit.
        """
        stack: list[tuple[yaml.Node, int, int]] = [(root, 0, 0)]
        while stack:
            node, parent, slot = stack.pop()
            data = self.anchors.get(id(node))
            if data is None:
                self.anchors[id(node)] = [1, 0]
                self.origin[id(node)] = (parent, slot)
                _one_merge(node)
                children = list(enumerate(_children(node)))
                stack.extend(
                    (child, id(node), i) for i, child in reversed(children)
                )
                continue
            data[0] += 1
            if data[1] == 0:
                data[1] = self._fan(node)
            if data[0] * data[1] > MAX_ALIAS_COUNT:
                raise yaml.YAMLError(_EXCESSIVE)

    def _fan(self, node: yaml.Node) -> int:
        """The widest alias chain within ``node``: a scalar is 1, an alias
        its anchor's uses times that anchor's own, a collection the most
        of its entries."""
        if isinstance(node, yaml.ScalarNode):
            return 1
        widest = 0
        stack = [
            (child, id(node), i) for i, child in enumerate(_children(node))
        ]
        while stack:
            child, parent, slot = stack.pop()
            self.walked += 1
            if self.walked > MAX_ALIAS_WALK:
                raise yaml.YAMLError(_EXCESSIVE)
            if self.origin.get(id(child), (parent, slot)) != (parent, slot):
                count, fan = self.anchors.get(id(child), (0, 0))
                widest = max(widest, count * fan)
            elif isinstance(child, yaml.ScalarNode):
                widest = max(widest, 1)
            else:
                stack.extend(
                    (grand, id(child), i)
                    for i, grand in enumerate(_children(child))
                )
        return widest


# YAML 1.2 has no timestamp type: `system_time: 2026-03-02T09:00:00Z`
# stays the text it was written as.
_YamlLoader.yaml_implicit_resolvers = {
    first: [
        (tag, regexp)
        for tag, regexp in resolvers
        if tag != "tag:yaml.org,2002:timestamp"
    ]
    for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
}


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
    TypeScript reads as a number.
    """


_YamlDumper.yaml_implicit_resolvers = {
    first: list(resolvers)
    for first, resolvers in _YamlLoader.yaml_implicit_resolvers.items()
}
_YamlDumper.add_implicit_resolver("tag:yaml.org,2002:int", OCTAL, ["0"])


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
