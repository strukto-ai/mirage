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

import argparse
import ast
import json
import re
import sys
from collections import Counter, defaultdict
from collections.abc import Iterable
from functools import cache
from pathlib import Path
from typing import NamedTuple

from check_layout_parity import TS_PACKAGES as TS_PREFIXES
from check_layout_parity import test_only_modules

ROOT = Path(__file__).resolve().parent.parent
PY_ROOT = ROOT / "python" / "mirage"
TS_ROOT = ROOT / "typescript" / "packages"
EXCEPTIONS = ROOT / "scripts" / "parity" / "import_exceptions.json"

# Backends and what they are built from sit below the shell: a backend
# never reaches a command or the workspace that runs one.
LOW = ("auth", "cache", "core", "utils", "view", "vfs")
HIGH = ("commands", "workspace")

# The packages that share core's layout; cli, server and the agent
# adapters sit above all of it.
TS_PACKAGES = ("core", "node", "browser")

# A command reaches files only through ctx.vfs. To a command a VFS object
# is a VFS module, the mount table, the caches, or one of these names
# from wherever it is re-exported, in either host's spelling.
VFS_OBJECTS = (
    "VFS",
    "IndexCacheStore",
    "MountEntry",
    "MountRegistry",
    "namespaceOf",
    "namespace_of",
)

# Each CLI tree and the services whose core modules it may import.
# A CLI may still run another (`gh repo clone` runs git) through commands/.
CLI_ROOT = "commands/cli/builtin"
CLI_SERVICES: dict[str, tuple[str, ...]] = {
    "airtable": ("airtable",),
    "ast_grep": (),
    "discord": ("discord",),
    "gh": ("github",),
    "git": (),
    "gws": ("google", "gdocs", "gmail", "gsheets"),
    "hf": ("hf_hub", "hf_buckets"),
    "himalaya": ("email",),
    "hubspot": ("hubspot",),
    "linear": ("linear",),
    "ntn": ("notion",),
    "office": (),
    "pdf": (),
    "slack": ("slack",),
    "trello": ("trello",),
    "tvly": ("tavily",),
}
# The modules under core/ that serve no one service.
SHARED_CLIENTS = (
    "core/api/base",
    "core/api/constants",
    "core/jq",
    "core/render",
)


class Rule(NamedTuple):
    """No module under ``sources`` imports a module under ``targets``, or
    a name in ``names`` from any module, unless ``shared`` or ``allowed``
    lets it.

    Paths are package-relative and the same on both hosts: Python's
    ``mirage.<path>``, TypeScript's ``<package>/src/<path>`` in core,
    node and browser. A path names a module and everything below it.

    Args:
        key (str): the rule's short name, which the summary counts by.
        title (str): how a break of it is reported.
        sources (tuple[str, ...]): the modules it binds.
        targets (tuple[str, ...]): what they may not import.
        names (tuple[str, ...]): what they may not import by name.
        shared (tuple[str, ...]): paths under ``targets`` that every
            source may import all the same.
        allowed (tuple[tuple[str, str], ...]): ``(source, path or name)``
            pairs: what the sources under one path may import all the
            same.
    """

    key: str
    title: str
    sources: tuple[str, ...]
    targets: tuple[str, ...]
    names: tuple[str, ...] = ()
    shared: tuple[str, ...] = ()
    allowed: tuple[tuple[str, str], ...] = ()


RULES: tuple[Rule, ...] = (
    Rule("direction", "low imports high", LOW, HIGH),
    # TypeScript's stand-in for Python's standard library sits below all of
    # Mirage; only its digests reach mirage-rs.
    Rule(
        "stdlib",
        "stdlib imports Mirage's own code",
        ("stdlib",),
        (
            "",
            "agents",
            "auth",
            "cache",
            "clis",
            "commands",
            "concurrency",
            "config",
            "context",
            "core",
            "errors",
            "events",
            "execution",
            "io",
            "machine",
            "mount",
            "observe",
            "policy",
            "remote",
            "resources",
            "rs",
            "runtime",
            "secrets",
            "shell",
            "tools",
            "types",
            "utils",
            "vfs",
            "view",
            "workspace",
        ),
        shared=("rs/stream",),
    ),
    Rule(
        "auth",
        "auth imports a service or host implementation",
        ("auth",),
        (
            "",  # The public barrel re-exports services and the workspace.
            "agents",
            "cli",
            "core",
            "execution",
            "machine",
            "mount",
            "runtime",
            "server",
            "shell",
            "vfs",
        ),
        shared=(
            "core/api/client",
            "core/api/constants",
            "core/api/errors",
            "core/api/session",
            "core/api/types",
        ),
    ),
    Rule(
        "A",
        "a command touches a VFS object",
        ("commands",),
        ("cache", "vfs", "workspace/mount"),
        names=VFS_OBJECTS,
    ),
    *(
        Rule(
            "B",
            f"the {cli} CLI imports another service's client",
            (f"{CLI_ROOT}/{cli}",),
            ("auth", "core"),
            shared=SHARED_CLIENTS + tuple(f"core/{name}" for name in own),
        )
        for cli, own in CLI_SERVICES.items()
    ),
)

# A static import or re-export, a bare import run for its side effects,
# and a dynamic import, which is a type query when `typeof` precedes it or
# a member other than a promise method follows it.
TS_SPEC = re.compile(
    r"""^\s*(?:import|export)\s+(?P<type>type\s+)?(?P<clause>[^'"]*?)\s*"""
    r"""from\s*['"](?P<spec>[^'"]+)['"]"""
    r"""|^\s*import\s+['"](?P<bare>[^'"]+)['"]"""
    r"""|(?P<query>\btypeof\s+)?\bimport\(\s*['"](?P<dynamic>[^'"]+)['"]\s*\)"""
    r"""(?P<member>\.(?!then\b|catch\b|finally\b)[A-Za-z_$])?""",
    re.M,
)
# What a dynamic import is awaited into: a module object or names
# destructured off it, matched against the text just before `import(`.
TS_AWAITED = re.compile(
    r"""(?:const|let|var)\s+(?:(?P<module>[A-Za-z_$][\w$]*)|\{(?P<names>[^}]*)\})"""
    r"""\s*=\s*await\s+$"""
)


class Import(NamedTuple):
    """One TypeScript import: its specifier, whether only types come of
    it, and the names it binds; for a namespace import or a dynamic one
    awaited into a module object, the members read off that object (none
    for a default, bare or unbound dynamic import)."""

    spec: str
    typed: bool
    names: tuple[str, ...] = ()


def _within(path: str, prefixes: Iterable[str]) -> bool:
    """Whether ``path`` is one of ``prefixes`` or below one."""
    return any(path == p or path.startswith(f"{p}/") for p in prefixes)


def _breaks(
    rule: Rule, source: str, target: str, names: Iterable[str]
) -> list[str | None]:
    """What of one import breaks ``rule``: None for the module itself,
    else each forbidden name it imports.

    Args:
        rule (Rule): the rule.
        source (str): the importing module's package-relative path.
        target (str): the imported module's package-relative path.
        names (Iterable[str]): the names the import binds.
    """
    if not _within(source, rule.sources):
        return []
    allowed = {
        item for owner, item in rule.allowed if _within(source, [owner])
    }
    if (
        _within(target, rule.targets)
        and not _within(target, rule.shared)
        and not _within(target, allowed)
    ):
        return [None]
    return [n for n in names if n in rule.names and n not in allowed]


