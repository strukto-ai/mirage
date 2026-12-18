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
"""Run one shard of the facets' targets as several runner processes.

A runner is one process whose `--target-jobs` lanes share a single core,
and the battery is CPU-bound there, so a 4-core runner sat mostly idle.
This driver splits the targets the host runs across the shard jobs by their
measured seconds (`ci/shard_seconds.json`), then runs up to `--procs` runner
processes at a time, largest targets first. Short targets share a process
and its log and timing. Selected targets can run as case slices on separate
shards.

Usage: shard.py --shard I --shards N --procs P --host python|typescript
       [--facet F]... [--allow-skip SERVICES] [--skip-targets TARGETS]
       [--slice-targets] [--emit-dir DIR] -- <runner command and its flags>
"""

import argparse
import heapq
import json
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from itertools import batched, groupby
from pathlib import Path

INTEG = Path(__file__).resolve().parents[2]
SECONDS = INTEG / "ci" / "shard_seconds.json"
FAKES = INTEG / "ci" / "fakes.json"
SKIP_DIRS = {"node_modules", "generated", "truth", "fixtures"}
SHORT_SECONDS = 20
BATCH_SIZE = 4
SLICED_TARGETS = {
    "python": frozenset(
        {"s3", "s3-prefix", "hf", "hf-prefix", "dropbox", "redis", "gridfs"}
    ),
    "typescript": frozenset({"s3", "s3-prefix"}),
}


@dataclass(frozen=True)
class WorkItem:
    ids: tuple[str, ...]
    seconds: int
    case_slice: str | None = None

    @property
    def filename(self) -> str:
        if self.case_slice is None:
            return self.ids[0]
        return f"{self.ids[0]}.slice-{self.case_slice.replace('/', '-of-')}"

    @property
    def label(self) -> str:
        names = " ".join(self.ids)
        return (
            names
            if self.case_slice is None
            else f"{names} ({self.case_slice})"
        )


def case_counts(root: Path) -> Counter:
    """How many cases name each target, over every case file.

    Args:
        root (Path): the integ directory.
    """
    counts: Counter = Counter()
    for path in root.rglob("*.json"):
        if SKIP_DIRS & set(path.relative_to(root).parts):
            continue
        try:
            doc = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(doc, dict) or not isinstance(doc.get("cases"), list):
            continue
        for case in doc["cases"]:
            if not isinstance(case, dict):
                continue
            targets = case.get("targets", doc.get("targets"))
            if isinstance(targets, list):
                counts.update(targets)
    return counts


def target_seconds(path: Path, host: str) -> dict[str, int]:
    """Each target's measured battery seconds on `host`.

    Args:
        path (Path): the seconds table, `ci/shard_seconds.json`.
        host (str): `python` or `typescript`, the runner's language.
    """
    return json.loads(path.read_text())[host]


def runs_on(target: dict, host: str) -> bool:
    """Whether the runner for `host` runs this target at all.

    Args:
        target (dict): the target manifest entry.
        host (str): `python` or `typescript`, the runner's language.
    """
    return any(h == host or h.startswith(f"{host}-") for h in target["hosts"])


