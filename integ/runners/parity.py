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
import os
import subprocess
import sys
import tempfile
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path

from python.case_selection import read_cases, select_suite

INTEG = Path(__file__).resolve().parents[1]
SHARED_TARGETS = [
    "ram",
    "disk",
    "disk-host-links",
    "disk-git-links",
    "disk-capacity-permissions",
    "redis",
    "ram-history",
    "ram-nested",
    "ram-chain",
    "command-service",
]
S3_TARGETS = ["s3", "s3-prefix", "object-storage-prefix"]
SSH_TARGETS = ["ssh"]
GDRIVE_TARGETS = ["gdrive", "gdrive-folder", "gdrive-shared", "gapps", "gmail"]
GRAPH_TARGETS = ["onedrive", "sharepoint", "sharepoint-prefix"]
MEMORY_TARGETS = ["mem0"]


def load(host: str, files: Iterable[Path]) -> dict[tuple[str, str], dict]:
    """Read one host's emit files, rejecting repeated keys.

    Args:
        host (str): the language that emitted the rows.
        files (Iterable[Path]): the emit paths for this host.
    """
    rows: dict[tuple[str, str], dict] = {}
    origins: dict[tuple[str, str], tuple[Path, int]] = {}
    for path in files:
        for index, row in enumerate(json.loads(path.read_text()), start=1):
            target = row["target"]
            case_id = "" if "skip" in row else row["id"]
            key = (target, case_id)
            if key in origins:
                first_path, first_index = origins[key]
                raise ValueError(
                    f"duplicate emit key {(host, target, case_id)!r}: "
                    f"{first_path} row {first_index} and {path} row {index}"
                )
            rows[key] = row
            origins[key] = (path, index)
    return rows


def emit_python(out: str, target_args: list[str]) -> int:
    return subprocess.run(
        [
            sys.executable,
            str(INTEG / "runners" / "python" / "main.py"),
            "--emit",
            out,
            *target_args,
        ],
        check=False,
    ).returncode


def emit_typescript(out: str, target_args: list[str]) -> int:
    return subprocess.run(
        [
            "pnpm",
            "exec",
            "tsx",
            "runners/typescript/main.ts",
            "--emit",
            out,
            *target_args,
        ],
        cwd=INTEG,
        check=False,
    ).returncode


def diff_row(a: dict, b: dict) -> list[str]:
    if "skip" in a or "skip" in b:
        if a.get("skip") == b.get("skip"):
            return []
        return [f"skip py={a.get('skip')!r} ts={b.get('skip')!r}"]
    diffs: list[str] = []
    if a["exit"] != b["exit"]:
        diffs.append(f"exit py={a['exit']} ts={b['exit']}")
    if a["stdout"] != b["stdout"]:
        diffs.append(f"stdout py={a['stdout']!r} ts={b['stdout']!r}")
    if a["stderr"] != b["stderr"]:
        diffs.append(f"stderr py={a['stderr']!r} ts={b['stderr']!r}")
    if a["check"] != b["check"]:
        diffs.append(f"check py={a['check']!r} ts={b['check']!r}")
    return diffs


def runs_on(target: dict, host: str) -> bool:
    """Whether the runner for `host` runs this target at all.

    Args:
        target (dict): the target manifest entry.
        host (str): `python` or `typescript`, the runner's language.
    """
    return any(h == host or h.startswith(f"{host}-") for h in target["hosts"])


def scheduled_targets(
    manifest: dict,
    facets: Iterable[str],
    host: str,
    allow_skip: set[str],
    skip_targets: set[str],
) -> set[str]:
    """Targets the shard plan schedules on `host` for the given facets.

    Args:
        manifest (dict): parsed `targets.json`.
        facets (Iterable[str]): facets selected for the shard jobs.
        host (str): `python` or `typescript`.
        allow_skip (set[str]): services provisioned by another job.
        skip_targets (set[str]): targets run by another job.
    """
    facet_set = set(facets)
    return {
        target["id"]
        for target in manifest["targets"]
        if target.get("facet", "core") in facet_set
        and runs_on(target, host)
        and target.get("service") not in allow_skip
        and target["id"] not in skip_targets
    }