def _judge(
    source: str, target: str, names: Iterable[str], edge: str
) -> dict[str, str]:
    """Every break of one import, keyed by its edge, with the rule's title.

    Args:
        source (str): the importing module's package-relative path.
        target (str): the imported module's package-relative path.
        names (Iterable[str]): the names the import binds.
        edge (str): ``file -> module`` for the import.
    """
    found: dict[str, str] = {}
    names = tuple(names)
    for rule in RULES:
        for name in _breaks(rule, source, target, names):
            found[edge if name is None else f"{edge}:{name}"] = rule.title
    return found


def _absolute(path: Path, node: ast.ImportFrom) -> str:
    """The module a from-import names, a relative one resolved at `path`."""
    if node.level == 0:
        return node.module or ""
    parts = path.relative_to(PY_ROOT.parent).with_suffix("").parts
    base = parts[: len(parts) - node.level]
    return ".".join(base + ((node.module,) if node.module else ()))


def _python_path(module: str) -> str | None:
    """A mirage module's package-relative path, None outside mirage."""
    parts = module.split(".")
    return "/".join(parts[1:]) if parts[0] == "mirage" else None


def _python_name(path: Path) -> str:
    """The dotted import name for a Python module or package."""
    parts = path.relative_to(PY_ROOT.parent).with_suffix("").parts
    return ".".join(parts).removesuffix(".__init__")


@cache
def _python_modules() -> frozenset[str]:
    """Keep Workspace distinct from workspace on case-insensitive disks."""
    return frozenset(_python_name(path) for path in PY_ROOT.rglob("*.py"))


def _python_members(tree: ast.AST, bound: str | None) -> tuple[str, ...]:
    """The attributes a module read off the name ``bound``."""
    if bound is None:
        return ()
    return tuple(
        dict.fromkeys(
            node.attr
            for node in ast.walk(tree)
            if isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == bound
        )
    )


def _literal_import(node: ast.Call) -> str | None:
    """A module loaded by name, for both the direction and cycle checks."""
    if (
        (
            isinstance(node.func, ast.Attribute)
            and node.func.attr == "import_module"
            or isinstance(node.func, ast.Name)
            and node.func.id in ("import_module", "__import__")
        )
        and node.args
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
    ):
        return node.args[0].value
    return None


def python_imports(path: Path, text: str) -> list[tuple[str, tuple[str, ...]]]:
    """Each module ``text`` imports at ``path`` with the names it binds.

    A from-import of a submodule (``from mirage.workspace import mount``)
    imports that submodule. A module bound to a name binds what is read
    off it: ``files.namespace_of`` after ``from mirage.workspace import
    files`` imports ``namespace_of`` as surely as naming it does.

    Args:
        path (Path): the file under ``python/mirage``.
        text (str): its source.
    """
    found: list[tuple[str, tuple[str, ...]]] = []
    tree = ast.parse(text)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            found.extend(
                (alias.name, _python_members(tree, alias.asname))
                for alias in node.names
            )
        elif isinstance(node, ast.ImportFrom):
            module = _absolute(path, node)
            names: list[str] = []
            for alias in node.names:
                sub = f"{module}.{alias.name}"
                if sub in _python_modules():
                    bound = alias.asname or alias.name
                    found.append((sub, _python_members(tree, bound)))
                else:
                    names.append(alias.name)
            if names:
                found.append((module, tuple(names)))
        elif isinstance(node, ast.Call):
            dynamic = _literal_import(node)
            if dynamic is not None:
                found.append((dynamic, ()))
    return found


def python_file_edges(path: Path, text: str) -> dict[str, str]:
    """Each rule break of one Python file, as ``file -> module`` (or
    ``file -> module:name``) to the rule's title.

    Args:
        path (Path): the file under ``python/mirage``.
        text (str): its source.
    """
    rel = path.relative_to(PY_ROOT).with_suffix("")
    parts = rel.parts[:-1] if rel.name == "__init__" else rel.parts
    source = "/".join(parts)
    shown = path.relative_to(ROOT).as_posix()
    found: dict[str, str] = {}
    for module, names in python_imports(path, text):
        target = _python_path(module)
        if target is not None:
            found |= _judge(source, target, names, f"{shown} -> {module}")
    return found


def python_edges() -> dict[str, str]:
    """Every rule break in ``python/mirage``."""
    found: dict[str, str] = {}
    for path in sorted(PY_ROOT.rglob("*.py")):
        found |= python_file_edges(path, path.read_text())
    return found


def _type_checking(node: ast.AST) -> bool:
    return (isinstance(node, ast.Name) and node.id == "TYPE_CHECKING") or (
        isinstance(node, ast.Attribute) and node.attr == "TYPE_CHECKING"
    )


def _python_exports(
    path: Path, tree: ast.Module
) -> dict[str, tuple[str, str]]:
    """The defining module and name behind a lazy barrel's exports."""
    exports: dict[str, tuple[str, str]] = {}
    lazy = any(
        isinstance(node, ast.FunctionDef) and node.name == "__getattr__"
        for node in tree.body
    )
    for node in tree.body:
        target = (
            node.target
            if isinstance(node, ast.AnnAssign)
            else node.targets[0]
            if isinstance(node, ast.Assign) and len(node.targets) == 1
            else None
        )
        if isinstance(target, ast.Name) and target.id == "_EXPORTS":
            assert isinstance(node, (ast.Assign, ast.AnnAssign))
            assert node.value is not None
            table = ast.literal_eval(node.value)
            for module, names in table.items():
                if isinstance(names, str):
                    exports[module] = names, module
                else:
                    exports.update({name: (module, name) for name in names})
        if lazy and (
            isinstance(node, ast.If)
            and _type_checking(node.test)
            or isinstance(node, ast.FunctionDef)
            and node.name == "__getattr__"
        ):
            for imported in ast.walk(node):
                if isinstance(imported, ast.ImportFrom):
                    for alias in imported.names:
                        exports.setdefault(
                            alias.asname or alias.name,
                            (_absolute(path, imported), alias.name),
                        )
    return exports


def _python_dependencies(
    path: Path, node: ast.AST, eager: bool = True
) -> Iterable[tuple[str, tuple[str, ...], bool]]:
    """Imports and literal dynamic loads, retaining deferred/type-only edges."""
    if isinstance(node, ast.Import):
        for alias in node.names:
            yield alias.name, (), eager
        return
    if isinstance(node, ast.ImportFrom):
        yield _absolute(path, node), tuple(a.name for a in node.names), eager
        return
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
        eager = False
    if isinstance(node, ast.If) and _type_checking(node.test):
        for child in node.body:
            yield from _python_dependencies(path, child, False)
        for child in node.orelse:
            yield from _python_dependencies(path, child, eager)
        return
    if isinstance(node, ast.Call):
        module = _literal_import(node)
        if module is not None:
            yield module, (), eager
    for item in ast.iter_child_nodes(node):
        yield from _python_dependencies(path, item, eager)


