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
import os
import re
import sys
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent
SPEC = Path(os.environ.get("MIRAGE_SPEC_DIR", ROOT / ".cache" / "spec"))
PYTHON = SPEC / "python" / "general"
TYPESCRIPT = [
    SPEC / "typescript" / "node" / "general",
    SPEC / "typescript" / "browser" / "general",
]
PYTHON_VFS_COMMANDS = SPEC / "python" / "vfs_commands"
TYPESCRIPT_VFS_COMMANDS = [
    SPEC / "typescript" / "node" / "vfs_commands",
    SPEC / "typescript" / "browser" / "vfs_commands",
]
EXCEPTIONS = ROOT / "scripts" / "parity" / "parity_exceptions.json"
HTTP_SPEC = ROOT / "docs" / "openapi.yaml"
HTTP_DAEMON = SPEC / "python" / "openapi.json"
HTTP_TYPESCRIPT = SPEC / "typescript" / "node" / "http_routes.json"
ENTRY_TYPES = [
    SPEC / "python" / "entry_types.json",
    SPEC / "typescript" / "node" / "entry_types.json",
]
# How a server takes and keeps a setting, and the default it shows for one.
ENTRY_FIELD_KEYS = (
    "type",
    "options",
    "required",
    "secret",
    "group",
    "default",
)
HTTP_METHODS = (
    "get",
    "put",
    "post",
    "delete",
    "patch",
    "head",
    "options",
    "trace",
)
HTTP_PROTOCOL_ROUTES = {
    "GET /v1/workspaces/{}/mcp": "MCP streamable HTTP, documented on the MCP page",
    "POST /v1/workspaces/{}/mcp": "MCP streamable HTTP, documented on the MCP page",
    "DELETE /v1/workspaces/{}/mcp": "MCP streamable HTTP, documented on the MCP page",
    "POST /v1/workspaces/{}/rpc": "JSON-RPC, documented on the RPC page",
}

BY_VFS = "_meta.by_vfs"
BY_VFS_KEYS = "_meta.by_vfs.keys"
NODE_ONLY_CLIS = {"hf", "himalaya"}


def spec_fields(py: dict[str, Any], ts: dict[str, Any]) -> list[str]:
    """Every top-level spec key either side emits, ``_meta`` excluded.

    A union rather than a fixed allowlist: python dumps with
    ``asdict(spec)``, so a new ``CommandSpec`` field appears on its own,
    while the typescript side serializes through hand-written literals and
    would not. An allowlist hid that asymmetry — both spec-drift gates
    still pass, because each tree regenerates byte-identically, and parity
    never looked at the new key.

    Args:
        py (dict[str, Any]): the python spec payload.
        ts (dict[str, Any]): the typescript spec payload.
    """
    return sorted((set(py) | set(ts)) - {"_meta"})


def meta_fields(py_meta: dict[str, Any], ts_meta: dict[str, Any]) -> list[str]:
    """Every ``_meta`` key either side emits, ``by_vfs`` excluded.

    Args:
        py_meta (dict[str, Any]): the python ``_meta`` block.
        ts_meta (dict[str, Any]): the typescript ``_meta`` block.
    """
    return sorted((set(py_meta) | set(ts_meta)) - {"by_vfs"})


def load_vfs_trees() -> dict[str, dict[str, Any]]:
    """The three ``vfs.json`` payloads, or a SystemExit naming the
    generator that has not been run."""
    trees = {
        "python": SPEC / "python" / "vfs.json",
        "node": SPEC / "typescript" / "node" / "vfs.json",
        "browser": SPEC / "typescript" / "browser" / "vfs.json",
    }
    loaded: dict[str, dict[str, Any]] = {}
    for tree, path in trees.items():
        if not path.is_file():
            raise SystemExit(
                f"missing {path}\nrun scripts/gen_specs.py and "
                "typescript/scripts/gen-specs.ts first"
            )
        loaded[tree] = json.loads(path.read_text())
    return loaded


def cli_differences(py: Any, ts: Any, path: str) -> list[str]:
    """Locate grammar and binding drift without dumping an entire tree.

    Args:
        py (Any): the Python JSON value.
        ts (Any): the TypeScript JSON value.
        path (str): the command, argument or binding being compared.
    """
    if isinstance(py, dict) and isinstance(ts, dict):
        differences = []
        for key in sorted(py.keys() | ts.keys()):
            if key not in py or key not in ts:
                differences.append(f"{path}.{key}: missing in one host")
            else:
                differences.extend(
                    cli_differences(py[key], ts[key], f"{path}.{key}")
                )
        return differences
    if isinstance(py, list) and isinstance(ts, list):
        if len(py) != len(ts):
            return [
                f"{path}: python has {len(py)} entries, typescript has {len(ts)}"
            ]
        return [
            difference
            for index, (left, right) in enumerate(zip(py, ts))
            for difference in cli_differences(left, right, f"{path}[{index}]")
        ]
    if py != ts:
        return [f"{path}: python={py!r} typescript={ts!r}"]
    return []