def inventory_diffs(
    targets_by_host: dict[str, set[str]],
    by_host: dict[str, dict[tuple[str, str], dict]],
    suite: str | None,
    manifest: dict,
) -> list[str]:
    """Check the saved rows against the selected cases for each target.

    Args:
        targets_by_host (dict[str, set[str]]): targets explicitly required
            on each host.
        by_host (dict[str, dict[tuple[str, str], dict]]): all saved rows by host.
        suite (str | None): the battery suite that produced the rows.
        manifest (dict): parsed `targets.json`.
    """
    cases = read_cases(INTEG)
    if suite:
        cases = select_suite(INTEG, cases, suite)
    expected: dict[str, set[str]] = defaultdict(set)
    for case in cases:
        for target in case["targets"]:
            expected[target].add(case["id"])
    non_root = {t["id"] for t in manifest["targets"] if t.get("non_root")}
    diffs: list[str] = []
    for host, rows in by_host.items():
        actual: dict[str, set[str]] = defaultdict(set)
        for target, case_id in rows:
            actual[target].add(case_id)
        required = targets_by_host[host]
        checked = required | actual.keys() if suite == "shared" else required
        for target in sorted(checked):
            wanted = expected[target]
            skip = rows.get((target, ""), {}).get("skip")
            if target in non_root and skip == "non_root":
                wanted = {""}
            for case_id in sorted(wanted - actual[target]):
                diffs.append(f"MISSING [{host}, {target}] {case_id!r}")
            for case_id in sorted(actual[target] - wanted):
                diffs.append(f"UNEXPECTED [{host}, {target}] {case_id!r}")
    return diffs