def python_cycles(sources: dict[Path, str]) -> tuple[set[str], set[str]]:
    """Files on eager import cycles, and on any cycle, in the Python sources.

    A from-import follows the selected lazy export to its defining module;
    importing a sibling submodule does not import every name in its barrel.
    Importing ``p.q.r`` runs the ``__init__`` of each package on the way
    that is not the importer's own, so an eager barrel there is a
    dependency too.
    """
    modules = {_python_name(path): path for path in sources}
    names_of = {path: module for module, path in modules.items()}
    trees = {path: ast.parse(text) for path, text in sources.items()}
    exports = {
        module: _python_exports(path, trees[path])
        for module, path in modules.items()
    }
    values: dict[Path, set[Path]] = defaultdict(set)
    every: dict[Path, set[Path]] = defaultdict(set)
    for path, tree in trees.items():
        barrel = path.name == "__init__.py" and bool(exports[names_of[path]])
        for module, names, eager in _python_dependencies(path, tree):
            if barrel and not eager:
                continue
            targets = {module} if not names else set()
            for name in names:
                seen: set[tuple[str, str]] = set()
                target = module
                while (target, name) not in seen:
                    seen.add((target, name))
                    exported = exports.get(target, {}).get(name)
                    submodule = f"{target}.{name}"
                    if exported is None and submodule in modules:
                        targets.add(submodule)
                        break
                    targets.add(target)
                    if exported is None:
                        break
                    target, name = exported
            own = names_of[path].split(".")
            for target in list(targets):
                parts = target.split(".")
                for depth in range(1, len(parts)):
                    if parts[:depth] != own[:depth]:
                        targets.add(".".join(parts[:depth]))
            for target in targets:
                dependency = modules.get(target)
                if dependency is not None and dependency != path:
                    every[path].add(dependency)
                    if eager:
                        values[path].add(dependency)
    return (
        {p.relative_to(ROOT).as_posix() for p in _cycle_files(values)},
        {p.relative_to(ROOT).as_posix() for p in _cycle_files(every)},
    )


def _ts_files(src: Path) -> list[Path]:
    return sorted(
        path
        for path in src.rglob("*.ts")
        if not path.name.endswith((".test.ts", ".d.ts"))
        and "fixtures" not in path.relative_to(src).parts
    )


@cache
def _typescript_packages() -> dict[str, tuple[Path, dict[str, str]]]:
    """Workspace source roots and package export routes, including adapters."""
    packages: dict[str, tuple[Path, dict[str, str]]] = {}
    for manifest in sorted(TS_ROOT.glob("*/package.json")):
        src = manifest.parent / "src"
        if not src.is_dir():
            continue
        package = json.loads(manifest.read_text())
        exports: dict[str, str] = {}
        for name, entry in package.get("exports", {}).items():
            target = entry if isinstance(entry, str) else entry.get("import")
            if isinstance(target, str) and target.startswith("./dist/"):
                exports[name] = target.removeprefix("./dist/")
        if "." not in exports:
            exports["."] = package.get("main", "./dist/index.js").removeprefix(
                "./dist/"
            )
        packages[package["name"]] = src, exports
    return packages


def _resolve(path: Path, spec: str) -> Path | None:
    """The source module a relative or workspace package specifier names."""
    target: Path | None
    if spec.startswith("."):
        target = (path.parent / spec).resolve()
    else:
        target = None
        for name, (root, exports) in _typescript_packages().items():
            if spec != name and not spec.startswith(f"{name}/"):
                continue
            key = "." + spec[len(name) :]
            route = exports.get(key)
            if route is None:
                for pattern, value in exports.items():
                    if "*" not in pattern:
                        continue
                    before, after = pattern.split("*", 1)
                    if key.startswith(before) and key.endswith(after):
                        matched = key[
                            len(before) : len(key) - len(after) or None
                        ]
                        route = value.replace("*", matched)
                        break
            if route is not None:
                target = root / route
            break
    if target is None:
        return None
    for candidate in (target, target.with_suffix(".ts"), target / "index.ts"):
        if candidate.suffix == ".ts" and candidate.is_file():
            return candidate
    return None


def _bound(clause: str) -> tuple[str, ...]:
    """The names an import or export clause binds from its module."""
    if "{" not in clause:
        return ()
    names: list[str] = []
    for part in clause[clause.index("{") + 1 : clause.rindex("}")].split(","):
        name = part.strip().removeprefix("type ").strip()
        if name:
            names.append(name.split(" as ")[0].strip())
    return tuple(names)


def _members(text: str, bound: str) -> tuple[str, ...]:
    """The members `text` reads off the module object named `bound`."""
    read = re.findall(
        rf"(?<![\w$.]){re.escape(bound)}\s*\??\.\s*([A-Za-z_$][\w$]*)", text
    )
    return tuple(dict.fromkeys(read))


def _module_names(text: str, match: re.Match[str]) -> tuple[str, ...]:
    """What a namespace or awaited dynamic import binds off its module:
    the members read off the object, or the names destructured from it."""
    namespace = re.fullmatch(
        r"\*\s+as\s+([A-Za-z_$][\w$]*)", (match["clause"] or "").strip()
    )
    if namespace:
        return _members(text, namespace[1])
    if not match["dynamic"] or match["query"] or match["member"]:
        return ()
    awaited = TS_AWAITED.search(text[: match.start()])
    if awaited is None:
        return ()
    if awaited["module"]:
        return _members(text, awaited["module"])
    return tuple(
        part.split(":")[0].strip()
        for part in awaited["names"].split(",")
        if part.strip()
    )


def _imports(text: str) -> list[Import]:
    """Read import specifiers, whether they disappear at runtime, and
    the names they bind. With verbatimModuleSyntax, TypeScript emits
    ``import {} from ...`` even for ``import { type A } from ...``."""
    found: list[Import] = []
    for match in TS_SPEC.finditer(text):
        spec = match["spec"] or match["bare"] or match["dynamic"]
        clause = (match["clause"] or "").strip()
        typed = bool(match["type"] or match["query"] or match["member"])
        names = _bound(clause) or _module_names(text, match)
        found.append(Import(spec, typed, names))
    return found


def _ts_path(path: Path) -> str:
    """A TypeScript module's package-relative path, a package's
    ``index.ts`` named by its directory."""
    package, _, *parts = path.relative_to(TS_ROOT).with_suffix("").parts
    if parts and parts[-1] == "index":
        parts.pop()
    prefix = TS_PREFIXES.get(package, package)
    return "/".join([prefix, *parts] if prefix else parts)


def typescript_file_edges(path: Path, text: str) -> dict[str, str]:
    """Each rule break of one TypeScript file, as ``file -> module`` (or
    ``file -> module:name``) to the rule's title. An exception for
    ``file -> type module`` can never excuse a runtime dependency.

    Args:
        path (Path): the file under ``typescript/packages/<pkg>/src``.
        text (str): its source.
    """
    source = _ts_path(path)
    shown = path.relative_to(ROOT).as_posix()
    found: dict[str, str] = {}
    for spec, types_only, names in _imports(text):
        target = _resolve(path, spec)
        if target is None:
            continue
        kind = "type " if types_only else ""
        edge = f"{shown} -> {kind}{target.relative_to(ROOT).as_posix()}"
        found |= _judge(source, _ts_path(target), names, edge)
    return found


