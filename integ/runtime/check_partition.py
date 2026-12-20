import argparse
import json
import os
import re
import subprocess
import tempfile
import textwrap
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TOOLS = ROOT / "integ/tools"
WORKFLOW = ROOT / ".github/workflows/test_integ.yml"
# The integ/tools folders that hold runtime suites, as run.py, run.ts,
# cli.sh and the workflow list them, and the ones other runners own: the
# battery's MCP and OpenAPI cases and the access suite's tool sources.
TOOL_SUITES = ("code_mode", "functions", "mcp_stdio", "script")
OTHER_TOOLS = ("graphql", "mcp", "openapi", "sources")


def select(names: list[str], entries: str) -> list[str]:
    """Expand suite or folder selectors, refusing overlaps and unknown names.

    Args:
        names (list[str]): every discovered runtime suite.
        entries (str): space-separated selectors from the workflow.
    """
    selected: list[str] = []
    for entry in entries.split():
        matches = [
            name
            for name in names
            if name == entry or name.startswith(entry + "/")
        ]
        if not matches:
            raise ValueError(f"unknown suite or folder: {entry}")
        selected.extend(matches)
    if not selected:
        raise ValueError("empty suite selection")
    duplicates = [
        name for name, count in Counter(selected).items() if count > 1
    ]
    if duplicates:
        raise ValueError(f"suites selected more than once: {duplicates}")
    return sorted(selected)


def partition(
    names: list[str], selectors: dict[str, str], remainder: str
) -> dict[str, list[str]]:
    """Partition the complete inventory, including optional backend suites.

    Args:
        names (list[str]): all discovered runtime suite names.
        selectors (dict[str, str]): the named legs' selectors.
        remainder (str): the leg assigned otherwise-unclaimed suites.
    """
    parts = {leg: select(names, entries) for leg, entries in selectors.items()}
    claimed = Counter(name for part in parts.values() for name in part)
    duplicates = [name for name, count in claimed.items() if count > 1]
    if duplicates:
        raise ValueError(f"suites claimed more than once: {duplicates}")
    parts[remainder] = sorted(set(names) - claimed.keys())
    if not parts[remainder]:
        raise ValueError(f"leg {remainder} is empty")
    return parts


def workflow(text: str) -> tuple[str, list[str], dict[str, str], str]:
    """Read the actual runtime matrix, selectors and resolver.

    Args:
        text (str): integration workflow YAML.
    """
    block = text.split("  integ-runtime:\n", 1)[1]
    block = re.split(r"^  [a-z][a-z0-9-]*:\n", block, maxsplit=1, flags=re.M)[
        0
    ]
    matrix = re.search(r"^        leg: \[([^\]]+)\]$", block, re.M)
    if matrix is None:
        raise ValueError("runtime matrix must declare its legs")
    legs = [name.strip() for name in matrix[1].split(",")]
    selectors = {
        leg.lower(): json.loads(value)
        for leg, value in re.findall(
            r'^      LEG_([A-Z0-9]+)_SUITES: (".*")$', block, re.M
        )
    }
    resolver = block.split("      - name: Resolve this leg's suites\n", 1)[1]
    resolver = resolver.split("        run: |\n", 1)[1]
    resolver = re.split(r"^      - ", resolver, maxsplit=1, flags=re.M)[0]
    return block, legs, selectors, textwrap.dedent(resolver)


def check() -> tuple[list[str], dict[str, str], dict[str, list[str]], str]:
    """Prove each suite occurs once across the workflow's legs."""
    folders = {path.name for path in TOOLS.iterdir() if path.is_dir()}
    if folders != set(TOOL_SUITES) | set(OTHER_TOOLS):
        raise ValueError(
            "integ/tools folders no runner claims or that are gone: "
            f"{sorted(folders ^ (set(TOOL_SUITES) | set(OTHER_TOOLS)))}"
        )
    root = ROOT / "integ/runtime"
    paths = [(path, root) for path in root.rglob("*.json")]
    for folder in TOOL_SUITES:
        paths += [(path, TOOLS) for path in (TOOLS / folder).rglob("*.json")]
    names = []
    for path, base in paths:
        name = path.relative_to(base).with_suffix("").as_posix()
        names.append(name)
        seen: set[str] = set()
        for case in json.loads(path.read_text())["cases"]:
            key = json.dumps(case, sort_keys=True)
            if key in seen:
                raise ValueError(
                    f"duplicate runtime case: {name}/{case['id']}"
                )
            seen.add(key)
    names.sort()
    if len(names) != len(set(names)):
        raise ValueError("a runtime suite name occurs twice")
    if any(
        re.fullmatch(r"[a-z0-9_+]+/[a-z0-9_+]+", name) is None
        for name in names
    ):
        raise ValueError(
            "runtime suites must use <folder>/<name> in [a-z0-9_+]"
        )
    text = WORKFLOW.read_text()
    block, legs, selectors, resolver = workflow(text)
    remainders = set(legs) - selectors.keys()
    if len(remainders) != 1:
        raise ValueError("runtime matrix must have exactly one remainder leg")
    (remainder,) = remainders
    parts = partition(names, selectors, remainder)
    if len(legs) != len(set(legs)) or set(legs) != set(parts):
        raise ValueError("runtime matrix and suite partitions disagree")
    if sorted(name for part in parts.values() for name in part) != names:
        raise ValueError(
            "runtime suites are not an exhaustive disjoint partition"
        )
    mongo = re.search(r"^      mongodb:\n((?:^ {8,}.*\n)+)", block, re.M)
    mongo_image = re.search(
        r"^        image: \$\{\{ matrix\.leg == '([^']+)' && '[^']+' \|\| '' \}\}$",
        mongo[1] if mongo else "",
        re.M,
    )
    if not mongo_image or mongo_image[1] != remainder:
        raise ValueError(f"MongoDB service must start only on leg {remainder}")
    if "backend/mongodb" not in parts[remainder]:
        raise ValueError(f"backend/mongodb must run on leg {remainder}")

    gate = text.partition("\n  gate:\n")[2]
    gate_step = gate.partition(
        "      - name: Require every selected matrix leg to complete with success\n",
    )[2]
    gate_step = re.split(r"^ {0,6}[^ \n]", gate_step, maxsplit=1, flags=re.M)[
        0
    ]
    expected_arrays = re.findall(
        r"^ *expected\+=\((.*?)\)$", gate_step, re.M | re.S
    )
    gated_jobs = re.findall(
        r'"(integ-runtime[^"\n]*|integ-sandboxes[^"\n]*)"',
        "\n".join(expected_arrays),
    )
    expected_jobs = [f"integ-runtime ({leg})" for leg in legs] + [
        "integ-sandboxes"
    ]
    if Counter(gated_jobs) != Counter(expected_jobs):
        raise ValueError(
            "integ-gate must require each runtime leg and integ-sandboxes once"
        )
    compatibility = {
        "pyodide/network",
        "pyodide/invoke",
        "pyodide/containment",
    }
    owners = [
        leg for leg, suites in parts.items() if "pyodide/network" in suites
    ]
    if len(owners) != 1 or not compatibility <= set(parts[owners[0]]):
        raise ValueError("oldest Pyodide suites must share exactly one leg")
    if block.count("contains(env.SUITES, 'pyodide/network')") != 1:
        raise ValueError(
            "oldest Pyodide check must run once on its suite's leg"
        )
    if (
        "runtime/run.ts pyodide/network pyodide/invoke pyodide/containment"
        not in block
    ):
        raise ValueError("oldest Pyodide compatibility coverage changed")
    if "INTEG_RUNTIMES:" in block:
        raise ValueError(
            "runtime partitions must keep every supported interpreter"
        )
    return names, selectors, parts, resolver


