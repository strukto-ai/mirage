from __future__ import annotations

import ast
import json
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Mapping
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TS = ROOT / "typescript"
SERVER = TS / "packages/server"
CLI = TS / "packages/cli"
SERVER_PKG = "@struktoai/mirage-server"

# The point of the subpath exports: a `mirage` spawn loads the HTTP client
# and nothing else. Each leaf entry costs 0.6-8.5ms to import; the server
# barrel that used to supply them costs ~800ms, which every spawn paid.
# One new import in one leaf module puts it all back.
HEAVY = (
    "@struktoai/mirage-node",
    "@struktoai/mirage-openai-agents",
    "@struktoai/mirage-langchain",
    "@struktoai/mirage-pi",
    "@struktoai/mirage-pi-durable",
    "@struktoai/mirage-vercel",
    "@struktoai/mirage-mastra",
    "@struktoai/mirage-claude-agent-sdk",
    "@struktoai/mirage-claude-managed-agents",
    "fastify",
    "@fastify/",
    "jose",
    "isomorphic-git",
    "rate-limiter-flexible",
)

# The python CLI's half of the same budget, checked by what one import of
# its entry module leaves in `sys.modules`. Package barrels resolve their
# names on first use, so reaching any of these from a CLI module means a
# top-level import that belongs inside the one verb that needs it (`mcp`
# and `rpc` serving, `workspace create` validating), as the TypeScript
# CLI awaits.
PY_CLI_ENTRY = "mirage.cli.main"
PY_HEAVY = (
    "mirage.workspace.workspace",
    "mirage.vfs.base",
    "mirage.config",
    "mirage.agents",
    "mirage.environments",
    "mirage.server.app",
    "mirage.workspace.tools.types",
    "aiohttp",
    "fastapi",
    "aioboto3",
    "mcp",
)

# Exercise dispatch in a fresh process through the real `main(["shell", ...])`
# execution path, stubbing only daemon readiness and the HTTPX transport.
PY_SHELL_PROBE = """
import json
import os
from contextlib import redirect_stdout
from unittest.mock import patch

import httpx

from mirage.cli.client import DaemonClient
from mirage.cli.main import main

try:
    with redirect_stdout(None):
        main(["shell", "--help"])
except SystemExit as exc:
    if exc.code != 0:
        raise

stream = (
    json.dumps({"stream": "stdout", "data": "b2sK"}) + "\\n"
    + json.dumps({"status": "done", "result": {"exit_code": 0}, "error": None})
    + "\\n"
).encode()
transport = httpx.MockTransport(lambda request: httpx.Response(200, content=stream))
client = httpx.AsyncClient(transport=transport)
with (
    patch.object(DaemonClient, "ensure_running", lambda self, **kw: None),
    patch("mirage.cli.shell._has_input", return_value=False),
    patch.object(httpx, "AsyncClient", return_value=client),
    open(os.devnull, "w") as sink,
    redirect_stdout(sink),
):
    try:
        main(["shell", "-w", "smoke", "--json", "-c", "echo ok"])
    except SystemExit as exc:
        if exc.code != 0:
            raise
"""
PY_VERB_HEAVY = PY_HEAVY + (
    "mirage.policy.policies",
    "mirage.cli.api",
    "mirage.cli.config",
    "mirage.cli.connections",
    "mirage.cli.daemon",
    "mirage.cli.login",
    "mirage.cli.mcp",
    "mirage.cli.policy",
    "mirage.cli.rpc",
    "mirage.cli.session",
    "mirage.cli.ssh",
    "mirage.cli.tools",
    "mirage.cli.vfs",
    "mirage.cli.workspace",
    "yaml",
    "http.server",
    "webbrowser",
)

# `.` is the barrel and is *meant* to be heavy; `./bin/daemon` is a program,
# not a module anyone imports for a symbol. `./api`, `./routes`, `./registry`
# and `./auth/middleware` are what a host serving the API builds it from
# (@struktoai/mirage-cloudflare); no CLI imports them.
UNGATED_SUBPATHS = (
    ".",
    "./package.json",
    "./bin/daemon",
    "./mcp",
    "./rpc",
    "./api",
    "./routes",
    "./registry",
    "./auth/middleware",
    "./ssh/server",
)