def typescript_edges() -> dict[str, str]:
    """Every rule break in core, node and browser, tests, fixtures and
    the helpers only tests import left out."""
    helpers = test_only_modules()
    found: dict[str, str] = {}
    for package in TS_PACKAGES:
        for path in _ts_files(TS_ROOT / package / "src"):
            if path.resolve() not in helpers:
                found |= typescript_file_edges(path, path.read_text())
    return found


def cli_drift(names: set[str]) -> tuple[list[str], list[str]]:
    """The CLI trees ``CLI_SERVICES`` misses, and the entries it holds for
    a tree neither host has.

    Args:
        names (set[str]): the CLI trees the hosts have.
    """
    return sorted(names - set(CLI_SERVICES)), sorted(set(CLI_SERVICES) - names)


def cli_trees() -> set[str]:
    """Every CLI tree on either host."""
    roots = [PY_ROOT / CLI_ROOT] + [
        TS_ROOT / package / "src" / CLI_ROOT for package in TS_PACKAGES
    ]
    return {
        child.name
        for root in roots
        if root.is_dir()
        for child in root.iterdir()
        if child.is_dir() and not child.name.startswith("__")
    }


def _cycle_files(graph: dict[Path, set[Path]]) -> set[Path]:
    """Every file on an import cycle (Tarjan's strongly connected parts)."""
    index: dict[Path, int] = {}
    low: dict[Path, int] = {}
    stack: list[Path] = []
    on_stack: set[Path] = set()
    cyclic: set[Path] = set()
    counter = 0
    for root in list(graph):
        if root in index:
            continue
        work = [(root, iter(graph.get(root, ())))]
        index[root] = low[root] = counter
        counter += 1
        stack.append(root)
        on_stack.add(root)
        while work:
            node, children = work[-1]
            advanced = False
            for child in children:
                if child not in index:
                    index[child] = low[child] = counter
                    counter += 1
                    stack.append(child)
                    on_stack.add(child)
                    work.append((child, iter(graph.get(child, ()))))
                    advanced = True
                    break
                if child in on_stack:
                    low[node] = min(low[node], index[child])
            if advanced:
                continue
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[node])
            if low[node] == index[node]:
                part = []
                while True:
                    member = stack.pop()
                    on_stack.discard(member)
                    part.append(member)
                    if member == node:
                        break
                if len(part) > 1:
                    cyclic.update(part)
    return cyclic


def typescript_cycles(
    sources: dict[Path, str] | None = None,
) -> tuple[set[str], set[str]]:
    """Cycles across every workspace package, including cross-package imports."""
    values: dict[Path, set[Path]] = defaultdict(set)
    every: dict[Path, set[Path]] = defaultdict(set)
    if sources is None:
        sources = {
            path: path.read_text()
            for src, _ in _typescript_packages().values()
            for path in _ts_files(src)
        }
    for path, text in sources.items():
        for spec, types_only, _ in _imports(text):
            target = _resolve(path, spec)
            if target is None:
                continue
            every[path].add(target)
            if not types_only:
                values[path].add(target)
    return (
        {p.relative_to(ROOT).as_posix() for p in _cycle_files(values)},
        {p.relative_to(ROOT).as_posix() for p in _cycle_files(every)},
    )


def _first_party(node: ast.AST) -> bool:
    if isinstance(node, ast.ImportFrom):
        return node.level > 0 or (node.module or "").split(".")[0] == "mirage"
    return isinstance(node, ast.Import) and any(
        alias.name.split(".")[0] == "mirage" for alias in node.names
    )


def python_type_checking(sources: dict[Path, str]) -> set[str]:
    """Modules other than a package barrel that import a Mirage module
    under ``TYPE_CHECKING``, at any depth below the guard: a first-party
    type only the checker may see stands in for an import the module
    should make or a design to fix. A third-party one (an optional extra,
    ``_typeshed``) is left alone; it cannot close a cycle here."""
    return {
        path.relative_to(ROOT).as_posix()
        for path, text in sources.items()
        if path.name != "__init__.py"
        and any(
            isinstance(node, ast.If)
            and _type_checking(node.test)
            and any(
                _first_party(child)
                for statement in node.body
                for child in ast.walk(statement)
            )
            for node in ast.walk(ast.parse(text))
        )
    }


RS_IDENT = r"[A-Za-z_][A-Za-z0-9_]*"
# Comments, string literals and char literals, which may spell a path
# that is not one; a lifetime ('a) has no closing quote and is kept.
RS_NOISE = re.compile(
    r"//[^\n]*"
    r"|/\*.*?\*/"
    r'|(?<![\w])b?r(?P<hashes>#*)".*?"(?P=hashes)'
    r'|(?<![\w])b?"(?:\\.|[^"\\])*"'
    r"|(?<![\w])b?'(?:\\.[^'\n]*|[^\\'\n])'",
    re.S,
)
RS_VISIBILITY = re.compile(r"\bpub\s*\(\s*in\s+[^)]*\)")
RS_USE = re.compile(r"\buse\s+([^;]+);")
RS_INLINE_MOD = re.compile(rf"\bmod\s+({RS_IDENT})\s*\{{")
RS_VALUE = re.compile(
    rf"^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*fn\s+({RS_IDENT})"
    rf"|^(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+({RS_IDENT})",
    re.M,
)
RS_ITEM = re.compile(
    rf"^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*"
    rf"(?:fn|struct|enum|trait|type|const|static|union|mod)\s+({RS_IDENT})",
    re.M,
)
RS_CFG_TEST = re.compile(r"#\[cfg\(test\)\](?:\s*#\[[^\]]*\])*")
RS_PATH = re.compile(
    rf"(?<![\w:$])((?:crate|super|self|{RS_IDENT})(?:\s*::\s*{RS_IDENT})+)"
)


def _rs_trees(tree: str) -> list[list[str]]:
    """The paths one ``use`` tree names, braces and ``self`` expanded and
    ``as`` renames dropped, each as its segments."""
    tree = re.sub(r"\s+", "", re.sub(r"\s+as\s+", "@", tree))
    brace = tree.find("{")
    if brace < 0:
        return [[s for s in tree.split("@")[0].split("::") if s]]
    head = [s for s in tree[:brace].split("::") if s]
    body = tree[brace + 1 : tree.rfind("}")]
    items, depth, item = [], 0, ""
    for ch in body:
        if ch == "," and depth == 0:
            items.append(item)
            item = ""
            continue
        depth += (ch == "{") - (ch == "}")
        item += ch
    items.append(item)
    paths: list[list[str]] = []
    for part in filter(None, items):
        for sub in _rs_trees(part):
            paths.append(head if sub == ["self"] else head + sub)
    return paths