def selftest(
    names: list[str],
    selectors: dict[str, str],
    parts: dict[str, list[str]],
    resolver: str,
) -> None:
    """Exercise the workflow's own selection shell without running any suite.

    Args:
        names (list[str]): the discovered suite inventory.
        selectors (dict[str, str]): workflow selector declarations.
        parts (dict[str, list[str]]): the expected disjoint partitions.
        resolver (str): the actual workflow resolver shell.
    """
    resolver = resolver[resolver.index("all=$(printf") :]
    prefix = "set -euo pipefail\nexport LC_ALL=C\n"
    prefix += "names=(" + " ".join(names) + ")\n"
    prefix += (
        "minio_suites=(unused)\ngdrive_suites=(write/pwrite)\nwasi_suites=(unused)\n"
        "box_suites=(unused)\nssh_suites=(unused)\nmongo_suites=(backend/mongodb)\n"
        "relay_suites=(monty_remote/remote)\n"
    )
    base = {
        f"LEG_{leg.upper()}_SUITES": entries
        for leg, entries in selectors.items()
    }
    probes = [(leg, {}, suites) for leg, suites in parts.items()]
    (remainder,) = parts.keys() - selectors.keys()
    probes.extend(
        [
            ("gone", {}, None),
            ("a", {"LEG_A_SUITES": "gone"}, None),
            ("a", {"LEG_A_SUITES": ""}, None),
            ("a", {"LEG_A_SUITES": "path/cwd path/cwd"}, None),
            ("a", {"LEG_A_SUITES": "path path/cwd"}, None),
            ("a", {"LEG_A_SUITES": selectors["b"]}, None),
            ("a", {"LEG_A_SUITES": selectors["a"] + " backend/mongodb"}, None),
            (
                remainder,
                {
                    "LEG_A_SUITES": " ".join(
                        [selectors["a"], *parts[remainder]]
                    )
                },
                None,
            ),
        ]
    )
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / "env"
        for leg, changes, expected in probes:
            output.write_text("")
            proc = subprocess.run(
                ["bash", "-c", prefix + resolver],
                cwd=ROOT,
                env={
                    **os.environ,
                    **base,
                    **changes,
                    "LEG": leg,
                    "GITHUB_ENV": str(output),
                },
                capture_output=True,
                text=True,
            )
            if expected is None:
                if proc.returncode == 0:
                    raise ValueError(
                        f"invalid partition accepted: {leg}, {changes}"
                    )
            else:
                if proc.returncode != 0:
                    raise ValueError(proc.stderr)
                flags = dict(
                    line.split("=", 1)
                    for line in output.read_text().splitlines()
                )
                actual = flags["SUITES"].split()
                if actual != expected:
                    raise ValueError(
                        f"workflow resolver differs for leg {leg}"
                    )
                for flag, suite in (
                    ("NEEDS_GDRIVE", "write/pwrite"),
                    ("NEEDS_MONTY_RELAY", "monty_remote/remote"),
                ):
                    if (flags.get(flag) == "1") != (suite in expected):
                        raise ValueError(
                            f"{flag} selection differs for leg {leg}"
                        )
    print(
        f"runtime resolver: {len(probes)} positive and rejection probes passed"
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args()
    names, selectors, parts, resolver = check()
    if args.selftest:
        selftest(names, selectors, parts, resolver)
    print(
        f"runtime partition: {len(names)} suites across {len(parts)} disjoint legs"
    )


if __name__ == "__main__":
    main()
