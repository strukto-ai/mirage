#!/usr/bin/env python3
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

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote

import yaml
from check_cli_cold_start import isolated_cli_env

ROOT = Path(__file__).resolve().parent.parent
NODE_PKG = ROOT / "typescript" / "packages" / "node"
NODE_ENTRY = NODE_PKG / "dist" / "index.js"
LOCKFILE = ROOT / "typescript" / "pnpm-lock.yaml"
PYTHON_DIR = ROOT / "python"

SINGLE_VERSION_PACKAGES = (
    "zod",
    "yaml",
    "@opentelemetry/api",
)

# Optional third-party packages that must stay out of `@struktoai/mirage-node`
# cold import, RAM workspace construction, and `echo ok`. Matched as an exact
# `/node_modules/<pkg>/` path segment so Mirage modules (`core/graphql/config`)
# and sibling packages (`@octokit/graphql`) never false-match.
NODE_EXCLUDED_PACKAGES = (
    "@modelcontextprotocol/client",
    "graphql",
    "bson",
    "fast-xml-parser",
    "fast-xml-validator",
    "http-proxy-agent",
    "https-proxy-agent",
)

# Optional packages and internal modules that must stay out of Python
# `from mirage import Workspace, RAMVFS, MountMode`, RAM workspace
# construction, and `echo ok`. Matched by exact module name or `<prefix>.`.
PYTHON_EXCLUDED_MODULES = (
    "aiohttp",
    "graphql",
    "jsonschema",
    "referencing",
    "yaml",
    "tenacity",
    "yarl",
    "mcp",
    "mirage.config",
    "mirage.core.api.client",
    "mirage.core.graphql.spec",
    "mirage.core.graphql.client",
    "mirage.core.openapi.client",
    "mirage.core.api.http",
    "mirage.utils.yaml",
)

NODE_PROBE = """
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const loaded = new Set()
registerHooks({
  load(url, context, nextLoad) {
    loaded.add(url)
    return nextLoad(url, context)
  },
})

const entryPath = process.argv[1]
const nodeRoot = process.argv[2]
const sdk = await import(pathToFileURL(entryPath).href)
const rw = sdk.MountMode.WRITE ?? sdk.MountMode.READ_WRITE ?? 'rw'
const ws = new sdk.Workspace({ '/work': [new sdk.RAMVFS(), rw] })
const res = await ws.shell('echo ok')
const out = typeof res.stdout === 'string'
  ? res.stdout
  : new TextDecoder().decode(res.stdout)
if (res.exitCode !== 0 || out !== 'ok\\n') {
  const detail = `exit=${String(res.exitCode)} stdout=${JSON.stringify(out)}`
  throw new Error(`unexpected echo ok result: ${detail}`)
}
await ws.close()

const loadedAfterShell = [...loaded].sort()

const wsSub = await import(pathToFileURL(`${nodeRoot}/dist/workspace.js`).href)
const s3Sub = await import(pathToFileURL(`${nodeRoot}/dist/vfs/s3/s3.js`).href)
const ramSub = await import('@struktoai/mirage-core/vfs/ram/ram')

const identity = {
  Workspace: sdk.Workspace === wsSub.Workspace,
  S3VFS: sdk.S3VFS === s3Sub.S3VFS,
  RAMVFS: sdk.RAMVFS === ramSub.RAMVFS,
}

console.log(JSON.stringify({ loaded: loadedAfterShell, identity }))
"""

PYTHON_PROBE = """
import asyncio
import json
import sys

from mirage import MountMode, RAMVFS, Workspace


async def main() -> None:
    ws = Workspace({"/work": (RAMVFS(), MountMode.WRITE)})
    res = await ws.shell("echo ok")
    if res.exit_code != 0 or res.stdout != b"ok\\n":
        raise RuntimeError(
            f"unexpected echo ok result: exit={res.exit_code} stdout={res.stdout!r}"
        )
    await ws.close()


asyncio.run(main())
loaded = sorted(sys.modules)

from mirage.vfs.ram.ram import RAMVFS as RamDirect
from mirage.workspace.workspace.workspace import Workspace as WsDirect

identity = {
    "Workspace": Workspace is WsDirect,
    "RAMVFS": RAMVFS is RamDirect,
}
print(json.dumps({"loaded": loaded, "identity": identity}))
"""