def _rs_modules(
    src: Path, paths: Iterable[Path]
) -> dict[tuple[str, ...], Path]:
    """Each module file of one crate by its path below the crate root;
    a binary root (``main.rs``, ``bin/``) is its own crate and left out."""
    modules: dict[tuple[str, ...], Path] = {}
    for path in paths:
        parts = path.relative_to(src).with_suffix("").parts
        if parts in (("main",),) or parts[0] == "bin":
            continue
        if parts == ("lib",):
            parts = ()
        elif parts[-1] == "mod":
            parts = parts[:-1]
        modules[parts] = path
    return modules


def _rs_closing(text: str) -> dict[int, int]:
    """Each ``{`` offset to its matching ``}`` offset."""
    closing: dict[int, int] = {}
    stack: list[int] = []
    for index, ch in enumerate(text):
        if ch == "{":
            stack.append(index)
        elif ch == "}" and stack:
            closing[stack.pop()] = index
    return closing


def _rs_inline(text: str) -> list[tuple[int, int, str]]:
    """Each inline ``mod name { ... }`` of a file as its span and name."""
    closing = _rs_closing(text)
    spans = []
    for match in RS_INLINE_MOD.finditer(text):
        start = match.end() - 1
        spans.append((start, closing.get(start, len(text)), match[1]))
    return spans


def _rs_without_tests(text: str) -> tuple[str, set[str]]:
    """``text`` with each ``#[cfg(test)]`` item blanked, as the other
    hosts leave their tests out, and the file modules it declares so."""
    closing = _rs_closing(text)
    spans: list[tuple[int, int]] = []
    test_modules: set[str] = set()
    for match in RS_CFG_TEST.finditer(text):
        item = match.end()
        semicolon = text.find(";", item)
        brace = text.find("{", item)
        if semicolon >= 0 and (brace < 0 or semicolon < brace):
            end = semicolon
            declared = re.match(
                rf"\s*(?:pub\S*\s+)?mod\s+({RS_IDENT})\s*;", text[item:]
            )
            if declared:
                test_modules.add(declared[1])
        else:
            end = closing.get(brace, len(text) - 1)
        spans.append((match.start(), end + 1))
    chars = list(text)
    for start, end in spans:
        for index in range(start, end):
            if chars[index] != "\n":
                chars[index] = " "
    return "".join(chars), test_modules


def rust_cycles(sources: dict[Path, str] | None = None) -> set[str]:
    """Files on a module cycle in any crate of the Rust workspace.

    Cargo refuses a cycle between crates but not between the modules of
    one, so this reads each crate's ``use`` trees and the ``crate::``,
    ``super::``, ``self::`` and child-module paths its code spells, and
    resolves each to the module that defines the name. A module-level
    ``use``, private ones included (the crate sees a root's private
    names), is followed to its source, so a name a crate root re-exports
    is no dependency on the root.
    """
    if sources is None:
        sources = {
            path: path.read_text()
            for manifest in sorted((ROOT / "rust").glob("*/Cargo.toml"))
            if (manifest.parent / "src").is_dir()
            for path in sorted((manifest.parent / "src").rglob("*.rs"))
        }
    crates: dict[Path, list[Path]] = defaultdict(list)
    for path in sources:
        parts = path.parts
        crates[Path(*parts[: len(parts) - parts[::-1].index("src")])].append(
            path
        )
    graph: dict[Path, set[Path]] = defaultdict(set)
    for src, paths in crates.items():
        modules = _rs_modules(src, paths)
        texts: dict[tuple[str, ...], str] = {}
        tests: set[tuple[str, ...]] = set()
        for here, path in modules.items():
            text, declared = _rs_without_tests(
                RS_NOISE.sub(
                    lambda m: "\n" * m.group().count("\n"), sources[path]
                )
            )
            texts[here] = RS_VISIBILITY.sub("pub", text)
            tests |= {(*here, name) for name in declared}
        for here in list(modules):
            if any(here[: len(test)] == test for test in tests):
                del modules[here], texts[here]

        def absolute(
            segments: list[str], here: tuple[str, ...]
        ) -> list[str] | None:
            head = segments[0] if segments else ""
            if head == "crate":
                return segments
            if head in ("super", "self"):
                base = list(here)
                rest = segments
                while rest and rest[0] in ("super", "self"):
                    if rest[0] == "super":
                        base = base[:-1]
                    rest = rest[1:]
                return ["crate", *base, *rest]
            if (*here, head) in modules:
                return ["crate", *here, *segments]
            return None

        exports: dict[tuple[str, ...], dict[str, list[str]]] = defaultdict(
            dict
        )
        globs: dict[tuple[str, ...], list[list[str]]] = defaultdict(list)
        items = {
            here: set(RS_ITEM.findall(text)) for here, text in texts.items()
        }
        for here, text in texts.items():
            for match in RS_USE.finditer(text):
                before = text[: match.start()]
                if before.count("{") != before.count("}"):
                    continue
                for segments in _rs_trees(match[1]):
                    full = absolute(segments, here)
                    alias = re.search(rf"\bas\s+({RS_IDENT})\b", match[1])
                    if full is not None and segments[-1] == "*":
                        globs[here].append(full[:-1])
                    if full is None or segments[-1] == "*":
                        continue
                    name = segments[-1]
                    if alias and "{" not in match[1]:
                        name = alias[1]
                    exports[here][name] = full

        def resolve(
            full: list[str],
            seen: frozenset[tuple[tuple[str, ...], str]],
            value: bool,
        ) -> tuple[tuple[str, ...], bool]:
            module: tuple[str, ...] = ()
            rest = full[1:]
            while rest[value:] and (*module, rest[0]) in modules:
                module = (*module, rest[0])
                rest = rest[1:]
            if not rest:
                return module, True
            if (module, rest[0]) in seen:
                return module, False
            seen = seen | {(module, rest[0])}
            alias = exports[module].get(rest[0])
            if alias is not None:
                return resolve(alias + rest[1:], seen, value)
            if rest[0] in items.get(module, ()):
                return module, True
            for source in globs[module]:
                found, defined = resolve(source + rest, seen, value)
                if defined:
                    return found, True
            return module, False

        def target(
            full: list[str],
            seen: frozenset[tuple[tuple[str, ...], str]],
            value: bool = False,
        ) -> tuple[str, ...]:
            return resolve(full, seen, value)[0]

        values = {
            here: {a or b for a, b in RS_VALUE.findall(text)}
            for here, text in texts.items()
        }

        for here, text in texts.items():
            inline = _rs_inline(text)
            path = modules[here]
            children = {
                name[-1] for name in modules if name and name[:-1] == here
            }
            found: list[tuple[int, list[str], bool]] = [
                (match.start(), segments, False)
                for match in RS_USE.finditer(text)
                for segments in _rs_trees(match[1])
            ]
            code = RS_USE.sub(lambda m: " " * len(m.group()), text)
            for match in RS_PATH.finditer(code):
                segments = re.sub(r"\s+", "", match[1]).split("::")
                if segments[0] in ("crate", "super", "self") or (
                    segments[0] in children
                ):
                    called = code[match.end() :].lstrip().startswith("(")
                    found.append((match.start(), segments, called))
            for offset, segments, called in found:
                scope = here + tuple(
                    name
                    for start, end, name in sorted(inline)
                    if start < offset < end
                )
                full = absolute(segments, scope)
                if full is None:
                    continue
                if not called and len(full) > 1:
                    name = full[-1]
                    owner = target(full[:-1], frozenset())
                    called = name in values.get(owner, ()) and not re.search(
                        rf"(?<![\w:]){re.escape(name)}\s*::", code
                    )
                dependency = modules.get(target(full, frozenset(), called))
                if dependency is not None and dependency != path:
                    graph[path].add(dependency)
    return {p.relative_to(ROOT).as_posix() for p in _cycle_files(graph)}