def check_cli_specs(trees: dict[str, dict[str, Any]]) -> list[str]:
    """Compare every bundled CLI and shared runtime variant.

    Args:
        trees (dict[str, dict[str, Any]]): the generated host manifests.
    """
    missing = [
        host for host, tree in trees.items() if not tree.get("cli_specs")
    ]
    if missing:
        return [f"CLI manifests missing for {missing}; regenerate both hosts"]
    py = trees["python"]["cli_specs"]
    variants = {host: trees[host]["cli_specs"] for host in ("node", "browser")}
    ts_names = set(variants["node"])
    failures = []
    if set(py) != ts_names:
        failures.append(
            f"CLI inventory: python-only={sorted(set(py) - ts_names)}, "
            f"typescript-only={sorted(ts_names - set(py))}"
        )
    browser_names = set(variants["browser"])
    expected_browser = ts_names - NODE_ONLY_CLIS
    if browser_names != expected_browser:
        failures.append(
            "CLI inventory: "
            f"browser-missing={sorted(expected_browser - browser_names)}, "
            f"browser-only={sorted(browser_names - expected_browser)}"
        )
    for host, programs in variants.items():
        for name in sorted(py.keys() & programs.keys()):
            failures.extend(
                cli_differences(
                    py[name], programs[name], f"CLI {name} ({host})"
                )
            )
    return failures


def check_shell_specs(trees: dict[str, dict[str, Any]]) -> list[str]:
    """Compare the shell's own specs, both synopsis tables (what
    ``help``, ``NAME --help``, ``man`` and the usage lines print) and
    the line facts each command declares.

    Args:
        trees (dict[str, dict[str, Any]]): the generated host manifests.
    """
    failures = []
    for key in ("shell_specs", "synopses", "facts"):
        missing = [host for host, tree in trees.items() if key not in tree]
        if missing:
            failures.append(f"{key} missing for {missing}; regenerate them")
            continue
        for host in ("node", "browser"):
            failures.extend(
                cli_differences(
                    trees["python"][key], trees[host][key], f"{key} ({host})"
                )
            )
    return failures


def check_cli_config(trees: dict[str, dict[str, Any]], key: str) -> list[str]:
    """Compare the fields a ``cli: mcp`` or ``cli: openapi`` entry's
    config takes, per model: which are required and the values an enum
    allows.

    Args:
        trees (dict[str, dict[str, Any]]): the generated host manifests.
        key (str): the manifest key for one generated CLI.
    """
    missing = [host for host, tree in trees.items() if key not in tree]
    if missing:
        return [f"{key} missing for {missing}; regenerate them"]
    return [
        difference
        for host in ("node", "browser")
        for difference in cli_differences(
            trees["python"][key], trees[host][key], f"{key} ({host})"
        )
    ]


def merge_variants(
    loaded: dict[str, dict[str, Any]], key: str, language_only: set[str]
) -> dict[str, Any]:
    """One typescript view of ``key``, node's entry winning over browser's.

    Where only one runtime carries a real entry — the browser registers
    ``email`` solely to explain that it cannot serve it, so its
    capabilities dump as null — the runtime that can actually
    mount the backend is the one worth comparing against python.

    Preferring node is only safe because ``check_variant_facts`` has
    already failed on any name the two runtimes describe differently.
    Without it the preference silently hid a divergence rather than
    resolving one: the fifteen browser S3-family VFS declared
    neither ``sizes_always_known`` nor ``storage_location`` while their node
    twins declared both, and python matched node, so the whole
    python-versus-typescript comparison passed.

    Args:
        loaded (dict[str, dict[str, Any]]): the three VFS trees.
        key (str): the payload key to merge, e.g. ``"capabilities"``.
        language_only (set[str]): names with no counterpart to compare.
    """
    out: dict[str, Any] = {}
    for tree in ("node", "browser"):
        for name, entry in loaded[tree].get(key, {}).items():
            if name in language_only:
                continue
            if out.get(name) is None:
                out[name] = entry
    return out


def check_variant_facts(
    loaded: dict[str, dict[str, Any]],
    key: str,
    allowed: dict[str, dict[str, str]],
    used: set[str],
) -> list[str]:
    """Node against browser for one VFS-fact table.

    A backend both runtimes register is one backend, and it should not
    behave differently depending on which package mounted it. Nothing
    compared the two: ``compare_variants`` only sees the command specs,
    and ``merge_variants`` resolves the tables by preferring node, which
    turns a divergence into a silently discarded value.

    A ``null`` entry is a runtime declining to serve the backend at all,
    which is a membership fact ``check_vfs_names`` already covers.

    Args:
        loaded (dict[str, dict[str, Any]]): the three VFS trees.
        key (str): the payload key to compare, e.g. ``"capabilities"``.
        allowed (dict[str, dict[str, str]]): per-VFS keys whose
            divergence is documented, each mapped to its reason.
        used (set[str]): collects the exemptions that fired.
    """
    node = loaded["node"].get(key, {})
    browser = loaded["browser"].get(key, {})
    failures: list[str] = []
    for name in sorted(set(node) & set(browser)):
        a, b = node[name], browser[name]
        if a is None or b is None:
            continue
        exempt = allowed.get(name, {})
        for field in sorted(set(a) | set(b)):
            if a.get(field) == b.get(field):
                continue
            if field in exempt:
                used.add(f"{key}:{name}:{field}")
                continue
            failures.append(
                f"{key}[{name}].{field}: typescript node="
                f"{a.get(field)!r} browser={b.get(field)!r}"
            )
    return failures