def find_excluded_loads(
    urls: list[str], excluded: tuple[str, ...] = NODE_EXCLUDED_PACKAGES
) -> list[tuple[str, str]]:
    """Return `(package, url)` pairs where a loaded URL enters an excluded package.

    Args:
        urls (list[str]): Loaded module URLs from `module.registerHooks`.
        excluded (tuple[str, ...]): Package names matched after `/node_modules/`.

    Returns:
        list[tuple[str, str]]: Sorted offending `(package, url)` pairs.
    """
    hits: list[tuple[str, str]] = []
    for url in urls:
        decoded = unquote(url)
        for pkg in excluded:
            marker = f"/node_modules/{pkg}/"
            if marker in decoded:
                hits.append((pkg, url))
                break
    return sorted(hits)


def find_excluded_python_modules(
    modules: list[str], excluded: tuple[str, ...] = PYTHON_EXCLUDED_MODULES
) -> list[tuple[str, str]]:
    """Return `(prefix, module)` pairs matching excluded Python module prefixes.

    Args:
        modules (list[str]): Loaded module names from `sys.modules`.
        excluded (tuple[str, ...]): Module prefixes matched by exact name or `.`.

    Returns:
        list[tuple[str, str]]: Sorted offending `(prefix, module)` pairs.
    """
    hits: list[tuple[str, str]] = []
    for mod in modules:
        for prefix in excluded:
            if mod == prefix or mod.startswith(f"{prefix}."):
                hits.append((prefix, mod))
                break
    return sorted(hits)


def run_node_probe(
    entry: Path = NODE_ENTRY, node_pkg: Path = NODE_PKG
) -> tuple[list[str], dict[str, bool]]:
    """Run the fresh-process Node SDK cold-import probe against built `dist/`.

    Args:
        entry (Path): Built `@struktoai/mirage-node` entry file.
        node_pkg (Path): Package directory for `@struktoai/mirage-node`.

    Returns:
        tuple[list[str], dict[str, bool]]: Loaded URLs and canonical identity map.
    """
    proc = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            NODE_PROBE,
            str(entry),
            str(node_pkg),
        ],
        cwd=node_pkg,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Node SDK cold-import probe failed (exit {proc.returncode}):\n"
            f"{proc.stderr.strip() or proc.stdout.strip()}"
        )
    payload = json.loads(proc.stdout.strip().splitlines()[-1])
    return list(payload["loaded"]), dict(payload["identity"])


def run_python_probe(
    python_dir: Path = PYTHON_DIR, executable: str = sys.executable
) -> tuple[list[str], dict[str, bool]]:
    """Run the fresh-process Python SDK cold-import probe.

    Args:
        python_dir (Path): Working directory containing the `mirage` package.
        executable (str): Python interpreter used to launch the probe.

    Returns:
        tuple[list[str], dict[str, bool]]: Loaded module names and identity map.
    """
    with tempfile.TemporaryDirectory() as tmp:
        env = isolated_cli_env(Path(tmp))
        proc = subprocess.run(
            [executable, "-c", PYTHON_PROBE],
            cwd=python_dir,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Python SDK cold-import probe failed (exit {proc.returncode}):\n"
            f"{proc.stderr.strip() or proc.stdout.strip()}"
        )
    payload = json.loads(proc.stdout.strip().splitlines()[-1])
    return list(payload["loaded"]), dict(payload["identity"])