SELFTEST_TS = [
    ("import { a } from './a.ts'", [("./a.ts", False, ("a",))]),
    ("import type { A } from './a.ts'", [("./a.ts", True, ("A",))]),
    (
        "import { type A, type B } from './a.ts'",
        [("./a.ts", False, ("A", "B"))],
    ),
    ("import { a as b, c } from './a.ts'", [("./a.ts", False, ("a", "c"))]),
    ("import d, { e } from './a.ts'", [("./a.ts", False, ("e",))]),
    ("import * as m from './a.ts'", [("./a.ts", False, ())]),
    (
        "import * as m from './a.ts'\nm.b(m.c, m.b)",
        [("./a.ts", False, ("b", "c"))],
    ),
    ("export * from './a.ts'", [("./a.ts", False, ())]),
    ("export { f } from './a.ts'", [("./a.ts", False, ("f",))]),
    ("import './a.ts'", [("./a.ts", False, ())]),
    ("const m = await import('./a.ts')", [("./a.ts", False, ())]),
    (
        "const m = await import('./a.ts')\nm.b()",
        [("./a.ts", False, ("b",))],
    ),
    (
        "const { b, c: d } = await import('./a.ts')",
        [("./a.ts", False, ("b", "c"))],
    ),
    ("import('./a.ts').then(load)", [("./a.ts", False, ())]),
    ("type M = typeof import('./a.ts')", [("./a.ts", True, ())]),
    ("type T = import('./a.ts').T", [("./a.ts", True, ())]),
]

# Planted imports, each with the targets the rules must report for it.
SELFTEST_PY = [
    (
        "commands/builtin/planted.py",
        "from mirage.vfs.base import VFS",
        ["mirage.vfs.base"],
    ),
    (
        "commands/builtin/planted.py",
        "import mirage.cache.context",
        ["mirage.cache.context"],
    ),
    (
        "commands/builtin/planted.py",
        "from ...cache import context",
        ["mirage.cache.context"],
    ),
    (
        "commands/builtin/planted.py",
        "from mirage.workspace import mount",
        ["mirage.workspace.mount"],
    ),
    (
        "commands/builtin/planted.py",
        "from mirage import VFS",
        ["mirage:VFS"],
    ),
    (
        "commands/builtin/planted.py",
        "from mirage.workspace.files import Files, namespace_of",
        ["mirage.workspace.files:namespace_of"],
    ),
    (
        "commands/builtin/planted.py",
        "from mirage.workspace import files\nfiles.namespace_of(files.Files)",
        ["mirage.workspace.files:namespace_of"],
    ),
    (
        "commands/builtin/planted.py",
        "import mirage.workspace.files as files\nfiles.namespace_of(vfs)",
        ["mirage.workspace.files:namespace_of"],
    ),
    (
        "commands/builtin/utils/links.py",
        "from mirage.workspace.files import namespace_of",
        ["mirage.workspace.files:namespace_of"],
    ),
    (
        "commands/cli/builtin/gh/planted.py",
        "from mirage.core.slack.client import SlackClient",
        ["mirage.core.slack.client"],
    ),
    (
        "commands/cli/builtin/gh/planted.py",
        "from mirage.core.api import BackendClient",
        ["mirage.core.api"],
    ),
    (
        "commands/cli/builtin/gh/planted.py",
        "from mirage.core.api.base import BackendClient\n"
        "from mirage.core import render\n"
        "from mirage.core.github.client import GitHubClient\n"
        "from mirage.commands.cli.builtin.git import GIT",
        [],
    ),
    (
        "core/planted.py",
        "from mirage.commands.types import Context",
        ["mirage.commands.types"],
    ),
    (
        "auth/planted.py",
        "from mirage.core.api.base import BackendClient\n"
        "from mirage.core.api.http import HTTPClient\n"
        "from mirage.core.github.config import GhConfig\n"
        "from mirage.core.slack.client import SlackClient\n"
        "from mirage.workspace import files\n"
        "from mirage.vfs.base import VFS\n"
        "from mirage.vfs.secrets import reveal_secret\n"
        "from mirage import Workspace\n"
        "importlib.import_module('mirage.core.github.transport')",
        [
            "mirage.core.api.base",
            "mirage.core.api.http",
            "mirage.core.github.config",
            "mirage.core.slack.client",
            "mirage.workspace.files",
            "mirage.vfs.base",
            "mirage.vfs.secrets",
            "mirage",
            "mirage.core.github.transport",
        ],
    ),
    (
        "auth/oauth/planted.py",
        "from mirage.core.api.client import api_request\n"
        "from mirage.secrets.schema import reveal_secret\n"
        "from mirage.auth.oauth.refresh import TokenManager",
        [],
    ),
]
SELFTEST_TS_RULES = [
    (
        "core/src/commands/builtin/generic/planted.ts",
        "import { namespaceOf } from '../../../workspace/files.ts'",
        ["typescript/packages/core/src/workspace/files.ts:namespaceOf"],
    ),
    (
        "core/src/commands/builtin/generic/planted.ts",
        "import * as files from '../../../workspace/files.ts'\n"
        "files.namespaceOf(ctx.vfs)",
        ["typescript/packages/core/src/workspace/files.ts:namespaceOf"],
    ),
    (
        "core/src/commands/builtin/generic/planted.ts",
        "const files = await import('../../../workspace/files.ts')\n"
        "files.namespaceOf(ctx.vfs)",
        ["typescript/packages/core/src/workspace/files.ts:namespaceOf"],
    ),
    (
        "core/src/commands/builtin/utils/links.ts",
        "import { namespaceOf } from '../../../workspace/files.ts'",
        ["typescript/packages/core/src/workspace/files.ts:namespaceOf"],
    ),
    (
        "core/src/commands/builtin/generic/planted.ts",
        "import type { VFS } from '../../../vfs/base.ts'",
        ["type typescript/packages/core/src/vfs/base.ts"],
    ),
    (
        "node/src/commands/planted.ts",
        "import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'",
        ["typescript/packages/core/src/vfs/ram/ram.ts"],
    ),
    (
        "core/src/commands/cli/builtin/gh/planted.ts",
        "import { SlackClient } from '../../../../core/slack/client.ts'",
        ["typescript/packages/core/src/core/slack/client.ts"],
    ),
    (
        "core/src/commands/cli/builtin/trello/planted.ts",
        "import { jsonBytes } from '../../../../core/render/json.ts'\n"
        "import type { BackendClient } from '../../../../core/api/base.ts'\n"
        "import { TrelloClient } from '../../../../core/trello/client.ts'",
        [],
    ),
    (
        "core/src/auth/planted.ts",
        "import { HTTPConfig } from '../core/api/config.ts'\n"
        "import { secretStr } from '../vfs/secrets.ts'\n"
        "import type { SlackClient } from '../core/slack/client.ts'\n"
        "import { Command } from '../commands/types.ts'\n"
        "await import('../workspace/files.ts')\n"
        "import '@struktoai/mirage-server'",
        [
            "typescript/packages/core/src/core/api/config.ts",
            "typescript/packages/core/src/vfs/secrets.ts",
            "type typescript/packages/core/src/core/slack/client.ts",
            "typescript/packages/core/src/commands/types.ts",
            "typescript/packages/core/src/workspace/files.ts",
            "typescript/packages/server/src/index.ts",
        ],
    ),
    (
        "core/src/auth/oauth/planted.ts",
        "import { apiRequest } from '../../core/api/client.ts'\n"
        "import { secretStr } from '../../secrets/schema.ts'",
        [],
    ),
    (
        "core/src/vfs/planted.ts",
        "import type { Command } from '../commands/types.ts'\n"
        "import { type Context } from '../commands/types.ts'",
        [
            "type typescript/packages/core/src/commands/types.ts",
            "typescript/packages/core/src/commands/types.ts",
        ],
    ),
]