def work_items(
    manifest: dict,
    facets: list[str],
    host: str,
    skip: set[str],
    counts: Counter,
    seconds: dict[str, int],
    skip_targets: frozenset[str] = frozenset(),
    slice_targets: frozenset[str] = frozenset(),
) -> list[WorkItem]:
    """The facets' targets as weighted work items.

    A target the host does not run, one on a service this job leaves to
    another, or one another job runs in full, is left out: it would cost a
    process that only prints a skip or repeats that job's cases, and its
    cases would weigh on the split as if they ran. A target on a
    `shared` service shares one world with every other target on it, so
    those travel together as one item, the way the runner gives them one
    lane. A target with no measured seconds yet is estimated from its case
    count at the average seconds per case of the targets that have them.
    Selected independent targets travel as two equally weighted slices.

    Args:
        manifest (dict): targets.json.
        facets (list[str]): the facets to run.
        host (str): `python` or `typescript`, the runner's language.
        skip (set[str]): services another job provisions.
        counts (Counter): cases per target.
        seconds (dict[str, int]): measured seconds per target on `host`.
        skip_targets (frozenset[str]): target ids another job runs.
        slice_targets (frozenset[str]): target ids to run as two slices.
    """
    services = manifest.get("services", {})
    lanes: dict[str, list[str]] = {}
    for target in manifest["targets"]:
        if target.get("facet", "core") not in facets:
            continue
        if not runs_on(target, host) or target.get("service") in skip:
            continue
        if target["id"] in skip_targets:
            continue
        service = target.get("service")
        shared = service is not None and services.get(service, {}).get(
            "shared", False
        )
        target_id = target["id"]
        if target_id in slice_targets and (
            shared
            or target.get("exclusive")
            or target.get("non_root")
            or target.get("node_flags")
        ):
            raise ValueError(
                f"target {target_id} requires a whole runner lane"
            )
        lanes.setdefault(service if shared else target_id, []).append(
            target_id
        )
    known = [i for ids in lanes.values() for i in ids if i in seconds]
    cases = sum(counts[i] for i in known)
    rate = sum(seconds[i] for i in known) / cases if cases else 1.0
    items = []
    for ids in lanes.values():
        weight = round(sum(seconds.get(i, counts[i] * rate) for i in ids))
        targets = tuple(ids)
        if len(ids) == 1 and ids[0] in slice_targets:
            half, remainder = divmod(weight, 2)
            items.append(WorkItem(targets, half + remainder, "1/2"))
            items.append(WorkItem(targets, half, "2/2"))
        else:
            items.append(WorkItem(targets, weight))
    return items


def idle_facets(
    manifest: dict, facets: list[str], items: list[WorkItem]
) -> list[str]:
    """The requested facets that put no target into the split.

    A misspelled or emptied facet would otherwise drop out in silence while
    the others run, which reads as that facet passing.

    Args:
        manifest (dict): targets.json.
        facets (list[str]): the facets asked for.
        items (list[WorkItem]): what work_items returned.
    """
    by_id = {target["id"]: target for target in manifest["targets"]}
    seen = {
        by_id[target_id].get("facet", "core")
        for item in items
        for target_id in item.ids
    }
    return sorted(set(facets) - seen)


def launched(manifest: dict, fakes: dict, host: str) -> set[str]:
    """The targets whose service the job's one fake launcher answers.

    An instance announces its `token`, or else the URL variable of the
    fake it builds, which `sim` names when it differs from the key.

    Args:
        manifest (dict): targets.json.
        fakes (dict): the launcher config, `ci/fakes.json`.
        host (str): `python` or `typescript`, the runner's language.
    """
    tokens = {
        spec.get(
            "token",
            f"{spec.get('sim', name).upper().replace('-', '_')}_URL",
        )
        for name, spec in fakes.items()
        if not name.startswith("_")
    }
    services = manifest.get("services", {})
    return {
        target["id"]
        for target in manifest["targets"]
        if tokens & set(services.get(target.get("service"), {}).get(host, []))
    }


def launch_order(item: WorkItem) -> tuple[int, tuple[str, ...], str]:
    return -item.seconds, item.ids, item.case_slice or ""


def parallel_seconds(items: list[WorkItem], procs: int) -> int:
    """Estimate when largest-first work on the worker pool finishes.

    Args:
        items (list[WorkItem]): work items and weights.
        procs (int): concurrent runner processes in one shard.
    """
    lanes = [0] * procs
    for item in sorted(items, key=launch_order):
        heapq.heapreplace(lanes, lanes[0] + item.seconds)
    return max(lanes)