def find_duplicate_package_versions(
    urls: list[str], packages: tuple[str, ...] = SINGLE_VERSION_PACKAGES
) -> dict[str, list[str]]:
    """Return packages resolved from more than one ``node_modules`` root.

    Matches the innermost ``/node_modules/<pkg>/`` segment in each decoded
    URL so both pnpm virtual stores and flat or nested ``node_modules``
    layouts are checked uniformly.

    Args:
        urls (list[str]): Loaded module URLs from ``module.registerHooks``.
        packages (tuple[str, ...]): Package names expected to be single-copy.

    Returns:
        dict[str, list[str]]: Package name to sorted distinct resolved roots
            for packages with more than one root loaded.
    """
    roots: dict[str, set[str]] = {}
    for url in urls:
        decoded = unquote(url)
        for pkg in packages:
            marker = f"/node_modules/{pkg}/"
            idx = decoded.rfind(marker)
            if idx != -1:
                root = decoded[: idx + len(marker) - 1]
                roots.setdefault(pkg, set()).add(root)
                break
    return {
        pkg: sorted(pkg_roots)
        for pkg, pkg_roots in sorted(roots.items())
        if len(pkg_roots) > 1
    }


def find_duplicate_lockfile_importers(
    lockfile: Path = LOCKFILE,
    packages: tuple[str, ...] = SINGLE_VERSION_PACKAGES,
) -> dict[str, list[str]]:
    """Return guarded packages resolving to >1 version across lockfile importers.

    Reads ``typescript/pnpm-lock.yaml`` offline via PyYAML and strips pnpm
    peer-dependency suffixes (``4.6.7(...)`` -> ``4.6.7``). Fails closed if
    ``importers`` is missing or if any guarded package appears in no importer.

    Args:
        lockfile (Path): Path to ``pnpm-lock.yaml``.
        packages (tuple[str, ...]): Package names expected to resolve to one
            version across workspace importers.

    Returns:
        dict[str, list[str]]: Package name to sorted versions for packages
            with more than one version across workspace importers.

    Raises:
        RuntimeError: If the lockfile structure is unexpected or a guarded
            package is absent from all importers.
    """
    data = yaml.safe_load(lockfile.read_text())
    if not isinstance(data, dict) or not isinstance(
        data.get("importers"), dict
    ):
        raise RuntimeError(f"{lockfile}: missing or invalid `importers` map")
    importers = data["importers"]
    seen: dict[str, set[str]] = {pkg: set() for pkg in packages}
    for importer_data in importers.values():
        if not isinstance(importer_data, dict):
            continue
        for section in (
            "dependencies",
            "devDependencies",
            "optionalDependencies",
        ):
            deps = importer_data.get(section)
            if not isinstance(deps, dict):
                continue
            for pkg in packages:
                entry = deps.get(pkg)
                if not isinstance(entry, dict) or "version" not in entry:
                    continue
                version = str(entry["version"]).split("(", 1)[0]
                seen[pkg].add(version)
    missing = sorted(pkg for pkg, versions in seen.items() if not versions)
    if missing:
        raise RuntimeError(
            f"{lockfile}: guarded package(s) absent from all importers: "
            f"{', '.join(missing)}"
        )
    return {
        pkg: sorted(versions)
        for pkg, versions in sorted(seen.items())
        if len(versions) > 1
    }


def check_lockfile_importers(lockfile: Path = LOCKFILE) -> list[str]:
    """Check workspace importers in ``pnpm-lock.yaml`` for split core versions.

    Args:
        lockfile (Path): Path to ``pnpm-lock.yaml``.

    Returns:
        list[str]: Diagnostic strings; empty when clean.
    """
    if not lockfile.is_file():
        return [f"lockfile check: {lockfile} is missing"]
    try:
        dups = find_duplicate_lockfile_importers(lockfile)
    except RuntimeError as err:
        return [str(err)]
    return [
        f"{lockfile.name} resolves multiple versions of `{pkg}` across "
        f"workspace importers: {', '.join(versions)}"
        for pkg, versions in dups.items()
    ]


