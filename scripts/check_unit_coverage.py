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
import json
import re
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import TypedDict

from check_layout_parity import TS_PACKAGES

ROOT = Path(__file__).resolve().parent.parent
BASELINE = ROOT / "scripts" / "coverage" / "baseline.json"
EXCLUSIONS = ROOT / "scripts" / "coverage" / "exclusions.json"
HOSTS = ("python", "typescript")

# A package is the first directory under the source root, except under
# these, where it is the next one down: core/s3 and
# commands/builtin/generic are packages, core and commands are not.
NESTED = frozenset(
    {
        "commands",
        "commands/builtin",
        "commands/cli",
        "commands/cli/builtin",
        "core",
        "vfs",
        "workspace",
    }
)
ROOT_PACKAGE = "(root)"

# Service clients share one floor across backends, as they did before they
# moved beside the operations they serve. The HTTP helpers called client
# in api, google, msgraph and wandb still belong to those packages.
CLIENT_MODULES = frozenset(
    {
        "core/api/base",
        "core/api/http",
        "core/api/pool",
        "core/api/responses",
        "core/email/imap",
        "core/google/api_client",
    }
)

# Two runs of one commit differ by a few lines (a retry, a race, a
# timer), so a package may sit this far under its floor and pass.
SLACK_POINTS = 0.5
SLACK_ITEMS = 2

PYTHON_PREFIX = "mirage/"
TS_SOURCE = re.compile(r"/packages/([^/]+)/src/(.+)$")


class CoverageError(Exception):
    pass


class IstanbulFile(TypedDict):
    s: dict[str, int]
    b: dict[str, list[int]]


@dataclass
class PythonFile:
    executed: set[int]
    missing: set[int]
    taken: set[tuple[int, ...]]
    untaken: set[tuple[int, ...]]

    @property
    def lines(self) -> set[int]:
        return self.executed | self.missing

    @property
    def branches(self) -> set[tuple[int, ...]]:
        return self.taken | self.untaken


@dataclass
class Count:
    covered: int = 0
    total: int = 0

    @property
    def percent(self) -> float:
        return 100.0 * self.covered / self.total if self.total else 100.0

    @property
    def missed(self) -> int:
        return self.total - self.covered


def python_counts(reports: list[Path]) -> list[tuple[str, Count]]:
    """Read coverage.py JSON reports, adding up the shards.

    Args:
        reports (list[Path]): one report per test shard, each written by
            `pytest --cov --cov-report=json:...` from python/.

    Returns:
        list[tuple[str, Count]]: each file's path under mirage/ and its
            covered lines plus branches.
    """
    merged: dict[str, PythonFile] = {}
    for report in reports:
        data = json.loads(report.read_text())
        if not data["meta"]["branch_coverage"]:
            raise CoverageError(f"{report}: measured without branch coverage")
        for name, entry in data["files"].items():
            if not name.startswith(PYTHON_PREFIX):
                raise CoverageError(
                    f"{report}: {name} is not under {PYTHON_PREFIX}"
                )
            ran = PythonFile(
                set(entry["executed_lines"]),
                set(entry["missing_lines"]),
                {tuple(arc) for arc in entry["executed_branches"]},
                {tuple(arc) for arc in entry["missing_branches"]},
            )
            seen = merged.get(name)
            if seen is None:
                merged[name] = ran
                continue
            if seen.lines != ran.lines or seen.branches != ran.branches:
                raise CoverageError(
                    f"{report}: {name} has other lines than an earlier report"
                )
            seen.executed |= ran.executed
            seen.taken |= ran.taken
    return [
        (
            name.removeprefix(PYTHON_PREFIX),
            Count(
                len(f.executed) + len(f.taken), len(f.lines) + len(f.branches)
            ),
        )
        for name, f in merged.items()
    ]