def _targets(edges: dict[str, str]) -> list[str]:
    return sorted(edge.split(" -> ", 1)[1] for edge in edges)


def _selftest_cycles() -> int:
    """Plant eager, type-only, deferred, barrel and cross-package cycles."""
    failed = 0
    a, b = PY_ROOT / "planted/a.py", PY_ROOT / "planted/b.py"
    pair = {p.relative_to(ROOT).as_posix() for p in (a, b)}
    for imported, eager in (
        ("from .b import B", True),
        ("if TYPE_CHECKING:\n    from .b import B", False),
        ("if typing.TYPE_CHECKING:\n    from .b import B", False),
        ("def load():\n    from .b import B", False),
        ("importlib.import_module('mirage.planted.b')", True),
    ):
        got = python_cycles({a: imported, b: "from .a import A"})
        want = (pair if eager else set(), pair)
        if got != want:
            print(f"  selftest: Python cycle {imported!r}: {got}, want {want}")
            failed += 1
    barrel = PY_ROOT / "planted/__init__.py"
    for exports in (
        "_EXPORTS = {'mirage.planted.b': ('B',)}",
        "_EXPORTS = {'B': 'mirage.planted.b'}",
        "_EXPORTS = {'mirage.planted.b': ('B',)}\n"
        "__getattr__ = lazy_exports(__name__, _EXPORTS)",
        "if TYPE_CHECKING:\n    from .b import B as Exported\n"
        "def __getattr__(name):\n    return B",
        "def __getattr__(name):\n    from .b import B\n    return B",
    ):
        name = "Exported" if "Exported" in exports else "B"
        sources = {
            a: f"from mirage.planted import {name}",
            b: "from .a import A",
            barrel: exports,
        }
        runtime, every = python_cycles(sources)
        if runtime != pair or not pair <= every:
            print(f"  selftest: lazy barrel cycle lost: {exports!r}")
            failed += 1
    sources = {
        a: "from mirage.planted import b",
        b: "",
        barrel: "from .a import A",
    }
    if python_cycles(sources) != (set(), set()):
        print("  selftest: a sibling submodule was mistaken for its barrel")
        failed += 1
    leaf = PY_ROOT / "planted/leaf.py"
    other = PY_ROOT / "other.py"
    knot = {p.relative_to(ROOT).as_posix() for p in (barrel, a, other)}
    for init, want in (
        ("from .a import A", (set(), knot)),
        (
            "if TYPE_CHECKING:\n    from .a import A\n"
            "_EXPORTS = {'mirage.planted.a': ('A',)}",
            (set(), set()),
        ),
    ):
        sources = {
            barrel: init,
            a: "if TYPE_CHECKING:\n    from mirage.other import O",
            leaf: "",
            other: "from mirage.planted.leaf import L",
        }
        got = python_cycles(sources)
        if got != want:
            print(f"  selftest: package init {init!r}: {got}, want {want}")
            failed += 1
    nested = PY_ROOT / "planted/nested.py"
    guarded = python_type_checking(
        {
            a: "if TYPE_CHECKING:\n    from .b import B",
            b: "if TYPE_CHECKING:\n    from pymongo import MongoClient",
            barrel: "if TYPE_CHECKING:\n    from .a import A",
            nested: "if TYPE_CHECKING:\n    try:\n        from mirage.x import X\n"
            "    except ImportError:\n        pass",
            leaf: "if TYPE_CHECKING:\n    pass\nelse:\n    from mirage.x import X",
        }
    )
    if guarded != {p.relative_to(ROOT).as_posix() for p in (a, nested)}:
        print(f"  selftest: TYPE_CHECKING outside a barrel read as {guarded}")
        failed += 1
    crate = ROOT / "rust/planted/src"
    lib, ra, rb = crate / "lib.rs", crate / "a.rs", crate / "b.rs"
    rust_pair = {p.relative_to(ROOT).as_posix() for p in (ra, rb)}
    for a_text, b_text, expected in (
        ("use crate::b::B;", "use crate::a::A;", rust_pair),
        (
            "use crate::{\n    b::{self, B},\n};",
            "pub fn f() { super::a::g() }",
            rust_pair,
        ),
        ("fn f() { crate::b::g() }", "use super::a::A as Renamed;", rust_pair),
        ("use crate::B;", "use crate::a::A;", rust_pair),
        (
            "mod inner {\n    use super::super::b::B;\n}",
            "use crate::a::A;",
            rust_pair,
        ),
        (
            '// use crate::b::B;\nconst S: &str = "crate::b::B";',
            "use crate::a::A;",
            set(),
        ),
        (
            "macro_rules! m { () => { $crate::b::g() } }",
            "use crate::a::A;",
            set(),
        ),
        (
            "#[cfg(test)]\nmod tests {\n    use crate::b::B;\n}",
            "use crate::a::A;",
            set(),
        ),
        ("pub(in crate::b) struct A;", "use crate::a::A;", set()),
    ):
        cyclic = rust_cycles(
            {lib: "pub use b::B;\nmod a;\nmod b;", ra: a_text, rb: b_text}
        )
        if cyclic != expected:
            print(f"  selftest: Rust cycle {a_text!r} / {b_text!r}: {cyclic}")
            failed += 1
    cyclic = rust_cycles(
        {
            lib: "pub fn b() {}\nmod a;\nmod b;",
            ra: "fn f() {\n    crate::b();\n}",
            rb: "use crate::a::A;",
        }
    )
    if cyclic:
        print(f"  selftest: a call of a root fn read as its module: {cyclic}")
        failed += 1
    cyclic = rust_cycles(
        {
            lib: "mod a;\nmod t;\npub use a::A;\npub use t::*;",
            ra: "use crate::T;\npub struct A;",
            crate / "t.rs": "pub struct T;",
        }
    )
    if cyclic:
        print(
            f"  selftest: a name a glob re-export brings read as the root: {cyclic}"
        )
        failed += 1
    rc = crate / "c.rs"
    cyclic = rust_cycles(
        {
            lib: "mod a;\nmod b;\nmod c;\npub use a::*;\npub use c::*;",
            ra: "pub struct A;",
            rb: "use crate::C;\npub struct B;",
            rc: "use crate::b::B;\npub struct C;",
        }
    )
    expected = {p.relative_to(ROOT).as_posix() for p in (rb, rc)}
    if cyclic != expected:
        print(f"  selftest: a name the second glob re-export brings: {cyclic}")
        failed += 1
    for use, expected in (("b()", set()), ("b::g()", rust_pair)):
        cyclic = rust_cycles(
            {
                lib: "pub fn b() {}\nmod a;\nmod b;",
                ra: f"use crate::b;\nfn f() {{\n    {use};\n}}",
                rb: "use crate::a::A;",
            }
        )
        if cyclic != expected:
            print(
                f"  selftest: an import of fn and module b used as {use}: {cyclic}"
            )
            failed += 1
    for root in ("use b::B;", "fn f() {\n    use b::B;\n}\npub struct B;"):
        cyclic = rust_cycles(
            {
                lib: f"{root}\nmod a;\nmod b;",
                ra: "use crate::B;",
                rb: "use crate::a::A;",
            }
        )
        expected = (
            rust_pair
            if root.startswith("use")
            else rust_pair | {lib.relative_to(ROOT).as_posix()}
        )
        if cyclic != expected:
            print(f"  selftest: Rust root re-export {root!r}: {cyclic}")
            failed += 1
    ts_a = TS_ROOT / "core/src/index.ts"
    ts_b = TS_ROOT / "server/src/index.ts"
    ts_pair = {p.relative_to(ROOT).as_posix() for p in (ts_a, ts_b)}
    for prefix in ("", "type "):
        got = typescript_cycles(
            {
                ts_a: f"import {prefix}{{ B }} from '@struktoai/mirage-server'",
                ts_b: "import { A } from '@struktoai/mirage-core'",
            }
        )
        want = (set() if prefix else ts_pair, ts_pair)
        if got != want:
            print(f"  selftest: cross-package cycle {got}, want {want}")
            failed += 1
    return failed