def main() -> None:
    default_targets = list(SHARED_TARGETS + GRAPH_TARGETS + MEMORY_TARGETS)
    if os.environ.get("S3_ENDPOINT"):
        default_targets += S3_TARGETS
    if os.environ.get("SSH_HOST"):
        default_targets += SSH_TARGETS
    if os.environ.get("GWS_URL"):
        default_targets += GDRIVE_TARGETS
    parser = argparse.ArgumentParser()
    parser.add_argument("--from", dest="source", type=Path)
    parser.add_argument("--suite", choices=["shared"])
    parser.add_argument(
        "--require-target",
        action="append",
        default=[],
        help="require this target's saved case inventory on both hosts",
    )
    parser.add_argument(
        "--require-facet",
        action="append",
        default=[],
        help="require every scheduled target in this facet on each host",
    )
    parser.add_argument(
        "--allow-skip",
        dest="allow_skip",
        default="",
        help="comma-separated services excluded from --require-facet",
    )
    parser.add_argument(
        "--skip-targets",
        dest="skip_targets",
        default="",
        help="comma-separated targets excluded from --require-facet",
    )
    parser.add_argument("targets", nargs="*")
    args = parser.parse_args()
    source = args.source
    if source is None and (
        args.require_target
        or args.require_facet
        or args.allow_skip
        or args.skip_targets
    ):
        parser.error(
            "--require-target/--require-facet/--allow-skip/--skip-targets "
            "need --from"
        )
    if (args.allow_skip or args.skip_targets) and not args.require_facet:
        parser.error("--allow-skip/--skip-targets need --require-facet")
    manifest = json.loads((INTEG / "targets.json").read_text())
    known_targets = {target["id"] for target in manifest["targets"]}
    allow_skip = {name for name in args.allow_skip.split(",") if name}
    unknown_services = allow_skip - set(manifest.get("services", {}))
    if unknown_services:
        parser.error(
            f"--allow-skip names no service: {', '.join(sorted(unknown_services))}"
        )
    skip_targets = {name for name in args.skip_targets.split(",") if name}
    unknown_skips = skip_targets - known_targets
    if unknown_skips:
        parser.error(
            f"--skip-targets names no target: {', '.join(sorted(unknown_skips))}"
        )
    unknown_required = set(args.require_target) - known_targets
    if unknown_required:
        parser.error(
            f"--require-target names no target: "
            f"{', '.join(sorted(unknown_required))}"
        )
    targets = args.targets or default_targets
    wanted = set(targets)
    required_by_host: dict[str, set[str]] = {}
    for host in ("python", "typescript"):
        host_required = wanted | set(args.require_target)
        if args.require_facet:
            for facet in args.require_facet:
                facet_targets = scheduled_targets(
                    manifest, [facet], host, allow_skip, skip_targets
                )
                if not facet_targets:
                    parser.error(
                        f"--require-facet puts no {host} target in the check: "
                        f"{facet}"
                    )
                host_required |= facet_targets
        required_by_host[host] = host_required
    failed: list[str] = []
    try:
        if source is not None:
            py = load("python", sorted((source / "python").rglob("*.json")))
            ts = load(
                "typescript", sorted((source / "typescript").rglob("*.json"))
            )
        else:
            target_args: list[str] = []
            if args.suite:
                target_args += ["--suite", args.suite]
            for target in targets:
                target_args += ["--target", target]
            with tempfile.TemporaryDirectory() as tmp:
                py_out = Path(tmp) / "py.json"
                ts_out = Path(tmp) / "ts.json"
                if emit_python(str(py_out), target_args):
                    failed.append("python")
                if emit_typescript(str(ts_out), target_args):
                    failed.append("typescript")
                # A runner whose target raised wrote no emit and said why.
                if not (py_out.exists() and ts_out.exists()):
                    sys.exit(2)
                py = load("python", [py_out])
                ts = load("typescript", [ts_out])
        inventory = (
            inventory_diffs(
                required_by_host,
                {"python": py, "typescript": ts},
                args.suite,
                manifest,
            )
            if source is not None or args.suite
            else []
        )
    except ValueError as exc:
        parser.exit(2, f"{exc}\n")
    for difference in inventory:
        print(difference, file=sys.stderr)
    if source is not None:
        # A target missing on every host that requires it has no ONLY-PY/ONLY-TS row.
        all_required = (
            required_by_host["python"] | required_by_host["typescript"]
        )
        missing = sorted(all_required - {k[0] for k in py.keys() | ts.keys()})
        if missing:
            print(
                f"no rows in {source} for: {', '.join(missing)}",
                file=sys.stderr,
            )
            sys.exit(2)
        py = {k: v for k, v in py.items() if k[0] in wanted}
        ts = {k: v for k, v in ts.items() if k[0] in wanted}

    mismatches = 0
    for key in sorted(py.keys() | ts.keys()):
        target, case_id = key
        a, b = py.get(key), ts.get(key)
        if a is None:
            print(f"ONLY-TS  [{target}] {case_id}")
            mismatches += 1
            continue
        if b is None:
            print(f"ONLY-PY  [{target}] {case_id}")
            mismatches += 1
            continue
        diffs = diff_row(a, b)
        if diffs:
            mismatches += 1
            print(f"DIFF [{target}] {case_id}: {'; '.join(diffs)}")
        elif "skip" in a:
            print(f"SKIP [{target}]: {a['skip']}")

    pairs = py.keys() & ts.keys()
    skipped = sum("skip" in py[k] and "skip" in ts[k] for k in pairs)
    compared = len(pairs) - skipped
    print(
        f"\n{compared} case/target pairs compared, {mismatches} mismatch(es)"
        f" across targets: {', '.join(targets)}"
        f"; {skipped} target skip(s) compared"
    )
    # Empty emits can hide a service that never came up. Only an explicit
    # skip shared by both hosts can stand in for compared case rows.
    if compared == 0 and skipped == 0:
        print("no case/target pairs compared", file=sys.stderr)
        sys.exit(2)
    # Each runner checks its own goldens too, and a case that misses its
    # golden the same way on both hosts agrees with itself here.
    if failed:
        print(f"battery failed on: {', '.join(failed)}", file=sys.stderr)
    if mismatches or failed or inventory:
        sys.exit(1)


if __name__ == "__main__":
    main()