def check_node_sdk(
    entry: Path = NODE_ENTRY, node_pkg: Path = NODE_PKG
) -> list[str]:
    """Check the built Node SDK cold import for excluded packages and identity.

    Args:
        entry (Path): Built `@struktoai/mirage-node` entry file.
        node_pkg (Path): Package directory for `@struktoai/mirage-node`.

    Returns:
        list[str]: Diagnostic strings; empty when clean.
    """
    if not entry.is_file():
        return [
            f"@struktoai/mirage-node: {entry} is missing; run "
            f"`pnpm -r build` before this gate"
        ]
    try:
        urls, identity = run_node_probe(entry, node_pkg)
    except RuntimeError as err:
        return [str(err)]

    problems: list[str] = []
    seen_pkgs: set[str] = set()
    for pkg, url in find_excluded_loads(urls):
        if pkg not in seen_pkgs:
            seen_pkgs.add(pkg)
            problems.append(
                f"@struktoai/mirage-node cold RAM shell loaded excluded package "
                f"`{pkg}` ({url})"
            )
    for pkg, roots in find_duplicate_package_versions(urls).items():
        problems.append(
            f"@struktoai/mirage-node cold RAM shell loaded multiple copies of "
            f"`{pkg}` ({', '.join(roots)})"
        )
    for name, ok in sorted(identity.items()):
        if not ok:
            problems.append(
                f"@struktoai/mirage-node canonical class identity mismatch for `{name}`"
            )
    return problems


def check_python_sdk(
    python_dir: Path = PYTHON_DIR, executable: str = sys.executable
) -> list[str]:
    """Check Python `Workspace` cold import for excluded modules and identity.

    Args:
        python_dir (Path): Working directory containing the `mirage` package.
        executable (str): Python interpreter used to launch the probe.

    Returns:
        list[str]: Diagnostic strings; empty when clean.
    """
    try:
        modules, identity = run_python_probe(python_dir, executable)
    except RuntimeError as err:
        return [str(err)]

    problems: list[str] = []
    seen_prefixes: set[str] = set()
    for prefix, mod in find_excluded_python_modules(modules):
        if prefix not in seen_prefixes:
            seen_prefixes.add(prefix)
            problems.append(
                f"python mirage cold RAM shell loaded excluded module "
                f"`{prefix}` ({mod})"
            )
    for name, ok in sorted(identity.items()):
        if not ok:
            problems.append(
                f"python mirage canonical class identity mismatch for `{name}`"
            )
    return problems