def typescript_counts(reports: list[Path]) -> list[tuple[str, Count]]:
    """Read vitest's coverage-final.json reports, adding up the shards.

    Args:
        reports (list[Path]): one report per package per test leg; a
            package split across legs has one report per leg.

    Returns:
        list[tuple[str, Count]]: each file's path in python's layout
            (scripts/check_layout_parity.py's TS_PACKAGES) and its
            covered statements plus branches.
    """
    merged: dict[str, IstanbulFile] = {}
    for report in reports:
        data: dict[str, IstanbulFile] = json.loads(report.read_text())
        for name, entry in data.items():
            match = TS_SOURCE.search(name)
            if match is None:
                raise CoverageError(
                    f"{report}: {name} is outside packages/*/src"
                )
            source = "/".join(match.groups())
            seen = merged.get(source)
            if seen is None:
                merged[source] = {
                    "s": dict(entry["s"]),
                    "b": {key: list(arms) for key, arms in entry["b"].items()},
                }
                continue
            if seen["s"].keys() != entry["s"].keys() or {
                key: len(arms) for key, arms in seen["b"].items()
            } != {key: len(arms) for key, arms in entry["b"].items()}:
                raise CoverageError(
                    f"{report}: {source} maps its statements unlike an earlier report"
                )
            for key, hits in entry["s"].items():
                seen["s"][key] += hits
            for key, arms in entry["b"].items():
                seen["b"][key] = [a + b for a, b in zip(seen["b"][key], arms)]
    counts = []
    for source, entry in merged.items():
        package, rel = source.split("/", 1)
        prefix = TS_PACKAGES.get(package, package)
        arms = [hits for branch in entry["b"].values() for hits in branch]
        covered = sum(1 for hits in entry["s"].values() if hits)
        covered += sum(1 for hits in arms if hits)
        name = f"{prefix}/{rel}" if prefix else rel
        counts.append((name, Count(covered, len(entry["s"]) + len(arms))))
    return counts


def package_of(name: str) -> str:
    """Name the package a source file counts toward.

    Args:
        name (str): the file's path under the source root.

    Returns:
        str: its package, or ROOT_PACKAGE for a file at the root.
    """
    path = PurePosixPath(name)
    if path.with_suffix("").as_posix() in CLIENT_MODULES or (
        len(path.parts) == 3
        and path.parts[0] == "core"
        and path.parent.name not in {"api", "google", "msgraph", "wandb"}
        and path.stem == "client"
    ):
        return "clients"
    taken: list[str] = []
    for part in path.parent.parts:
        taken.append(part)
        if "/".join(taken) not in NESTED:
            break
    return "/".join(taken) or ROOT_PACKAGE


def measure(
    counts: list[tuple[str, Count]], exclusions: dict[str, str]
) -> tuple[dict[str, Count], list[str]]:
    """Add up each package's files, leaving out the excluded ones.

    Args:
        counts (list[tuple[str, Count]]): each file and its count.
        exclusions (dict[str, str]): path prefix (a file or directory)
            to the reason it is not measured.

    Returns:
        tuple[dict[str, Count], list[str]]: each package's count, and
            the exclusions that matched no file.
    """
    found: dict[str, Count] = {}
    used: set[str] = set()
    for name, count in counts:
        prefix = next(
            (p for p in exclusions if name == p or name.startswith(p + "/")),
            None,
        )
        if prefix is not None:
            used.add(prefix)
            continue
        package = found.setdefault(package_of(name), Count())
        package.covered += count.covered
        package.total += count.total
    return found, sorted(set(exclusions) - used)


def floor_of(package: str, floors: dict[str, float], target: float) -> float:
    """The coverage a package may not fall under: the target, or its
    lower recorded floor while it is still below the target.

    Args:
        package (str): the package.
        floors (dict[str, float]): the host's recorded floors.
        target (float): the target percentage.

    Returns:
        float: the floor in percent.
    """
    return min(floors.get(package, target), target)


def problems(
    found: dict[str, Count],
    floors: dict[str, float],
    target: float,
    stale: list[str],
) -> list[str]:
    """Everything that fails the gate.

    Args:
        found (dict[str, Count]): each package's count.
        floors (dict[str, float]): the host's recorded floors.
        target (float): the target percentage.
        stale (list[str]): exclusions that matched no file.

    Returns:
        list[str]: one line per failure.
    """
    out = [f"{prefix}: excluded but matches no file" for prefix in stale]
    out += [
        f"{package}: has a floor but no file any more"
        for package in sorted(set(floors) - set(found))
    ]
    for package, count in sorted(found.items()):
        if not count.total:
            continue
        floor = floor_of(package, floors, target)
        slack = max(SLACK_POINTS, 100.0 * SLACK_ITEMS / count.total)
        if count.percent < floor - slack:
            out.append(
                f"{package}: {count.percent:.1f}% of {count.total} lines and "
                f"branches, under its floor of {floor:.1f}%"
            )
    return out