def split(
    items: list[WorkItem],
    shards: int,
    procs: int,
    shared: set[str] | None = None,
) -> list[list[WorkItem]]:
    """Balance the fake launcher and the worker pool in each shard.

    Items on the job's shared fake process go first, each onto the shard
    whose fake carries the least, and the rest fill in by weight: equal
    weights alone once put five of the heaviest fake targets on one shard,
    whose single fake process then slowed all five. Compare that split with
    one that fills by predicted finish time on `procs` workers: equal total
    weights can put five long targets on four workers and leave a long tail.
    Keep the split whose slowest shard finishes first, breaking ties by the
    next slowest, so a new split never delays the predicted final shard.
    Each shard gets at most one slice of a target.

    Args:
        items (list[WorkItem]): work items and weights.
        shards (int): how many shard jobs there are.
        procs (int): concurrent runner processes in each shard.
        shared (set[str] | None): target ids the job's fake launcher serves.
    """
    shared = shared or set()

    def assign(by_finish: bool) -> list[list[WorkItem]]:
        out: list[list[WorkItem]] = [[] for _ in range(shards)]
        load = [0] * shards
        fake = [0] * shards
        slice_shards: dict[str, set[int]] = defaultdict(set)
        for item in sorted(
            items,
            key=lambda it: (not shared.intersection(it.ids), launch_order(it)),
        ):
            target = item.ids[0]
            candidates = set(range(shards)) - slice_shards[target]
            if not candidates:
                raise ValueError(f"too few shards for the slices of {target}")
            uses_fake = bool(shared.intersection(item.ids))
            costs = [
                (
                    fake[s] if uses_fake else 0,
                    parallel_seconds(part + [item], procs)
                    if by_finish
                    else load[s],
                    load[s],
                    s,
                )
                for s, part in enumerate(out)
            ]
            pick = min(candidates, key=costs.__getitem__)
            out[pick].append(item)
            load[pick] += item.seconds
            if uses_fake:
                fake[pick] += item.seconds
            if item.case_slice is not None:
                slice_shards[target].add(pick)
        return [sorted(part, key=launch_order) for part in out]

    return min(
        (assign(False), assign(True)),
        key=lambda parts: sorted(
            (parallel_seconds(part, procs) for part in parts), reverse=True
        ),
    )


def batch_short_targets(
    manifest: dict,
    items: list[WorkItem],
    seconds: dict[str, int],
) -> list[WorkItem]:
    """Share imports and corpus validation across adjacent short targets.

    Group only after placement so shard membership and target order stay
    fixed. Each runner opens a fresh workspace per target and emits all
    their rows together. Parity reads the target from each row.

    Args:
        manifest (dict): targets.json.
        items (list[WorkItem]): one shard in launch order.
        seconds (dict[str, int]): measured times for this host.
    """
    services = manifest.get("services", {})
    short = {
        target["id"]
        for target in manifest["targets"]
        if target["id"] in seconds
        and seconds[target["id"]] <= SHORT_SECONDS
        and not target.get("exclusive")
        and not target.get("non_root")
        and not target.get("node_flags")
        and not services.get(target.get("service"), {}).get("shared")
    }

    def eligible(item: WorkItem) -> bool:
        return (
            item.case_slice is None
            and len(item.ids) == 1
            and item.ids[0] in short
        )

    out: list[WorkItem] = []
    for combine, group in groupby(items, eligible):
        if not combine:
            out.extend(group)
            continue
        for batch in batched(group, BATCH_SIZE):
            ids = tuple(item.ids[0] for item in batch)
            out.append(WorkItem(ids, sum(item.seconds for item in batch)))
    return out