# One pattern for every static form, because the first version of this gate
# used `[^;\n]*?` and so matched only single-line imports -- blind to the
# multi-line block form this repo's formatter produces at three or more
# named imports, which is exactly the shape the gate exists to refuse.
# `[^'"]*?` cannot cross a string literal, so the clause cannot run past
# the end of its own statement. Covers: `import x from 's'`, the block
# form over any number of lines, `export ... from 's'`, and the
# side-effect `import 's'`. A dynamic `import('s')` is not matched, since
# `import` is followed by `(` rather than a clause or a quote -- and that
# is the whole point: deferring an import is what the gate rewards.
STATIC_IMPORT_RE = re.compile(
    r"""(?:^|\n)[ \t]*(?P<kind>import|export)\b[ \t]*(?P<type>type\b)?"""
    r"""(?:[^'"]*?\bfrom[ \t\n]*)?['"](?P<spec>[^'"]+)['"]""",
    re.S,
)
DYNAMIC_IMPORT_RE = re.compile(
    r"""\bimport\s*\(\s*['"](?P<spec>[^'"]+)['"]\s*\)"""
)
BOOTSTRAP_IMPORTS = frozenset({"module", "node:module"})
CLI_BINARY_ENTRIES = frozenset(
    {"mirage (cli binary)", "mirage-bash (cli binary)"}
)


class UnresolvedImport(Exception):
    """A relative import the walker could not resolve to a file.

    Raised rather than skipped: a silent skip collapses the graph to the
    entry alone and the gate then reports "reaches no heavy package" over
    a subtree it never looked at.
    """


def static_imports(text: str) -> list[tuple[str, bool]]:
    """Every statically imported specifier in one module's source.

    Args:
        text (str): The module's source.

    Returns:
        list[tuple[str, bool]]: (specifier, is_type_only) in source order.
    """
    return [
        (m.group("spec"), m.group("type") is not None)
        for m in STATIC_IMPORT_RE.finditer(text)
    ]


def bare_specifiers(entry: Path) -> tuple[set[str], list[str]]:
    """Every bare specifier an entry reaches through static imports.

    Relative imports are followed, because tsup splits shared code into
    `chunk-*.js` and a leaf entry's real graph spans several files.

    Args:
        entry (Path): A built javascript file.

    Returns:
        tuple[set[str], list[str]]: the bare specifiers reached, and the
        names of the files walked.

    Raises:
        UnresolvedImport: A relative specifier resolved to no file.
    """
    seen: set[Path] = set()
    bare: set[str] = set()
    queue = [entry]
    while queue:
        current = queue.pop()
        if current in seen:
            continue
        seen.add(current)
        for spec, _type_only in static_imports(current.read_text()):
            if not spec.startswith("."):
                bare.add(spec)
                continue
            target = (current.parent / spec).resolve()
            if not target.is_file():
                raise UnresolvedImport(
                    f"{current.name} imports {spec}, which resolves to no "
                    f"file ({target}); the walk below it would be silent"
                )
            queue.append(target)
    return bare, sorted(p.name for p in seen)


def gated_entries() -> dict[str, Path]:
    """Every built entry the gate walks.

    The server's light subpaths, plus the CLI binaries themselves -- the CLI is
    what pays the cold start, and its own deferrals (`mirage-server/mcp`,
    `mirage-server/rpc`, `mirage-node/config`, `yaml`) are ungated
    without it.

    Returns:
        dict[str, Path]: a display name -> built javascript file.
    """
    manifest = json.loads((SERVER / "package.json").read_text())
    out: dict[str, Path] = {}
    for subpath, target in manifest.get("exports", {}).items():
        if subpath in UNGATED_SUBPATHS:
            continue
        rel = target["import"] if isinstance(target, dict) else target
        out[f"{SERVER_PKG}{subpath[1:]}"] = SERVER / rel
    out["mirage (cli binary)"] = CLI / "dist/bin/mirage.js"
    out["mirage-bash (cli binary)"] = CLI / "dist/bin/mirage-bash.js"
    return out