def check_capabilities(
    loaded: dict[str, dict[str, Any]],
    expansions: dict[str, list[str]],
    language_only: set[str],
    allowed: dict[str, dict[str, str]],
    used: set[str],
) -> list[str]:
    """Per-VFS behavior values: TTLs, caching, snapshot support.

    Compare defaults that affect behavior after a backend is mounted.

    Args:
        loaded (dict[str, dict[str, Any]]): the three VFS trees.
        expansions (dict[str, list[str]]): python alias table.
        language_only (set[str]): names present in one runtime only.
        allowed (dict[str, dict[str, str]]): per-VFS keys whose
            divergence is documented, each mapped to its reason.
        used (set[str]): collects the exemptions that fired.
    """
    py: dict[str, Any] = {}
    for name, entry in loaded["python"].get("capabilities", {}).items():
        for alias in expansions.get(name, [name]):
            py[alias] = entry
    ts = merge_variants(loaded, "capabilities", language_only)
    failures = _membership(py, ts, language_only, "capabilities")
    for name in sorted(set(py) & set(ts)):
        a, b = py[name], ts[name]
        if b is None:
            failures.append(
                f"capabilities[{name}]: python builds it, no "
                f"typescript runtime does"
            )
            continue
        exempt = allowed.get(name, {})
        for key in sorted(set(a) | set(b)):
            if a.get(key) == b.get(key):
                continue
            if key in exempt:
                used.add(f"{name}:{key}")
                continue
            if key == "functions":
                only_py = sorted(set(a[key]) - set(b[key]))
                only_ts = sorted(set(b[key]) - set(a[key]))
                failures.append(
                    f"capabilities[{name}].functions: "
                    f"python-only={only_py} typescript-only={only_ts}"
                )
                continue
            failures.append(
                f"capabilities[{name}].{key}: "
                f"python={a.get(key)!r} typescript={b.get(key)!r}"
            )
    return failures


def snake_to_camel(snake: str) -> str:
    """Reimplement ``snakeToCamel`` from ``utils/normalize.ts``.

    Args:
        snake (str): the python-side wire name.

    Returns:
        str: the camelCase spelling ``normalizeFields`` produces by default.
    """
    parts = snake.split("_")
    return parts[0] + "".join(
        part[:1].upper() + part[1:] for part in parts[1:]
    )


def shown_name(field: str, rename: dict[str, str]) -> str:
    """Reimplement ``configName`` from ``server/src/resources/fields.ts``:
    the name the TypeScript server shows a config field under.

    Args:
        field (str): the TypeScript field.
        rename (dict[str, str]): the rename map its schema registers.
    """
    for wire, target in rename.items():
        if target == field:
            return wire
    snake = re.sub("[A-Z]", lambda m: f"_{m[0].lower()}", field)
    reached = rename.get(snake, snake_to_camel(snake))
    return snake if reached == field else field


def _fold(name: str) -> str:
    return name.replace("_", "").lower()


def check_configs(
    loaded: dict[str, dict[str, Any]],
    expansions: dict[str, list[str]],
    language_only: set[str],
    allowed: dict[str, dict[str, str]],
    used: set[str],
) -> list[str]:
    """Per-VFS config field sets: what a mount can be told.

    Python dumps its pydantic wire names; TypeScript dumps the zod shape
    behind each ``normalize*Config`` entry point plus the rename map the entry
    point applies, and whether the entry point validates at all. A python wire
    name has to land on a TypeScript field through the rename map or
    ``snakeToCamel`` with the same requiredness, every TypeScript field has
    to be reachable from some python name and to show under one, and every
    entry point has to parse.
    Node against browser is deliberately not compared here: the browser
    S3 family authenticates with a presigned-URL provider where node holds
    credentials, so the two runtimes' configs differ by design and the
    node entry -- the one that mirrors python -- is the one compared.

    Exemptions are keyed by VFS then by field, spelled either way
    (``refreshFn`` or ``refresh_fn``); ``validates`` exempts an entry point
    that does not parse.

    Args:
        loaded (dict[str, dict[str, Any]]): the three VFS trees.
        expansions (dict[str, list[str]]): python alias table.
        language_only (set[str]): names present in one runtime only.
        allowed (dict[str, dict[str, str]]): per-VFS keys whose
            divergence is documented, each mapped to its reason.
        used (set[str]): collects the exemptions that fired.
    """
    py: dict[str, Any] = {}
    for name, entry in loaded["python"].get("configs", {}).items():
        for alias in expansions.get(name, [name]):
            py[alias] = entry
    ts = merge_variants(loaded, "configs", language_only)
    failures = _membership(py, ts, language_only, "configs")

    def exempt(name: str, key: str) -> bool:
        table = {_fold(k): k for k in allowed.get(name, {})}
        hit = table.get(_fold(key))
        if hit is None:
            return False
        used.add(f"configs:{name}:{hit}")
        return True

    for name in sorted(set(py) & set(ts)):
        a, b = py[name], ts[name]
        if a is None and b is None:
            continue
        if a is None or b is None:
            if exempt(name, "config"):
                continue
            side = "python" if a is None else "typescript"
            failures.append(
                f"configs[{name}]: {side} declares no config "
                "class while the other side validates one"
            )
            continue
        if not b.get("validates", False) and not exempt(name, "validates"):
            failures.append(
                f"configs[{name}]: the typescript normalizer "
                "does not parse its schema"
            )
        rename: dict[str, str] = b.get("rename", {})
        ts_fields: dict[str, Any] = b.get("fields", {})
        reached: set[str] = set()
        for wire, meta in sorted(a["fields"].items()):
            target = rename.get(wire, snake_to_camel(wire))
            reached.add(target)
            if target not in ts_fields:
                if exempt(name, wire):
                    continue
                failures.append(
                    f"configs[{name}].{wire}: python declares it, "
                    f"no typescript field answers to {target!r}"
                )
                continue
            if bool(meta["required"]) != bool(ts_fields[target]["required"]):
                if exempt(name, wire):
                    continue
                failures.append(
                    f"configs[{name}].{wire}: required python="
                    f"{meta['required']!r} typescript="
                    f"{ts_fields[target]['required']!r}"
                )
        for field in sorted(set(ts_fields) - reached):
            if exempt(name, field):
                continue
            failures.append(
                f"configs[{name}].{field}: typescript declares it, "
                "no python wire name reaches it"
            )
        for field in sorted(set(ts_fields) & reached):
            shown = shown_name(field, rename)
            if shown in a["fields"] or exempt(name, field):
                continue
            failures.append(
                f"configs[{name}].{field}: typescript shows it as {shown!r}, "
                "a name python does not declare; a second name a config may "
                "use goes under the schema's aliases"
            )
    return failures