def selftest() -> int:
    """Check the import readers against each form they must tell apart,
    and every rule against imports planted to break it or not."""
    failed = _selftest_cycles()
    for text, want in SELFTEST_TS:
        got = _imports(text)
        if got != want:
            print(f"  selftest: {text!r} read as {got}, want {want}")
            failed += 1
    node = ast.parse("from ...commands import x").body[0]
    assert isinstance(node, ast.ImportFrom)
    got_py = _absolute(PY_ROOT / "core" / "a" / "b.py", node)
    if got_py != "mirage.commands":
        print(f"  selftest: a relative import read as {got_py!r}")
        failed += 1
    planted: dict[str, str] = {}
    for rel, text, want in SELFTEST_PY:
        edges = python_file_edges(PY_ROOT / rel, text)
        planted |= edges
        if _targets(edges) != sorted(want):
            print(
                f"  selftest: {rel}: {text!r} broke {_targets(edges)}, want {want}"
            )
            failed += 1
    for rel, text, want in SELFTEST_TS_RULES:
        edges = typescript_file_edges(TS_ROOT / rel, text)
        planted |= edges
        if _targets(edges) != sorted(want):
            print(
                f"  selftest: {rel}: {text!r} broke {_targets(edges)}, want {want}"
            )
            failed += 1
    excused = json.loads(EXCEPTIONS.read_text())["edges"]
    if not set(planted) - set(excused):
        print("  selftest: --strict would pass the planted violations")
        failed += 1
    if cli_drift({"gh", "planted"}) != (
        ["planted"],
        sorted(set(CLI_SERVICES) - {"gh"}),
    ):
        print("  selftest: a CLI tree with no service map went unreported")
        failed += 1
    print(f"selftest: {failed} failed")
    return 1 if failed else 0


def main() -> int:
    # Each rule break that predates its rule is excused with its reason in
    # import_exceptions.json. --strict fails on a new break, on an excuse
    # whose edge is gone, on a CLI tree the service map misses, on any
    # runtime import cycle, and when the files on any import cycles move
    # off their baseline in either direction.
    parser = argparse.ArgumentParser()
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args()
    if args.selftest:
        return selftest()
    exceptions = json.loads(EXCEPTIONS.read_text())
    excused: dict[str, str] = exceptions["edges"]
    edges = python_edges() | typescript_edges()
    unexcused = sorted(set(edges) - set(excused))
    stale = sorted(set(excused) - set(edges))
    unmapped, unused = cli_drift(cli_trees())
    py_sources = {path: path.read_text() for path in PY_ROOT.rglob("*.py")}
    py_runtime, py_every = python_cycles(py_sources)
    guarded = python_type_checking(py_sources)
    ts_runtime, ts_every = typescript_cycles()
    rs_every = rust_cycles()
    runtime = py_runtime | ts_runtime
    every = py_every | ts_every
    baseline = exceptions["cycle_files"]
    rs_baseline = exceptions["rust_cycle_files"]
    for edge in unexcused:
        print(f"  {edges[edge]}: {edge}")
    for edge in stale:
        print(f"  stale excuse (edge is gone, drop it): {edge}")
    for name in unmapped:
        print(f"  CLI tree with no entry in CLI_SERVICES: {name}")
    for name in unused:
        print(f"  CLI_SERVICES entry for a tree neither host has: {name}")
    for path in sorted(runtime):
        print(f"  on a runtime import cycle: {path}")
    for path in sorted(every - runtime):
        print(f"  on a type-only or deferred import cycle: {path}")
    for path in sorted(guarded):
        print(f"  imports a Mirage module under TYPE_CHECKING: {path}")
    if len(rs_every) != rs_baseline:
        for path in sorted(rs_every):
            print(f"  on a Rust module cycle: {path}")
    keys = {rule.title: rule.key for rule in RULES}
    held = Counter(keys[edges[edge]] for edge in edges if edge in excused)
    print()
    for key in dict.fromkeys(rule.key for rule in RULES):
        print(f"rule {key}: {held[key]} excused")
    print(f"unexcused rule breaks: {len(unexcused)} (baseline 0)")
    print(f"files on runtime import cycles: {len(runtime)} (baseline 0)")
    print(f"Python files on any import cycles: {len(py_every)}")
    print(f"TypeScript files on any import cycles: {len(ts_every)}")
    print(f"files on any import cycles: {len(every)} (baseline {baseline})")
    print(
        "Python modules importing Mirage under TYPE_CHECKING: "
        f"{len(guarded)} (baseline 0)"
    )
    print(
        f"Rust files on module cycles: {len(rs_every)} (baseline {rs_baseline})"
    )
    failed = bool(
        unexcused
        or stale
        or unmapped
        or unused
        or runtime
        or guarded
        or len(every) != baseline
        or len(rs_every) != rs_baseline
    )
    return 1 if args.strict and failed else 0


if __name__ == "__main__":
    sys.exit(main())