def bootstrap_target(bin_path: Path) -> Path:
    """Resolve the single relative dynamic import inside a CLI bin bootstrap.

    CLI bin entrypoints enable Node's compile cache before dynamically
    importing their compiled module graph. Requiring only ``module`` (or
    ``node:module``) as a static import keeps that ordering intact, and
    requiring exactly one relative dynamic import prevents silent empty
    walks when the bundler output shape changes.

    Args:
        bin_path (Path): Built CLI bin entrypoint script.

    Returns:
        Path: Resolved target module file imported by ``bin_path``.

    Raises:
        UnresolvedImport: If a non-``module`` static import is present, if
            there is not exactly one dynamic import, if that import is not
            relative (``./`` or ``../``), or if the target file is missing.
    """
    source = bin_path.read_text()
    for spec, type_only in static_imports(source):
        if type_only:
            continue
        if spec not in BOOTSTRAP_IMPORTS:
            raise UnresolvedImport(
                f"{bin_path.name} statically imports {spec!r} before "
                f"enabling the compile cache; allow only "
                f"{sorted(BOOTSTRAP_IMPORTS)}"
            )
    targets = [m.group("spec") for m in DYNAMIC_IMPORT_RE.finditer(source)]
    if len(targets) != 1:
        raise UnresolvedImport(
            f"{bin_path.name} must contain exactly one dynamic import(), "
            f"found {len(targets)}: {targets!r}"
        )
    spec = targets[0]
    if not (spec.startswith("./") or spec.startswith("../")):
        raise UnresolvedImport(
            f"{bin_path.name} dynamic import {spec!r} is not relative "
            f"('./' or '../')"
        )
    resolved = (bin_path.parent / spec).resolve()
    if not resolved.is_file():
        raise UnresolvedImport(
            f"{bin_path.name} dynamically imports {spec}, which resolves to "
            f"no file ({resolved}); the walk below it would be silent"
        )
    return resolved


def check_entries() -> list[str]:
    """Fail an entry whose static graph reaches a heavy package.

    Returns:
        list[str]: one line per offending (entry, specifier).
    """
    problems: list[str] = []
    for name, path in sorted(gated_entries().items()):
        if not path.is_file():
            problems.append(
                f"{name}: {path} is missing; run "
                f"`pnpm -r build` before this gate"
            )
            continue
        try:
            walk_entry = (
                bootstrap_target(path) if name in CLI_BINARY_ENTRIES else path
            )
            bare, walked = bare_specifiers(walk_entry)
        except UnresolvedImport as err:
            problems.append(f"{name}: {err}")
            continue
        for spec in sorted(bare):
            if spec.startswith(HEAVY):
                problems.append(
                    f"{name} reaches {spec} (walked {', '.join(walked)})"
                )
    return problems


def check_cli_sources() -> list[str]:
    """Fail a CLI source that imports the server barrel by its bare name.

    No file exemptions, deliberately: the two that most want one
    (`mcp.ts`, `workspace.ts`) are the two whose regression costs the
    most, so whitelisting them would blind the gate to its own subject.
    A type-only import is allowed, because `verbatimModuleSyntax` erases
    it and it reaches no module at runtime.

    Returns:
        list[str]: one line per offending file.
    """
    problems: list[str] = []
    for path in sorted((CLI / "src").rglob("*.ts")):
        for spec, type_only in static_imports(path.read_text()):
            if spec == SERVER_PKG and not type_only:
                problems.append(
                    f"{path.relative_to(TS)} imports {SERVER_PKG} bare; "
                    f"use the subpath that supplies the symbol"
                )
                break
    return problems


PROXY_ENV_KEYS = frozenset(
    {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}
)


def isolated_cli_env(
    home: Path, base: Mapping[str, str] | None = None
) -> dict[str, str]:
    """Build a hermetic subprocess environment for Python CLI probes.

    Clears inherited ``MIRAGE_*`` settings, Click completion triggers, and
    proxy variables, then points ``MIRAGE_HOME`` at an empty directory and
    ``MIRAGE_DAEMON_URL`` at loopback with proxies bypassed.

    Args:
        home (Path): An empty temporary directory for ``MIRAGE_HOME``.
        base (Mapping[str, str] | None): Starting environment; defaults to
            ``os.environ``.

    Returns:
        dict[str, str]: Isolated environment variables for the probe process.
    """
    source = os.environ if base is None else base
    env = {
        key: value
        for key, value in source.items()
        if not key.startswith("MIRAGE_")
        and not (key.startswith("_") and key.endswith("_COMPLETE"))
        and key.lower() not in PROXY_ENV_KEYS
    }
    env["MIRAGE_HOME"] = str(home)
    env["MIRAGE_DAEMON_URL"] = "http://127.0.0.1:8765"
    env["no_proxy"] = "*"
    return env