def _membership(
    py: dict[str, Any], ts: dict[str, Any], language_only: set[str], label: str
) -> list[str]:
    only_py = sorted(set(py) - set(ts) - language_only)
    only_ts = sorted(set(ts) - set(py) - language_only)
    failures: list[str] = []
    if only_py:
        failures.append(f"{label} only in python: {only_py}")
    if only_ts:
        failures.append(f"{label} only in typescript: {only_ts}")
    return failures


def check_vfs_names(
    loaded: dict[str, dict[str, Any]],
    language_only: set[str],
    expansions: dict[str, list[str]],
    unconstructible: dict[str, dict[str, str]],
) -> list[str]:
    """Registry membership, the surface the command specs cannot see.

    The registry and the command tables are maintained independently.
    Check that each VFS with registered commands can be built by name.

    Args:
        loaded (dict[str, dict[str, Any]]): the three VFS trees.
        language_only (set[str]): VFS that exist in one runtime only.
        expansions (dict[str, list[str]]): python alias table, so one
            python name can stand for several typescript ones.
        unconstructible (dict[str, dict[str, str]]): per-tree names that
            register commands on purpose without a registry factory.
    """
    failures: list[str] = []
    for tree, payload in loaded.items():
        registry = set(payload["registry"])
        allowed = unconstructible.get(tree, {})
        orphans = sorted(set(payload["command_vfs_names"]) - registry)
        unexpected = [r for r in orphans if r not in allowed]
        if unexpected:
            failures.append(
                f"{tree}: these VFS register builtin commands but "
                f"cannot be built by name: {unexpected}\n"
                f"    add a registry factory, or document the omission in "
                f"{EXCEPTIONS.name} under unconstructible_vfs_names.{tree}"
            )
        stale = sorted(set(allowed) - set(orphans))
        if stale:
            failures.append(
                f"stale unconstructible_vfs_names.{tree} entries "
                f"in {EXCEPTIONS.name}: {stale}"
            )

    py_registry: set[str] = set()
    for name in loaded["python"]["registry"]:
        py_registry.update(expansions.get(name, [name]))
    ts_registry = set(loaded["node"]["registry"]) | set(
        loaded["browser"]["registry"]
    )
    only_py = sorted(py_registry - ts_registry - language_only)
    only_ts = sorted(ts_registry - py_registry - language_only)
    if only_py:
        failures.append(f"VFS constructible only in python: {only_py}")
    if only_ts:
        failures.append(f"VFS constructible only in typescript: {only_ts}")
    return failures


def load_dir(path: Path) -> dict[str, Any]:
    if not path.is_dir():
        raise SystemExit(
            f"missing spec directory: {path}\n"
            "run scripts/gen_specs.py and "
            "typescript/scripts/gen-specs.ts first"
        )
    return {f.stem: json.loads(f.read_text()) for f in path.glob("*.json")}