def raised(
    found: dict[str, Count],
    floors: dict[str, float],
    target: float,
    add: bool = False,
) -> dict[str, float]:
    """The floors after this measure: a recorded floor rises to the
    measure and never drops, and a package at the target loses its floor.
    A package under the target with no floor gets one only when ``add``
    is set; otherwise the target still holds it, so a package that falls
    from the target cannot be granted a lower floor by a rewrite.

    Args:
        found (dict[str, Count]): each package's count.
        floors (dict[str, float]): the host's recorded floors.
        target (float): the target percentage.
        add (bool): also give a floor to each package under the target
            that has none.

    Returns:
        dict[str, float]: the new floors, by package.
    """
    out: dict[str, float] = {}
    for package, count in sorted(found.items()):
        if count.percent >= target or (package not in floors and not add):
            continue
        measured = count.covered * 1000 // count.total / 10
        out[package] = max(floors.get(package, measured), measured)
    return out


def report(
    host: str, found: dict[str, Count], floors: dict[str, float], target: float
) -> str:
    """A markdown table of the packages still under the target.

    Args:
        host (str): python or typescript.
        found (dict[str, Count]): each package's count.
        floors (dict[str, float]): the host's recorded floors.
        target (float): the target percentage.

    Returns:
        str: the report.
    """
    total = Count(
        sum(c.covered for c in found.values()),
        sum(c.total for c in found.values()),
    )
    under = sorted(
        ((p, c) for p, c in found.items() if c.percent < target),
        key=lambda item: -item[1].missed,
    )
    lines = [
        f"## {host.capitalize()} unit test coverage",
        "",
        f"{total.percent:.1f}% of {total.total:,} lines and branches; "
        f"{len(found) - len(under)} of {len(found)} packages at the "
        f"{target:g}% target.",
        "",
        "| package | coverage | floor | missed |",
        "|---|---:|---:|---:|",
    ]
    for package, count in under:
        floor = floor_of(package, floors, target)
        lines.append(
            f"| {package} | {count.percent:.1f}% | {floor:.1f}% | {count.missed:,} |"
        )
    return "\n".join(lines) + "\n"


def expect(holds: bool, what: str) -> None:
    if not holds:
        raise AssertionError(f"selftest: {what}")