def heavy_python_modules(
    statement: str,
    heavy: tuple[str, ...] = PY_HEAVY,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """The heavy modules one python statement leaves loaded.

    Runs in a fresh interpreter, so nothing this process imported counts.

    Args:
        statement (str): Python source to run, e.g. ``import x``.
        heavy (tuple[str, ...]): the module prefixes that count as heavy.
        env (Mapping[str, str] | None): optional environment for the child
            interpreter.

    Returns:
        list[str]: the loaded module names under a ``heavy`` prefix.
    """
    probe = f"{statement}\nimport sys\nprint('\\n'.join(sys.modules))"
    out = subprocess.run(
        [sys.executable, "-c", probe],
        cwd=ROOT / "python",
        env=dict(env) if env is not None else None,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    return sorted(
        name
        for name in out
        if any(name == h or name.startswith(h + ".") for h in heavy)
    )


def check_python_cli() -> list[str]:
    """Fail when importing the python CLI entry, or a module one of its
    verbs imports, loads a heavy module.

    Returns:
        list[str]: one line per heavy module reached.
    """
    with tempfile.TemporaryDirectory() as tmp:
        env = isolated_cli_env(Path(tmp))
        problems = [
            f"python {PY_CLI_ENTRY} loads {name}"
            for name in heavy_python_modules(
                f"from {PY_CLI_ENTRY} import app", env=env
            )
        ]
        problems += [
            f"python shell loads {name}"
            for name in heavy_python_modules(
                PY_SHELL_PROBE, PY_VERB_HEAVY, env=env
            )
        ]
    return problems


def barrel_collisions(init: Path) -> list[str]:
    """The lazy names a package barrel shares with its own submodules.

    Importing ``pkg.name`` binds the module as the package attribute
    ``name``, so a lazy ``name`` that never reached ``__getattr__`` reads
    back as the module from then on.

    Args:
        init (Path): a package ``__init__.py``.

    Returns:
        list[str]: the exported names that are also submodule names.
    """
    exports: dict[str, tuple[str, ...]] = {}
    for node in ast.parse(init.read_text()).body:
        if (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "_EXPORTS"
            and node.value is not None
        ):
            exports = ast.literal_eval(node.value)
    children = {p.stem for p in init.parent.glob("*.py")}
    children |= {p.parent.name for p in init.parent.glob("*/__init__.py")}
    return sorted({n for names in exports.values() for n in names} & children)


def check_python_barrels() -> list[str]:
    """Fail when a lazy barrel exports a name its submodule also takes.

    Returns:
        list[str]: one line per shadowed name.
    """
    return [
        f"python {init.parent.relative_to(ROOT)} exports {name}, "
        f"which its submodule {name} shadows once imported"
        for init in sorted((ROOT / "python/mirage").rglob("__init__.py"))
        for name in barrel_collisions(init)
    ]


def check_splitting() -> list[str]:
    """Fail if tsup's code splitting has been turned off.

    Splitting is what lets one module shared by two entries stay one
    module. Without it esbuild copies it into each entry, so the seven
    leaf subpaths stop sharing `paths`/`daemon_config` with the barrel and
    each grows its own duplicate -- and any class reached from two entries
    (`DaemonConfigError`) exists twice, so `instanceof` across them
    silently stops matching.

    Returns:
        list[str]: one line per place splitting is disabled.
    """
    problems: list[str] = [
        f"{config.relative_to(TS)} sets `splitting: false`"
        for config in (SERVER / "tsup.config.ts", TS / "tsup.base.config.ts")
        if re.search(r"splitting:\s*false", config.read_text())
    ]
    manifest = json.loads((SERVER / "package.json").read_text())
    if "--no-splitting" in manifest.get("scripts", {}).get("build", ""):
        problems.append("packages/server build script passes `--no-splitting`")
    return [
        f"{p}; that duplicates a shared module into every entry and "
        f"breaks `instanceof` across two of them"
        for p in problems
    ]


# Each case is a module source and whether the gate should call it heavy.
# The block form is first because its absence is what made the first
# version of this gate blind to a straight revert of the change it guards.
SELFTEST_IMPORTS = (
    ("import {\n  A,\n  B,\n} from '@struktoai/mirage-node'", True),
    ("import { a } from '@struktoai/mirage-node'", True),
    ("import '@struktoai/mirage-node'", True),
    ("export { a } from 'fastify'", True),
    ("import { a } from '@fastify/multipart'", True),
    ("const { a } = await import('@struktoai/mirage-node')", False),
    ("const { a } = await import(\n  '@struktoai/mirage-node'\n)", False),
    ("import { a } from 'node:fs'", False),
    ("import { a } from '@struktoai/mirage-core/utils/sort'", False),
    (
        "program.option('--from <branch>', 'Branch to fork from', 'jose')",
        False,
    ),
)

# The other half of the gate: which spellings count as importing the
# barrel from a CLI source.
SELFTEST_BARREL = (
    ("import { A } from '@struktoai/mirage-server'", True),
    ("import {\n  A,\n  B,\n} from '@struktoai/mirage-server'", True),
    ("import '@struktoai/mirage-server'", True),
    ("import type { A } from '@struktoai/mirage-server'", False),
    ("import { A } from '@struktoai/mirage-server/paths'", False),
    ("const { A } = await import('@struktoai/mirage-server')", False),
)

# The python half: a heavy module reached through a lazy barrel name must
# count, and a leaf that loads none must not.
SELFTEST_PYTHON = (
    ("import mirage.config", True),
    ("from mirage import Workspace", True),
    ("import mirage", False),
    ("import mirage.types", False),
)
SELFTEST_PYTHON_VERB = (
    ("import mirage.policy.policies", True),
    ("import mirage.cli.workspace", True),
    ("import yaml", True),
    ("import mirage.policy.errors", False),
)


def selftest(tmp: Path) -> int:
    """Prove the gate's own patterns see what it claims they see.

    Args:
        tmp (Path): A writable directory for fixture modules.

    Returns:
        int: 0 when every case classifies correctly.
    """
    failures = 0
    fixture = tmp / "fixture.js"
    for source, want in SELFTEST_IMPORTS:
        fixture.write_text(source + "\n")
        bare, _ = bare_specifiers(fixture)
        got = any(spec.startswith(HEAVY) for spec in bare)
        if got != want:
            failures += 1
            print(f"  walker: {source!r} -> heavy={got}, want {want}")
    for source, want in SELFTEST_BARREL:
        got = any(
            spec == SERVER_PKG and not type_only
            for spec, type_only in static_imports(source)
        )
        if got != want:
            failures += 1
            print(f"  barrel: {source!r} -> bare={got}, want {want}")
    fixture.write_text("import { a } from './missing.js'\n")
    try:
        bare_specifiers(fixture)
    except UnresolvedImport:
        pass
    else:
        failures += 1
        print(
            "  walker: an unresolvable relative import was skipped in "
            "silence instead of raising"
        )
    for statement, want in SELFTEST_PYTHON:
        got = bool(heavy_python_modules(statement))
        if got != want:
            failures += 1
            print(f"  python: {statement!r} -> heavy={got}, want {want}")
    for statement, want in SELFTEST_PYTHON_VERB:
        got = bool(heavy_python_modules(statement, PY_VERB_HEAVY))
        if got != want:
            failures += 1
            print(f"  python verb: {statement!r} -> heavy={got}, want {want}")
    package = tmp / "pkg"
    package.mkdir()
    (package / "leaf.py").write_text("")
    init = package / "__init__.py"
    for exported, expected in (("leaf", ["leaf"]), ("other", [])):
        init.write_text(f"_EXPORTS: dict = {{'pkg.leaf': ({exported!r}, )}}\n")
        shadowed = barrel_collisions(init)
        if shadowed != expected:
            failures += 1
            print(f"  barrel name {exported!r} -> {shadowed}, want {expected}")
    clean_home = tmp / "clean_home"
    clean_home.mkdir()
    poisoned = {
        "PATH": os.environ.get("PATH", ""),
        "MIRAGE_HOME": str(tmp / "poisoned_home"),
        "MIRAGE_CONTEXT": "missing-context",
        "MIRAGE_TOKEN": "stale-token",
        "MIRAGE_AUTH_TOKEN": "stale-auth-token",
        "HTTP_PROXY": "http://127.0.0.1:1",
        "NO_PROXY": "unrelated.local",
        "_MIRAGE_COMPLETE": "complete_bash",
    }
    isolated = isolated_cli_env(clean_home, poisoned)
    if (
        isolated.get("MIRAGE_HOME") != str(clean_home)
        or isolated.get("MIRAGE_DAEMON_URL") != "http://127.0.0.1:8765"
        or isolated.get("no_proxy") != "*"
        or any(
            k in isolated
            for k in (
                "MIRAGE_CONTEXT",
                "MIRAGE_TOKEN",
                "MIRAGE_AUTH_TOKEN",
                "HTTP_PROXY",
                "NO_PROXY",
                "_MIRAGE_COMPLETE",
            )
        )
    ):
        failures += 1
        print(f"  isolated env kept polluted settings: {isolated!r}")
    boot_root = tmp / "boot"
    bin_dir = boot_root / "bin"
    bin_dir.mkdir(parents=True)
    main_chunk = boot_root / "main-HASH.js"
    reexport_chunk = boot_root / "chunk-REEXPORT.js"
    reexport_chunk.write_text("import { a } from '@struktoai/mirage-node'\n")
    main_chunk.write_text("export { a } from './chunk-REEXPORT.js'\n")
    local_chunk = bin_dir / "local.js"
    local_chunk.write_text("export const ok = true\n")
    boot_file = bin_dir / "mirage.js"
    bootstrap_cases = 0

    for label, source, want_target in (
        (
            "tsup stripped module + ../ chunk",
            "import { enableCompileCache } from 'module'\n"
            "enableCompileCache()\n"
            "const { main } = await import('../main-HASH.js')\n",
            main_chunk.resolve(),
        ),
        (
            "node:module + ./ chunk",
            "import { enableCompileCache } from 'node:module'\n"
            "enableCompileCache()\n"
            "const { main } = await import('./local.js')\n",
            local_chunk.resolve(),
        ),
    ):
        bootstrap_cases += 1
        boot_file.write_text(source)
        got_target = bootstrap_target(boot_file)
        if got_target != want_target:
            failures += 1
            print(f"  bootstrap {label}: got {got_target}, want {want_target}")
        if label == "tsup stripped module + ../ chunk":
            bare, _ = bare_specifiers(got_target)
            if not any(spec.startswith(HEAVY) for spec in bare):
                failures += 1
                print(
                    "  bootstrap: heavy package behind re-export chunk was "
                    "not caught"
                )

    for label, source in (
        (
            "zero targets",
            "import { enableCompileCache } from 'module'\n"
            "enableCompileCache()\n",
        ),
        (
            "two targets",
            "import { enableCompileCache } from 'module'\n"
            "await import('../main-HASH.js')\n"
            "await import('./local.js')\n",
        ),
        (
            "missing target",
            "import { enableCompileCache } from 'module'\n"
            "await import('../missing.js')\n",
        ),
        (
            "non-relative target",
            "import { enableCompileCache } from 'module'\n"
            "await import('@struktoai/mirage-node')\n",
        ),
        (
            "static bare package",
            "import { enableCompileCache } from 'module'\n"
            "import { Command } from 'commander'\n"
            "await import('../main-HASH.js')\n",
        ),
        (
            "static chunk import",
            "import { enableCompileCache } from 'module'\n"
            "import '../chunk-REEXPORT.js'\n"
            "await import('../main-HASH.js')\n",
        ),
    ):
        bootstrap_cases += 1
        boot_file.write_text(source)
        try:
            bootstrap_target(boot_file)
        except UnresolvedImport:
            pass
        else:
            failures += 1
            print(f"  bootstrap {label}: expected UnresolvedImport")

    total = (
        len(SELFTEST_IMPORTS)
        + len(SELFTEST_BARREL)
        + len(SELFTEST_PYTHON)
        + len(SELFTEST_PYTHON_VERB)
        + bootstrap_cases
        + 4
    )
    if failures:
        print(
            f"\n{failures} of {total} selftest case(s) failed; the gate "
            f"is blind to a shape it claims to catch"
        )
        return 1
    print(f"selftest OK: {total} import shapes covered")
    return 0


def main() -> int:
    if "--selftest" in sys.argv[1:]:
        with tempfile.TemporaryDirectory() as tmp:
            return selftest(Path(tmp))
    problems = (
        check_entries()
        + check_cli_sources()
        + check_splitting()
        + check_python_cli()
        + check_python_barrels()
    )
    if problems:
        print(f"{len(problems)} cold-start regression(s):")
        for line in problems:
            print(f"  {line}")
        print(
            "\nEach one costs every mirage spawn or breaks a lazy barrel. "
            "See the barrel note under Patterns in CLAUDE.md."
        )
        return 1
    print(
        f"cli cold start: {len(gated_entries())} entries reach no heavy "
        f"package; no cli source imports the server barrel bare; "
        f"python {PY_CLI_ENTRY} and its verbs load no heavy module; no lazy barrel "
        f"name is a submodule's"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