def expand_by_vfs(
    by_vfs: dict[str, Any], expansions: dict[str, list[str]]
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for name, entry in by_vfs.items():
        for alias in expansions.get(name, [name]):
            out[alias] = entry
    return out


def merge_by_vfs(variants: list[dict[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for variant in variants:
        for name, entry in variant.items():
            if name in out and out[name] != entry:
                raise SystemExit(
                    f"typescript variants disagree on the "
                    f"metadata for VFS {name!r}"
                )
            out[name] = entry
    return out


def compare_command(
    py: dict[str, Any],
    ts: dict[str, Any],
    py_by_vfs: dict[str, Any],
    ts_by_vfs: dict[str, Any],
) -> list[str]:
    """Every divergence between one command's two specs, before exemptions.

    Per-VFS metadata differences are reported one key at a time as
    ``_meta.by_vfs:<VFS>:<key>`` so an exemption can name exactly
    the fact it covers instead of muting the whole field.

    Args:
        py (dict[str, Any]): the python spec payload.
        ts (dict[str, Any]): the typescript spec payload.
        py_by_vfs (dict[str, Any]): python per-VFS metadata,
            already expanded through the alias table.
        ts_by_vfs (dict[str, Any]): typescript per-VFS metadata,
            already stripped of language-only VFS.
    """
    diffs: list[str] = []
    for field in spec_fields(py, ts):
        if py.get(field) != ts.get(field):
            diffs.append(field)
    if set(py_by_vfs) != set(ts_by_vfs):
        diffs.append(BY_VFS_KEYS)
        return diffs
    for name in sorted(py_by_vfs):
        a, b = py_by_vfs[name], ts_by_vfs[name]
        for key in sorted(set(a) | set(b)):
            if a.get(key) != b.get(key):
                diffs.append(f"{BY_VFS}:{name}:{key}")
    # The union flags are derived from the per-VFS entries, so they
    # only add signal once those agree; otherwise they restate the same
    # divergence in a coarser form.
    if not any(d.startswith(BY_VFS) for d in diffs):
        for field in meta_fields(py["_meta"], ts["_meta"]):
            # `vfs_names` denormalizes by_vfs's keys, so it carries the
            # raw names and needs the same alias expansion and
            # language-only filtering before the two lists can be compared.
            if field == "vfs_names":
                if set(py_by_vfs) != set(ts_by_vfs):
                    diffs.append("_meta.vfs_names")
                continue
            if py["_meta"].get(field) != ts["_meta"].get(field):
                diffs.append(f"_meta.{field}")
    return diffs


def exempted(
    diff: str, fields: set[str], by_vfs: dict[str, list[str]]
) -> bool:
    if diff in fields:
        return True
    if not diff.startswith(f"{BY_VFS}:"):
        return False
    _, name, key = diff.split(":", 2)
    return key in by_vfs.get(name, [])


def describe(
    diff: str,
    py: dict[str, Any],
    ts: dict[str, Any],
    py_by_vfs: dict[str, Any],
    ts_by_vfs: dict[str, Any],
) -> str:
    if diff.startswith(f"{BY_VFS}:"):
        _, name, key = diff.split(":", 2)
        return (
            f"    {BY_VFS}[{name}].{key}: "
            f"python={py_by_vfs[name].get(key)!r} "
            f"typescript={ts_by_vfs[name].get(key)!r}"
        )
    if diff in (BY_VFS_KEYS, "_meta.vfs_names"):
        a, b = set(py_by_vfs), set(ts_by_vfs)
        return (
            f"    {diff}: python-only={sorted(a - b)} "
            f"typescript-only={sorted(b - a)}"
        )
    if diff.startswith("_meta."):
        key = diff.split(".", 1)[1]
        return (
            f"    {diff}: python={py['_meta'].get(key)!r} "
            f"typescript={ts['_meta'].get(key)!r}"
        )
    if diff == "arguments":
        py_by_name = {
            tuple(arg["names"]): arg for arg in py.get("arguments", [])
        }
        ts_by_name = {
            tuple(arg["names"]): arg for arg in ts.get("arguments", [])
        }
        lines = [f"    {diff}:"]
        for argument_names in sorted(set(py_by_name) | set(ts_by_name)):
            py_opt, ts_opt = (
                py_by_name.get(argument_names),
                ts_by_name.get(argument_names),
            )
            if py_opt == ts_opt:
                continue
            if py_opt is None:
                lines.append(f"      {argument_names}: typescript-only")
            elif ts_opt is None:
                lines.append(f"      {argument_names}: python-only")
            else:
                for k in sorted(set(py_opt) | set(ts_opt)):
                    if py_opt.get(k) != ts_opt.get(k):
                        lines.append(
                            f"      {argument_names}.{k}: "
                            f"python={py_opt.get(k)!r} "
                            f"typescript={ts_opt.get(k)!r}"
                        )
        if len(lines) == 1:
            lines.append(
                f"      order: python={list(py_by_name)!r} "
                f"typescript={list(ts_by_name)!r}"
            )
        return "\n".join(lines)
    return f"    {diff}: python={py.get(diff)!r} typescript={ts.get(diff)!r}"


def compare_variants(variants: list[dict[str, Any]]) -> list[str]:
    """Divergences between the typescript variants' own spec payloads.

    ``by_vfs`` and its denormalized ``vfs_names`` key legitimately
    differ — a backend registers in only one runtime — but everything else
    describes the command itself and must match. Python is compared against
    the node variant, so without this check nothing ever reads
    ``.cache/spec/typescript/browser`` beyond its per-VFS metadata.

    Args:
        variants (list[dict[str, Any]]): one loaded spec tree per variant,
            node first.
    """
    failures: list[str] = []
    node, browser = variants[0], variants[1]
    for name in sorted(set(node) & set(browser)):
        a, b = node[name], browser[name]
        diffs = [f for f in spec_fields(a, b) if a.get(f) != b.get(f)]
        diffs += [
            f"_meta.{f}"
            for f in meta_fields(a["_meta"], b["_meta"])
            if f != "vfs_names" and a["_meta"].get(f) != b["_meta"].get(f)
        ]
        if diffs:
            failures.append(
                f"typescript node and browser disagree on {name}: {diffs}"
            )
    return failures


def request_body(
    doc: dict[str, Any], op: dict[str, Any]
) -> dict[str, Any] | None:
    """Whether an operation's request body is required, and its required
    top-level fields; ``None`` when it declares no body.

    Args:
        doc (dict[str, Any]): the OpenAPI document holding the operation.
        op (dict[str, Any]): the operation object.
    """
    body = op.get("requestBody")
    if not body:
        return None
    media: dict[str, Any] = next(iter(body.get("content", {}).values()), {})
    schema = media.get("schema", {})
    ref = schema.get("$ref")
    if ref:
        schema = doc["components"]["schemas"][ref.rsplit("/", 1)[-1]]
    return {
        "required": bool(body.get("required", False)),
        "fields": sorted(schema.get("required", [])),
    }


def http_methods(doc: dict[str, Any]) -> list[tuple[str, str, dict[str, Any]]]:
    """Every ``(path, method, operation)`` in a document, skipping
    path-level keys such as ``parameters`` and ``summary``.

    Args:
        doc (dict[str, Any]): an OpenAPI document.
    """
    return [
        (path, method, op)
        for path, item in doc.get("paths", {}).items()
        for method, op in item.items()
        if method in HTTP_METHODS
    ]


def answers(op: dict[str, Any]) -> dict[str, str]:
    """The named schema each success code answers in JSON, by code.

    Args:
        op (dict[str, Any]): the operation object.
    """
    named: dict[str, str] = {}
    for code, response in op.get("responses", {}).items():
        schema = (
            response.get("content", {})
            .get("application/json", {})
            .get("schema", {})
        )
        if code.startswith("2") and "$ref" in schema:
            named[code] = schema["$ref"].rsplit("/", 1)[-1]
    return named


def http_operations(doc: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Each operation's success codes, named answers, request body and
    hosts, keyed by ``METHOD /path``.

    Args:
        doc (dict[str, Any]): an OpenAPI document.
    """
    return {
        f"{method.upper()} {path}": {
            "success": sorted(
                c for c in op.get("responses", {}) if c.startswith("2")
            ),
            "answers": answers(op),
            "body": request_body(doc, op),
            "hosts": op.get("x-hosts", ["daemon"]),
        }
        for path, method, op in http_methods(doc)
    }


def compare_operation(
    key: str, served: dict[str, Any], written: dict[str, Any], name: str
) -> list[str]:
    """How one operation the daemon serves differs from the document. The
    document may add success codes and a body the daemon's own metadata
    cannot declare (a route that reads the raw request), but may not drop
    what the daemon declares.

    Args:
        key (str): ``METHOD /path``.
        served (dict[str, Any]): the daemon's view of the operation.
        written (dict[str, Any]): the document's view of it.
        name (str): the document's path, for messages.
    """
    failures: list[str] = []
    if "daemon" not in written["hosts"]:
        failures.append(
            f"{key} is served by the daemon but its x-hosts in {name} omit daemon"
        )
    missing = sorted(set(served["success"]) - set(written["success"]))
    if missing:
        failures.append(
            f"{key}: success codes {missing} are served but missing from {name}"
        )
    for code, schema in served["answers"].items():
        if written["answers"].get(code) != schema:
            failures.append(
                f"{key}: the daemon answers {code} with {schema} but {name} "
                f"has {written['answers'].get(code, 'another schema')}"
            )
    if served["body"] is not None and served["body"] != written["body"]:
        failures.append(
            f"{key}: the daemon's request body is {served['body']} "
            f"but {name} has {written['body']}"
        )
    return failures


def check_http_api() -> list[str]:
    """The structural differences between the routes the Python daemon
    serves and the committed OpenAPI document: missing or extra
    operations, hosts, success codes and request bodies."""
    if not HTTP_DAEMON.exists():
        raise SystemExit(
            f"{HTTP_DAEMON} is missing; run scripts/gen_specs.py first"
        )
    daemon = json.loads(HTTP_DAEMON.read_text())
    spec = yaml.safe_load(HTTP_SPEC.read_text())
    served = http_operations(daemon)
    written = http_operations(spec)
    name = str(HTTP_SPEC.relative_to(ROOT))
    failures: list[str] = []
    for key in sorted(set(served) - set(written)):
        method, path = key.split(" ", 1)
        block = yaml.safe_dump(
            {path: {method.lower(): daemon["paths"][path][method.lower()]}},
            sort_keys=False,
            width=88,
        )
        failures.append(
            f"{key} is served by the daemon but missing from {name}; "
            f"add it under paths, with a summary, tags and x-hosts:\n{block}"
        )
    for key in sorted(set(written) - set(served)):
        if "daemon" in written[key]["hosts"]:
            failures.append(
                f"{key} is in {name} with x-hosts daemon, but the daemon "
                "does not serve it"
            )
    for path, method, op in http_methods(spec):
        absent = [f for f in ("summary", "tags", "x-hosts") if not op.get(f)]
        if absent:
            failures.append(
                f"{method.upper()} {path} in {name} has no {', '.join(absent)}"
            )
    for key in sorted(set(served) & set(written)):
        failures.extend(
            compare_operation(key, served[key], written[key], name)
        )
    failures.extend(compare_schemas(daemon, spec, name))
    return failures


def compare_schemas(
    daemon: dict[str, Any], spec: dict[str, Any], name: str
) -> list[str]:
    """Each schema both documents name: its fields and required fields
    must match, so an answer's shape cannot drift once it is written.

    Args:
        daemon (dict[str, Any]): the daemon's OpenAPI document.
        spec (dict[str, Any]): the committed document.
        name (str): the committed document's path, for messages.
    """
    served = daemon.get("components", {}).get("schemas", {})
    written = spec.get("components", {}).get("schemas", {})
    failures: list[str] = []
    for schema in sorted(set(served) & set(written)):
        for part in ("properties", "required"):
            have = set(served[schema].get(part, []))
            want = set(written[schema].get(part, []))
            if have != want:
                failures.append(
                    f"schema {schema}: the daemon's {part} are "
                    f"{sorted(have)} but {name} has {sorted(want)}"
                )
    return failures


def route_shape(route: str) -> str:
    """A ``METHOD /path`` with every path parameter written ``{}``, so
    ``:wsId`` and ``{workspace_id}`` compare equal.

    Args:
        route (str): ``METHOD /path`` in OpenAPI or Fastify form.
    """
    method, path = route.split(" ", 1)
    path = re.sub(r"\{[^}]*\}|:[A-Za-z_][A-Za-z0-9_]*", "{}", path)
    return f"{method} {path}"


def check_http_typescript() -> list[str]:
    """The routes the TypeScript server registers that the committed
    OpenAPI document lacks, and the daemon operations it does not
    register."""
    if not HTTP_TYPESCRIPT.exists():
        raise SystemExit(
            f"{HTTP_TYPESCRIPT} is missing; run "
            "typescript/scripts/gen-specs.ts first"
        )
    served = {route_shape(r) for r in json.loads(HTTP_TYPESCRIPT.read_text())}
    spec = yaml.safe_load(HTTP_SPEC.read_text())
    written = {
        route_shape(key)
        for key, op in http_operations(spec).items()
        if "daemon" in op["hosts"]
    }
    name = HTTP_SPEC.relative_to(ROOT)
    failures = [
        f"{key} is served by the TypeScript server but missing from {name}"
        for key in sorted(served - written - set(HTTP_PROTOCOL_ROUTES))
    ]
    failures += [
        f"{key} is in {name} with x-hosts daemon, but the TypeScript server "
        "does not serve it"
        for key in sorted(written - served)
    ]
    return failures


def entry_fields(path: Path) -> dict[str, dict[str, dict[str, Any]]]:
    """The settings one server lists for a saved entry, by ``/types`` route,
    then as ``type.setting``. A type also has a row of its own, so one that
    takes no setting still counts. Of a description only whether there is
    one counts: each host's names other settings in its own spelling.

    Args:
        path (Path): what the server's ``/types`` routes answered.
    """
    if not path.is_file():
        raise SystemExit(
            f"missing {path}\nrun scripts/gen_specs.py and "
            "typescript/scripts/gen-specs.ts first"
        )
    rows: dict[str, dict[str, dict[str, Any]]] = {}
    for route, types in json.loads(path.read_text()).items():
        listed = rows.setdefault(route, {})
        for name, fields in types.items():
            listed[name] = {}
            for field in fields:
                listed[f"{name}.{field['name']}"] = {
                    key: field[key] for key in ENTRY_FIELD_KEYS if key in field
                } | {"described": "description" in field}
    return rows


def check_entry_fields(
    allowed: dict[str, dict[str, str]], used: set[str]
) -> list[str]:
    """The settings both servers list for a saved entry. A server saves
    only what it lists, so a setting one host cannot read off its schema is
    one it refuses.

    Args:
        allowed (dict[str, dict[str, str]]): per ``/types`` route, each
            ``type.setting`` whose divergence is documented, with its reason.
        used (set[str]): collects the exemptions that fired.
    """
    py, ts = (entry_fields(path) for path in ENTRY_TYPES)
    failures: list[str] = []
    for route in sorted(py.keys() | ts.keys()):
        a, b = py.get(route, {}), ts.get(route, {})
        for name in sorted(a.keys() | b.keys()):
            if a.get(name) == b.get(name):
                continue
            if name in allowed.get(route, {}):
                used.add(f"entry_fields:{route}:{name}")
                continue
            failures.append(
                f"GET {route} {name}: python={a.get(name)!r} "
                f"typescript={b.get(name)!r}"
            )
    return failures


def main() -> int:
    exceptions = json.loads(EXCEPTIONS.read_text())
    expansions: dict[str, list[str]] = exceptions["vfs_expansions"]["python"]
    language_only = set(exceptions["language_only_vfs_names"])
    unconstructible: dict[str, dict[str, str]] = exceptions[
        "unconstructible_vfs_names"
    ]
    allowed: dict[str, Any] = exceptions["commands"]
    capability_exempt: dict[str, dict[str, str]] = exceptions[
        "vfs_capabilities"
    ]
    variant_exempt: dict[str, dict[str, dict[str, str]]] = exceptions[
        "variant_vfs_facts"
    ]
    config_exempt: dict[str, dict[str, str]] = exceptions["config_fields"]
    entry_exempt: dict[str, dict[str, str]] = exceptions["entry_fields"]

    # A backend verb carries its spec inline rather than in SPECS, so the
    # generators dump it beside the general specs; one comparison covers
    # both, keyed by file stem.
    py_specs = load_dir(PYTHON) | load_dir(PYTHON_VFS_COMMANDS)
    ts_variants = [
        load_dir(general) | load_dir(own)
        for general, own in zip(TYPESCRIPT, TYPESCRIPT_VFS_COMMANDS)
    ]

    failures: list[str] = []
    used: set[str] = set()
    used_facts: set[str] = set()

    # Python has no runtime split, so its command set must equal the union
    # of the two typescript variants; comparing against node alone would
    # miss a command only the browser tree registers.
    ts_names: set[str] = set()
    for variant in ts_variants:
        ts_names |= set(variant)
    only_py = sorted(set(py_specs) - ts_names)
    only_ts = sorted(ts_names - set(py_specs))
    if only_py:
        failures.append(f"commands only in python: {only_py}")
    if only_ts:
        failures.append(f"commands only in typescript: {only_ts}")

    trees = load_vfs_trees()
    failures.extend(check_http_api())
    failures.extend(check_http_typescript())
    failures.extend(check_cli_specs(trees))
    failures.extend(check_shell_specs(trees))
    failures.extend(check_cli_config(trees, "mcp_config"))
    failures.extend(check_cli_config(trees, "graphql_config"))
    failures.extend(check_cli_config(trees, "openapi_config"))
    failures.extend(compare_variants(ts_variants))
    failures.extend(
        check_vfs_names(trees, language_only, expansions, unconstructible)
    )
    # Before python is compared against the merged typescript view, since
    # that merge prefers node and would otherwise discard the difference.
    failures.extend(
        check_variant_facts(
            trees,
            "capabilities",
            variant_exempt.get("capabilities", {}),
            used_facts,
        )
    )
    failures.extend(
        check_capabilities(
            trees, expansions, language_only, capability_exempt, used_facts
        )
    )
    failures.extend(
        check_configs(
            trees, expansions, language_only, config_exempt, used_facts
        )
    )
    failures.extend(check_entry_fields(entry_exempt, used_facts))
    declared = {
        f"{name}:{key}"
        for name, keys in capability_exempt.items()
        for key in keys
    }
    declared |= {
        f"configs:{name}:{key}"
        for name, keys in config_exempt.items()
        for key in keys
    }
    declared |= {
        f"entry_fields:{route}:{name}"
        for route, names in entry_exempt.items()
        for name in names
    }
    declared |= {
        f"{table}:{name}:{key}"
        for table, entries in variant_exempt.items()
        for name, keys in entries.items()
        for key in keys
    }
    stale_facts = sorted(declared - used_facts)
    if stale_facts:
        failures.append(
            f"stale VFS-fact exemptions in "
            f"{EXCEPTIONS.name}, the divergence they cover is "
            f"gone: {stale_facts}"
        )

    for name in sorted(set(py_specs) & set(ts_variants[0])):
        py, ts = py_specs[name], ts_variants[0][name]
        py_by_vfs = expand_by_vfs(py["_meta"]["by_vfs"], expansions)
        ts_by_vfs = {
            k: v
            for k, v in merge_by_vfs(
                [v[name]["_meta"]["by_vfs"] for v in ts_variants]
            ).items()
            if k not in language_only
        }
        diffs = compare_command(py, ts, py_by_vfs, ts_by_vfs)
        if not diffs:
            continue
        exempt = allowed.get(name, {})
        fields = set(exempt.get("fields", []))
        by_vfs: dict[str, list[str]] = exempt.get("by_vfs", {})
        real = [d for d in diffs if not exempted(d, fields, by_vfs)]
        # An exemption earns its keep only by suppressing a live divergence.
        if len(real) < len(diffs):
            used.add(name)
        if not real:
            continue
        detail = "\n".join(
            describe(d, py, ts, py_by_vfs, ts_by_vfs) for d in real
        )
        failures.append(f"{name}:\n{detail}")

    stale = sorted(set(allowed) - used)
    if stale:
        failures.append(
            f"stale entries in {EXCEPTIONS.name}, the divergence "
            f"they cover is gone: {stale}"
        )

    if failures:
        print("command spec parity check FAILED\n")
        for failure in failures:
            print(failure)
        print(f"\n{len(failures)} divergence(s) between python and typescript")
        return 1

    print(
        f"command spec parity OK: {len(py_specs)} commands and "
        f"{len(trees['python']['cli_specs'])} CLI trees match"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