def run_item(
    item: WorkItem, command: list[str], emit_dir: Path | None, logs: Path
) -> tuple[WorkItem, int, float, Path]:
    """One runner process over one work item, its output to a file.

    Args:
        item (WorkItem): the target ids and optional case slice.
        command (list[str]): the runner command and its flags.
        emit_dir (Path | None): where each process writes its emit.
        logs (Path): the directory for the process's log.
    """
    argv = list(command)
    for target_id in item.ids:
        argv += ["--target", target_id]
    if item.case_slice is not None:
        argv += ["--slice", item.case_slice]
    if emit_dir is not None:
        argv += ["--emit", str(emit_dir / f"{item.filename}.json")]
    log = logs / f"{item.filename}.log"
    start = time.monotonic()
    with log.open("wb") as out:
        code = subprocess.run(
            argv, stdout=out, stderr=subprocess.STDOUT, check=False
        ).returncode
    return item, code, time.monotonic() - start, log


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--shard", type=int, required=True)
    parser.add_argument("--shards", type=int, required=True)
    parser.add_argument("--procs", type=int, required=True)
    parser.add_argument(
        "--host", required=True, choices=("python", "typescript")
    )
    parser.add_argument("--facet", action="append", dest="facets")
    parser.add_argument("--allow-skip", dest="allow_skip", default="")
    parser.add_argument("--skip-targets", dest="skip_targets", default="")
    parser.add_argument("--slice-targets", action="store_true")
    parser.add_argument("--emit-dir", dest="emit_dir")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command or not 0 <= args.shard < args.shards or args.procs < 1:
        parser.error(
            "needs 0 <= --shard < --shards, --procs >= 1 and a "
            "runner command after --"
        )
    manifest = json.loads((INTEG / "targets.json").read_text())
    skip = {name for name in args.allow_skip.split(",") if name}
    unknown = skip - set(manifest.get("services", {}))
    if unknown:
        parser.error(f"--allow-skip names no service: {', '.join(unknown)}")
    skip_targets = frozenset(t for t in args.skip_targets.split(",") if t)
    unknown = skip_targets - {target["id"] for target in manifest["targets"]}
    if unknown:
        parser.error(
            f"--skip-targets names no target: {', '.join(sorted(unknown))}"
        )
    facets = args.facets or ["core"]
    measured = target_seconds(SECONDS, args.host)
    try:
        items = work_items(
            manifest,
            facets,
            args.host,
            skip,
            case_counts(INTEG),
            measured,
            skip_targets,
            SLICED_TARGETS[args.host] if args.slice_targets else frozenset(),
        )
        idle = idle_facets(manifest, facets, items)
        if idle:
            parser.error(
                f"--facet puts no {args.host} target in the split: "
                f"{', '.join(idle)}"
            )
        shared = launched(manifest, json.loads(FAKES.read_text()), args.host)
        mine = split(items, args.shards, args.procs, shared)[args.shard]
    except ValueError as error:
        parser.error(str(error))
    mine = batch_short_targets(manifest, mine, measured)
    if not mine:
        print(
            f"shard {args.shard} of {args.shards} got no targets",
            file=sys.stderr,
        )
        sys.exit(2)
    emit_dir = None
    if args.emit_dir is not None:
        emit_dir = Path(args.emit_dir)
        emit_dir.mkdir(parents=True, exist_ok=True)
    timings: list[tuple[float, WorkItem, int]] = []
    failed = 0
    with (
        tempfile.TemporaryDirectory() as tmp,
        ThreadPoolExecutor(args.procs) as pool,
    ):
        running = [
            pool.submit(run_item, item, command, emit_dir, Path(tmp))
            for item in mine
        ]
        for done in as_completed(running):
            item, code, seconds, log = done.result()
            print(
                f"=== {item.label}: exit {code} in {seconds:.0f}s ===",
                flush=True,
            )
            sys.stdout.buffer.write(log.read_bytes())
            sys.stdout.flush()
            timings.append((seconds, item, code))
            failed += code != 0
    print(f"\nshard {args.shard} of {args.shards}, {args.procs} processes:")
    for seconds, item, code in sorted(
        timings, reverse=True, key=lambda row: row[0]
    ):
        print(
            f"  {seconds:6.0f}s  est {item.seconds:5d}s  exit {code}  "
            f"{item.label}"
        )
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