def selftest() -> None:
    """Check the merge, the grouping and the floors on made-up reports."""
    meta = {"branch_coverage": True}
    shard_one: dict[str, list[int] | list[list[int]]] = {
        "executed_lines": [1],
        "missing_lines": [2],
        "executed_branches": [[1, 2]],
        "missing_branches": [[1, 3]],
    }
    shard_two: dict[str, list[int] | list[list[int]]] = {
        "executed_lines": [2],
        "missing_lines": [1],
        "executed_branches": [[1, 3]],
        "missing_branches": [[1, 2]],
    }
    unlike_lines = {**shard_two, "missing_lines": [1, 3]}
    unlike_branches = {**shard_two, "missing_branches": [[1, 2], [2, 3]]}
    with tempfile.TemporaryDirectory() as tmp:
        paths = [Path(tmp, "1.json"), Path(tmp, "2.json")]

        def write(
            path: Path, entry: dict[str, list[int] | list[list[int]]]
        ) -> None:
            files = {"mirage/core/s3/fs/read.py": entry}
            path.write_text(json.dumps({"meta": meta, "files": files}))

        write(paths[0], shard_one)
        write(paths[1], shard_two)
        counts = dict(python_counts(paths))
        expect(
            counts["core/s3/fs/read.py"] == Count(4, 4), "python shards add up"
        )
        for entry, what in (
            (unlike_lines, "lines"),
            (unlike_branches, "branches"),
        ):
            write(paths[1], entry)
            try:
                python_counts(paths)
            except CoverageError:
                pass
            else:
                raise AssertionError(f"selftest: unlike python {what} refused")
        paths[1].write_text(
            json.dumps({"meta": {"branch_coverage": False}, "files": {}})
        )
        try:
            python_counts(paths)
        except CoverageError:
            pass
        else:
            raise AssertionError("selftest: a lines-only report refused")

    read = "/w/typescript/packages/core/src/core/s3/fs/read.ts"
    first = {
        read: {"s": {"0": 1, "1": 0}, "b": {"0": [1, 0]}},
        "/w/typescript/packages/cli/src/run.ts": {"s": {"0": 0}, "b": {}},
    }
    second = {read: {"s": {"0": 0, "1": 4}, "b": {"0": [0, 0]}}}
    with tempfile.TemporaryDirectory() as tmp:
        paths = [Path(tmp, "1.json"), Path(tmp, "2.json")]
        for path, report in zip(paths, (first, second)):
            path.write_text(json.dumps(report))
        counts = dict(typescript_counts(paths))
        expect(counts["core/s3/fs/read.ts"] == Count(3, 4), "shards add up")
        expect(counts["cli/run.ts"] == Count(0, 1), "cli maps to python's cli")
        paths[1].write_text(json.dumps({read: {"s": {"0": 1}, "b": {}}}))
        try:
            typescript_counts(paths)
        except CoverageError:
            pass
        else:
            raise AssertionError("selftest: unlike statement maps refused")

    for name, package in {
        "core/s3/fs/read.py": "core/s3",
        "commands/builtin/generic/cat/run.py": "commands/builtin/generic",
        "commands/spec/parse.py": "commands/spec",
        "core/s3/client.py": "clients",
        "core/opfs/client.ts": "clients",
        "core/api/base.py": "clients",
        "core/api/http.ts": "clients",
        "core/api/pool.py": "clients",
        "core/api/responses.ts": "clients",
        "core/email/imap.py": "clients",
        "core/google/api_client.ts": "clients",
        "core/google/client.py": "core/google",
        "core/api/client.ts": "core/api",
        "core/msgraph/client.py": "core/msgraph",
        "core/wandb/client.ts": "core/wandb",
        "core/nextcloud/search/client.ts": "core/nextcloud",
        "core/s3/transport.ts": "core/s3",
        "auth/oauth/grant.py": "auth",
        "auth/bindings.ts": "auth",
        "server/routes/jobs.py": "server",
        "types.py": ROOT_PACKAGE,
    }.items():
        expect(package_of(name) == package, f"{name} counts toward {package}")

    found, stale = measure(
        [("fuse/fs.py", Count(0, 9)), ("core/s3/fs/read.py", Count(1, 2))],
        {"fuse": "kernel", "gone": "removed"},
    )
    expect(
        found == {"core/s3": Count(1, 2)}, "an excluded directory is left out"
    )
    expect(stale == ["gone"], "an exclusion matching nothing is reported")

    floors = {"core/s3": 80.0, "core/old": 50.0}
    found = {
        "core/s3": Count(79, 100),
        "core/dropbox": Count(9_440, 10_000),
        "core/box": Count(9_460, 10_000),
    }
    failed = problems(found, floors, 95.0, [])
    expect(any(line.startswith("core/old:") for line in failed), "stale floor")
    expect(
        not any(line.startswith("core/s3:") for line in failed),
        "two lines slack",
    )
    expect(
        any(line.startswith("core/dropbox:") for line in failed),
        "new under target",
    )
    expect(
        not any(line.startswith("core/box:") for line in failed),
        "half a point",
    )
    expect(
        raised(found, floors, 95.0) == {"core/s3": 80.0}, "floors never drop"
    )
    added = {"core/s3": 80.0, "core/dropbox": 94.4, "core/box": 94.6}
    expect(raised(found, floors, 95.0, add=True) == added, "floors added")
    expect(
        raised({"core/s3": Count(96, 100)}, floors, 95.0) == {}, "target met"
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Check each package's unit test coverage against its floor."
    )
    parser.add_argument("host", nargs="?", choices=HOSTS)
    parser.add_argument("reports", nargs="*", type=Path)
    parser.add_argument(
        "--write",
        action="store_true",
        help="raise the host's recorded floors to this measure",
    )
    parser.add_argument(
        "--add-floors",
        action="store_true",
        help="with --write, also give each package under the target a floor",
    )
    parser.add_argument(
        "--summary", type=Path, help="also append the table here"
    )
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_intermixed_args()
    if args.add_floors and not args.write:
        parser.error("--add-floors goes with --write")
    if args.selftest:
        selftest()
        if args.host is None:
            return 0
    if args.host is None or not args.reports:
        parser.error("name a host and its coverage reports")
    try:
        counts = (
            python_counts(args.reports)
            if args.host == "python"
            else typescript_counts(args.reports)
        )
    except CoverageError as error:
        print(error, file=sys.stderr)
        return 2
    baseline = json.loads(BASELINE.read_text())
    target = float(baseline["target"])
    floors: dict[str, float] = baseline[args.host]
    found, stale = measure(
        counts, json.loads(EXCLUSIONS.read_text())[args.host]
    )
    text = report(args.host, found, floors, target)
    print(text)
    if args.summary is not None:
        with args.summary.open("a") as summary:
            summary.write(text)
    if args.write:
        baseline[args.host] = raised(found, floors, target, args.add_floors)
        BASELINE.write_text(json.dumps(baseline, indent=2) + "\n")
        floors = baseline[args.host]
    failed = problems(found, floors, target, stale)
    for line in failed:
        print(line, file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