def selftest() -> int:
    """Exercise URL and module matching without mutating the repo.

    Returns:
        int: Zero on success, non-zero on failure.
    """
    sample = [
        "file:///repo/typescript/packages/core/dist/core/graphql/config.js",
        "file:///repo/node_modules/.pnpm/@octokit+graphql@9.0.0/node_modules/@octokit/graphql/index.js",
        "file:///repo/node_modules/.pnpm/graphql@16.11.0/node_modules/graphql/language/ast.js",
        "file:///repo/node_modules/.pnpm/bson@7.3.4/node_modules/bson/lib/bson.node.mjs",
        "file:///repo/node_modules/.pnpm/@modelcontextprotocol+client@2.3.0/node_modules/@modelcontextprotocol/client/dist/index.mjs",
    ]
    hits = find_excluded_loads(sample)
    found_pkgs = [pkg for pkg, _ in hits]
    assert found_pkgs == [
        "@modelcontextprotocol/client",
        "bson",
        "graphql",
    ], f"unexpected matcher hits: {hits}"

    py_sample = [
        "mirage.core.graphql.types",
        "mirage.core.graphql.config",
        "mirage.auth.oauth.refresh",
        "mirage.core.api.constants",
        "aiohttp_fake",
        "graphql.language.ast",
        "aiohttp.client",
        "mirage.config",
        "mirage.core.graphql.spec",
        "yaml.loader",
    ]
    py_hits = find_excluded_python_modules(py_sample)
    found_py = [prefix for prefix, _ in py_hits]
    assert found_py == [
        "aiohttp",
        "graphql",
        "mirage.config",
        "mirage.core.graphql.spec",
        "yaml",
    ], f"unexpected python matcher hits: {py_hits}"

    dup_urls = [
        "file:///repo/node_modules/.pnpm/yaml@2.8.3/node_modules/yaml/dist/index.js",
        "file:///repo/node_modules/.pnpm/yaml@2.9.0/node_modules/yaml/dist/index.js",
        "file:///repo/node_modules/.pnpm/@opentelemetry+api@1.9.0/node_modules/@opentelemetry/api/build/src/index.js",
        "file:///repo/node_modules/.pnpm/@opentelemetry+api@1.10.0/node_modules/@opentelemetry/api/build/src/index.js",
        "file:///app/node_modules/zod/index.js",
        "file:///app/node_modules/foo/node_modules/zod/index.js",
    ]
    dup_hits = find_duplicate_package_versions(dup_urls)
    assert list(dup_hits.keys()) == [
        "@opentelemetry/api",
        "yaml",
        "zod",
    ], f"unexpected duplicate package hits: {dup_hits}"

    clean_urls = [
        "file:///repo/node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/index.js",
        "file:///repo/node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/parser.js",
        "file:///repo/node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js",
        "file:///repo/node_modules/.pnpm/@opentelemetry+api@1.10.0/node_modules/@opentelemetry/api/index.js",
    ]
    assert find_duplicate_package_versions(clean_urls) == {}, (
        f"unexpected duplicate hits on clean URLs: {clean_urls}"
    )

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        missing = tmp_path / "dist" / "index.js"
        errs = check_node_sdk(missing, tmp_path)
        assert errs and "missing" in errs[0], (
            f"expected missing-entry error, got {errs}"
        )

        dup_lock = tmp_path / "dup-lock.yaml"
        dup_lock.write_text(
            "importers:\n"
            "  packages/core:\n"
            "    dependencies:\n"
            "      zod:\n"
            "        version: 4.6.7(typescript@6.0.3)\n"
            "      yaml:\n"
            "        version: 2.8.3\n"
            "      '@opentelemetry/api':\n"
            "        version: 1.10.0\n"
            "  packages/node:\n"
            "    dependencies:\n"
            "      yaml:\n"
            "        version: 2.9.0\n"
        )
        lock_errs = check_lockfile_importers(dup_lock)
        assert len(lock_errs) == 1 and "yaml" in lock_errs[0], (
            f"expected yaml duplicate lockfile error, got {lock_errs}"
        )

        clean_lock = tmp_path / "clean-lock.yaml"
        clean_lock.write_text(
            "importers:\n"
            "  packages/core:\n"
            "    dependencies:\n"
            "      zod:\n"
            "        version: 4.6.7\n"
            "      yaml:\n"
            "        version: 2.9.1\n"
            "      '@opentelemetry/api':\n"
            "        version: 1.10.0\n"
            "  packages/node:\n"
            "    dependencies:\n"
            "      zod:\n"
            "        version: 4.6.7(typescript@6.0.3)\n"
            "      yaml:\n"
            "        version: 2.9.1\n"
        )
        assert check_lockfile_importers(clean_lock) == []

        bad_lock = tmp_path / "bad-lock.yaml"
        bad_lock.write_text("lockfileVersion: '9.0'\n")
        assert check_lockfile_importers(bad_lock), (
            "expected error on missing importers map"
        )

        absent_lock = tmp_path / "absent-lock.yaml"
        absent_lock.write_text(
            "importers:\n"
            "  packages/core:\n"
            "    dependencies:\n"
            "      zod:\n"
            "        version: 4.6.7\n"
        )
        absent_errs = check_lockfile_importers(absent_lock)
        assert absent_errs and "absent" in absent_errs[0], (
            f"expected missing guarded package error, got {absent_errs}"
        )

    return 0


def main(argv: list[str]) -> int:
    """Run the SDK cold-import gate or its self-test.

    Args:
        argv (list[str]): Command-line arguments excluding argv[0].

    Returns:
        int: Process exit code.
    """
    if argv == ["--selftest"]:
        return selftest()
    if argv:
        sys.stderr.write("usage: check_sdk_cold_start.py [--selftest]\n")
        return 2
    problems = (
        check_lockfile_importers() + check_node_sdk() + check_python_sdk()
    )
    if problems:
        for problem in problems:
            sys.stderr.write(f"FAIL: {problem}\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
