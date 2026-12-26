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
import asyncio
import gc
import io
import json
import os
import sys
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import adapters
import harness
from suite_slice import parse_slice, select_slice

from mirage.concurrency import ConcurrencyLimiter
from mirage.types import ReadSpec, WritePolicy
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.read_policy import resolve_read_spec
from mirage.workspace.mount.write_policy import coerce_write_policy

HOST = "python"


def _emit_or_record(
    emit: list[dict] | None,
    report: harness.Report | None,
    target_id: str,
    case: dict,
    exit_code: int,
    out: str,
    err: str,
    elapsed: float,
    check_out: str | None = None,
    notes: list[str] | None = None,
) -> None:
    if emit is not None:
        emit.append(
            {
                "target": target_id,
                "id": case["id"],
                "exit": exit_code,
                "stdout": out,
                "stderr": err,
                "check": check_out,
            }
        )
    if report is not None:
        report.record(
            target_id,
            case["id"],
            harness.compare(
                case, exit_code, out, err, elapsed, check_out, notes
            ),
        )


def read_spec_of(case: dict) -> ReadSpec:
    """The read policy a scenario case selects.

    The value is a scenario selector, not a config value: a case names
    the policy its two workspaces run under. `ttl` rides beside it
    because `bounded` takes a bound.

    Args:
        case (dict): the integ case.
    """
    return resolve_read_spec(case["read"], case.get("ttl"))


def mount_read_of(case: dict) -> dict[str, ReadSpec]:
    """The per-mount policies a scenario case overrides its default with.

    A selector like `read`: each named prefix runs under its own policy
    and every other mount inherits `read`, which is the only way a case
    can put two policies on one line. The case's `ttl` bounds each.

    Args:
        case (dict): the integ case.
    """
    return {
        prefix: resolve_read_spec(policy, case.get("ttl"))
        for prefix, policy in case.get("mount_read", {}).items()
    }


def write_of(case: dict) -> WritePolicy:
    """The write policy a scenario case runs both workspaces under.

    A selector like `read`, through the coercer so a typo'd name fails
    loudly instead of running unconditional. Both workspaces take it, so
    the shadow is a second mirage writer under the same policy.

    Args:
        case (dict): the integ case.
    """
    return coerce_write_policy(case.get("write"))


async def run_consistency_case(
    target: dict,
    case: dict,
    report: harness.Report | None,
    emit: list[dict] | None,
) -> None:
    spec = read_spec_of(case)
    opened = await adapters.open_consistency(
        target, spec, mount_read_of(case), write_of(case)
    )
    read_ws, mutate, remove, mutate_line, cleanup = opened
    try:
        exit_code, out, err, notes = await harness.run_scenario(
            read_ws, mutate, remove, mutate_line, case["scenario"]
        )
        _emit_or_record(
            emit,
            report,
            target["id"],
            case,
            exit_code,
            out,
            err,
            0.0,
            notes=notes,
        )
    finally:
        await cleanup()


async def run_capacity_case(
    target: dict,
    case: dict,
    root: Path,
    report: harness.Report | None,
    emit: list[dict] | None,
) -> None:
    """Run one capacity case on a workspace of its own.

    A cap counts what earlier cases wrote, so every capacity case opens
    and seeds its target fresh, and no golden depends on case order. The
    ``open`` door caps the mounts as the workspace is built; ``load``
    seeds uncapped, snapshots, and loads with capped override mounts,
    the public way a store comes back over its cap.

    Args:
        target (dict): the target manifest entry.
        case (dict): the integ case.
        root (Path): the integ directory.
        report (harness.Report | None): the report, None when emitting.
        emit (list[dict] | None): the emit rows, None when reporting.
    """
    caps = case["mount_capacity"]
    load = case.get("capacity_door", "open") == "load"
    ws, cleanup, faults = await adapters.open_target(
        target, capacity=None if load else caps
    )
    loaded: Workspace | None = None
    try:
        for mount in target["mounts"]:
            await harness.seed_fixture(
                ws, mount.get("fixture"), mount["path"], root
            )
        if load:
            snapshot = io.BytesIO()
            await ws.snapshot(snapshot)
            loaded = await Workspace.load(
                io.BytesIO(snapshot.getvalue()),
                mounts={
                    prefix: RAMVFS(capacity=size)
                    for prefix, size in caps.items()
                },
            )
        bound = harness.bind_mount(case, target["mounts"][0]["path"])
        ran = await harness.run_case(loaded or ws, bound, [], faults)
        exit_code, out, err, elapsed, check_out, notes = ran
        _emit_or_record(
            emit,
            report,
            target["id"],
            bound,
            exit_code,
            out,
            err,
            elapsed,
            check_out,
            notes,
        )
    finally:
        if loaded is not None:
            await loaded.close()
        await cleanup()


def target_cases(
    cases: list[dict], target_id: str
) -> tuple[list[dict], list[dict]]:
    plain: list[dict] = []
    isolated: list[dict] = []
    for case in cases:
        if target_id not in case["targets"]:
            continue
        if "read" in case or "mount_capacity" in case:
            isolated.append(case)
        else:
            plain.append(case)
    return plain, isolated


async def run_target(
    target: dict,
    cases: list[dict],
    root: Path,
    report: harness.Report | None,
    emit: list[dict] | None,
) -> None:
    plain, isolated = target_cases(cases, target["id"])
    # A manual clock is a gws-only option on both hosts, so a target that
    # declares it elsewhere is refused here as the TypeScript runner does.
    if target.get("clock") is not None and target.get("service") != "gws":
        raise ValueError(
            f"target {target['id']}: clock targets ride the gws fake"
        )
    # So is a system_time, a ram-only option, as the TypeScript runner
    # refuses it elsewhere.
    if (
        target.get("system_time") is not None
        and target["mounts"][0]["vfs"] != "ram"
    ):
        raise ValueError(
            f"target {target['id']}: system_time targets ride ram mounts"
        )
    ws, cleanup, faults = await adapters.open_target(target)
    try:
        for mount in target["mounts"]:
            await harness.seed_fixture(
                ws, mount.get("fixture"), mount["path"], root
            )
            if mount.get("seed_root"):
                await harness.seed_mount_root(ws, mount["path"])
        # Sessions a case can name via its "session" field, through the
        # two entry points a host really has. A string names one of the
        # target's profiles (`profile=`), which is the whole document that
        # session runs under. A mapping is an inline document added to
        # the default profile (`permissions=`): it may add ask and deny
        # rules and hides, never an allow list, so a session that needs
        # its own allow list has to be a profile. An empty mapping is the
        # default profile with nothing added.
        # A profile written by a script is ready only after hydration,
        # which every embedding program already awaits before it creates
        # a session; the battery is a program like any other.
        await ws.ensure_sessions_loaded()
        for session_id, spec in (target.get("sessions") or {}).items():
            if isinstance(spec, str):
                ws.create_session(session_id, profile=spec)
            else:
                ws.create_session(session_id, permissions=spec or None)
        primary = target["mounts"][0]["path"]
        # Only a target carrying a permissions document has a verdict
        # for `explain` to predict, and only there is the extra dry run
        # per case worth its time. The reasons double as the tell that a
        # refusal came from the policy layer rather than from the
        # command itself.
        reasons = harness.rule_reasons(
            {
                "profiles": target.get("profiles"),
                "sessions": target.get("sessions"),
            }
        )
        for case in plain:
            bound = harness.bind_mount(case, primary)
            ran = await harness.run_case(ws, bound, reasons, faults)
            exit_code, out, err, elapsed, check_out, notes = ran
            _emit_or_record(
                emit,
                report,
                target["id"],
                bound,
                exit_code,
                out,
                err,
                elapsed,
                check_out,
                notes,
            )
    finally:
        await cleanup()
    for case in isolated:
        if "read" in case:
            await run_consistency_case(target, case, report, emit)
        elif "mount_capacity" in case:
            await run_capacity_case(target, case, root, report, emit)


async def run_slot(
    target: dict,
    cases: list[dict],
    root: Path,
    report: harness.Report | None,
    emit: list[dict] | None,
    limiter: ConcurrencyLimiter,
    lane: asyncio.Lock,
    errors: list[tuple[str, BaseException]],
    runner: harness.TargetRunner,
) -> None:
    """Run one target under its lane and the overall width.

    The lane is taken before the worker so a target waiting on a busy
    lane is not holding one of the four slots while it waits.

    Args:
        target (dict): the target manifest entry.
        cases (list[dict]): every loaded case.
        root (Path): the integ directory.
        report (harness.Report | None): this target's own report slot.
        emit (list[dict] | None): this target's own emit slot.
        limiter (ConcurrencyLimiter): the overall concurrency width.
        lane (asyncio.Lock): the lock for this target's lane.
        errors (list[tuple[str, BaseException]]): where a raising
            target is recorded.
        runner (harness.TargetRunner): what runs one target; the gate
            passes a recorder to watch what actually overlaps.
    """
    async with lane, limiter.acquire():
        try:
            await runner(target, cases, root, report, emit)
        except Exception as exc:
            # Recorded, not raised: a sibling still has a workspace open
            # and a backend to tear down, and aborting the gather here
            # would strand both. Every one of these is reported with its
            # traceback once the pool has drained, and fails the run.
            errors.append((target["id"], exc))


async def run_pool(
    eligible: list[dict],
    cases: list[dict],
    root: Path,
    report: harness.Report | None,
    emit: list[dict] | None,
    services: dict,
    width: int,
    runner: harness.TargetRunner | None = None,
) -> list[tuple[str, BaseException]]:
    """Run every eligible target with at most ``width`` in flight.

    Targets own separate workspaces and mint a fresh run id per open, so
    they overlap safely; ``plan_run`` names the two kinds that cannot. Output
    order does not depend on completion order: every target, exclusive
    ones included, fills its own report and emit slot, and the slots are
    absorbed in selection order. So a concurrent run prints exactly what
    the serial run printed on STDOUT; stderr is not ordered, and the
    ``ERROR`` block below is appended in completion order.

    Args:
        eligible (list[dict]): targets that passed the host and env checks.
        cases (list[dict]): every loaded case.
        root (Path): the integ directory.
        report (harness.Report | None): the run's report, None when
            emitting.
        emit (list[dict] | None): the run's emit rows, or None when reporting.
        services (dict): the table from load_services.
        width (int): how many targets may be in flight.
        runner (harness.TargetRunner | None): what runs one target,
            defaulting to the real one; the gate passes a recorder.

    Returns:
        list[tuple[str, BaseException]]: the targets that raised.
    """
    run_one = run_target if runner is None else runner
    alone, pool = harness.plan_run(eligible, services)
    # On stderr, so the stdout equivalence holds, and unconditional so a
    # change that quietly routed every run down the serial loop would show
    # as this line going missing rather than as the battery merely being
    # slower. Mutation testing found that exact regression invisible.
    print(
        f"pool: {len(pool)} target(s) at width {width}, {len(alone)} alone",
        file=sys.stderr,
    )
    slots = [
        (
            None if report is None else harness.Report(stream=False),
            None if emit is None else [],
        )
        for _ in eligible
    ]
    errors: list[tuple[str, BaseException]] = []
    for i in alone:
        try:
            await run_one(eligible[i], cases, root, *slots[i])
        except Exception as exc:
            errors.append((eligible[i]["id"], exc))
    limiter = ConcurrencyLimiter(width)
    lanes: dict[str, asyncio.Lock] = {}
    running: list[asyncio.Task | None] = [None] * len(eligible)
    for i, lane in pool:
        lanes.setdefault(lane, asyncio.Lock())
        running[i] = asyncio.create_task(
            run_slot(
                eligible[i],
                cases,
                root,
                slots[i][0],
                slots[i][1],
                limiter,
                lanes[lane],
                errors,
                run_one,
            )
        )
    # Awaited in selection order, and each slot flushed the moment every
    # slot before it has. Waiting for the whole pool before printing
    # anything would give CI one silent step and then a wall of text,
    # which is the failure mode a buffered script already has here.
    try:
        for i, task in enumerate(running):
            if task is not None:
                await task
            slot_report, slot_emit = slots[i]
            if report is not None and slot_report is not None:
                report.absorb(slot_report)
            if emit is not None and slot_emit is not None:
                emit.extend(slot_emit)
    finally:
        # `run_slot` catches Exception, so only a BaseException reaches
        # here -- a KeyboardInterrupt, or a SystemExit out of a library.
        # Leaving the rest of the pool unawaited would have the loop
        # cancel them at teardown, interrupting `run_target`'s cleanup
        # mid-await and leaking the mongo databases, s3 buckets and fake
        # subprocesses it exists to reclaim.
        rest = [t for t in running if t is not None and not t.done()]
        for task in rest:
            task.cancel()
        if rest:
            await asyncio.gather(*rest, return_exceptions=True)
        # Inside the finally, not after it: a BaseException on its way out
        # would otherwise discard every failure the pool had already
        # recorded, which is the diagnosis the drain exists to preserve.
        for target_id, exc in errors:
            print(f"ERROR [{target_id}]", file=sys.stderr)
            traceback.print_exception(type(exc), exc, exc.__traceback__)
    return errors


def run_verdict(
    facet: str | None,
    ran: int,
    strict: bool,
    env_skipped: list[str],
    unadapted: list[str],
) -> str | None:
    """The reason a finished run must exit 2, or None.

    A skip is one line on stderr and exit 0, so a facet whose service
    never came up (or whose env var got renamed in the workflow) reports
    green having tested nothing; every facet has targets on both hosts,
    so zero of them running is always a broken job. That guard only fires
    when *every* target skipped, so a two-target facet that loses one
    still reports green: CI passes --strict, which starts every service
    its facet declares, so there a missing variable is a broken job
    rather than a local convenience. A target that lists this host but
    has no adapter here skips the same quiet way, and --allow-skip does
    not excuse it: the manifest says it runs.

    Args:
        facet (str | None): the facet the run selected, if any.
        ran (int): how many targets were eligible to run.
        strict (bool): whether --strict was passed.
        env_skipped (list[str]): targets skipped for missing env, outside
            --allow-skip, as ``id (VARS)``.
        unadapted (list[str]): targets that list this host but have no
            adapter for it.
    """
    if facet and ran == 0:
        return f"facet {facet!r} ran no targets"
    if strict and env_skipped:
        return (
            f"strict: {len(env_skipped)} target(s) skipped for missing "
            f"env: {'; '.join(env_skipped)}"
        )
    if strict and unadapted:
        return (
            f"strict: {len(unadapted)} target(s) list {HOST} but have "
            f"no {HOST} adapter: {', '.join(unadapted)}"
        )
    return None


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--target", action="append", dest="targets")
    parser.add_argument("--facet", dest="facet")
    parser.add_argument("--emit", dest="emit")
    parser.add_argument("--suite", choices=["nextcloud", "shared"])
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--exclude-case", action="append", default=[])
    parser.add_argument("--slice", default="1/1", metavar="K/N")
    parser.add_argument("--inventory", action="store_true")
    # A facet can be split across CI jobs (core's databases and vector
    # stores run in integ-database/integ-data), so a job names the
    # services it knowingly does not provision. Anything skipping outside
    # this list is a broken job, which is the whole point of --strict.
    parser.add_argument("--allow-skip", dest="allow_skip", default="")
    # How many targets may be in flight. One is the plain loop below, which
    # stays the default so a local run is sequential and debuggable and so
    # landing the scheduler changes nothing until a workflow line asks for it.
    parser.add_argument(
        "--target-jobs", dest="target_jobs", type=int, default=1
    )
    args = parser.parse_args()
    if args.target_jobs < 1:
        print("--target-jobs takes an integer >= 1", file=sys.stderr)
        sys.exit(2)

    try:
        slice_index, slice_count = parse_slice(args.slice)
    except ValueError as exc:
        parser.error(str(exc))

    root = harness.integ_root()
    manifest = harness.load_targets(root)
    services = harness.load_services(root)
    cases = harness.load_cases(root)
    excluded = set(args.exclude_case)
    unknown = excluded - {case["id"] for case in cases}
    if unknown:
        parser.error(f"unknown excluded cases: {sorted(unknown)}")
    cases = [case for case in cases if case["id"] not in excluded]

    # Targets are grouped into facets so CI can run one backend family per job;
    # a target with no facet belongs to "core", which the shared battery runs.
    if args.facet:
        selected = [
            tid
            for tid, t in manifest.items()
            if (t.get("facet") or "core") == args.facet
        ]
        if not selected:
            print(f"no targets in facet {args.facet!r}", file=sys.stderr)
            sys.exit(2)
    else:
        selected = args.targets or list(manifest)
    if args.suite:
        if args.suite == "nextcloud" and (
            selected != ["nextcloud"] or args.exclude_case
        ):
            parser.error(
                "--suite requires its single --target and no --exclude-case"
            )
        if args.exclude_case:
            parser.error("--suite shared forbids --exclude-case")
        cases = harness.select_suite(root, cases, args.suite)
    cases = select_slice(root, cases, slice_index, slice_count)
    if args.suite and not args.inventory:
        count = sum(
            target in case["targets"] for target in selected for case in cases
        )
        print(f"suite {args.suite}: {count} target/case pairs")
    assigned = {target for case in cases for target in case["targets"]}
    inventory: dict[str, list[str]] = {}
    report = harness.Report()
    emit: list[dict] | None = [] if args.emit else None
    ran = 0
    allow_skip = harness.parse_allow_skip(services, args.allow_skip)
    env_skipped: list[str] = []
    unadapted: list[str] = []
    eligible: list[dict] = []
    for target_id in selected:
        target = manifest[target_id]
        if HOST not in target["hosts"]:
            if not args.inventory:
                print(
                    f"skip [{target_id}]: not a {HOST} host", file=sys.stderr
                )
            continue
        if args.inventory:
            plain, isolated = target_cases(cases, target_id)
            inventory[target_id] = [case["id"] for case in plain + isolated]
            continue
        if (
            target.get("non_root")
            and hasattr(os, "geteuid")
            and os.geteuid() == 0
        ):
            print(
                f"skip [{target_id}]: requires a non-root user",
                file=sys.stderr,
            )
            if emit is not None and slice_index == 1:
                emit.append({"target": target_id, "skip": "non_root"})
            continue
        if target["mounts"][0]["vfs"] not in adapters.BUILDERS:
            print(f"skip [{target_id}]: no {HOST} adapter", file=sys.stderr)
            unadapted.append(target_id)
            continue
        missing = harness.missing_env(services, target, HOST)
        if missing:
            print(
                f"skip [{target_id}]: {', '.join(missing)} not set",
                file=sys.stderr,
            )
            if target.get("service") not in allow_skip:
                env_skipped.append(f"{target_id} ({', '.join(missing)})")
            continue
        ran += 1
        if slice_count == 1 or target_id in assigned:
            eligible.append(target)

    if args.inventory:
        print(json.dumps(inventory))
        return
    if slice_count > 1 and not eligible:
        parser.error(
            f"slice {args.slice} selects no runnable target/case pairs"
        )

    # A full collection scans every object and holds the loop while it does,
    # up to half a second on a busy machine: longer than the pauses that
    # order some cases. Most objects are the corpus and the imports, so they
    # leave the scan.
    gc.collect()
    gc.freeze()

    # Keep a serial batch in selection order and try every target even
    # when an earlier target fails to open or clean up its workspace.
    if args.target_jobs == 1:
        raised: list[tuple[str, BaseException]] = []
        for target in eligible:
            try:
                await run_target(target, cases, root, report, emit)
            except Exception as exc:
                print(f"ERROR [{target['id']}]", file=sys.stderr)
                traceback.print_exc()
                raised.append((target["id"], exc))
    else:
        raised = await run_pool(
            eligible, cases, root, report, emit, services, args.target_jobs
        )

    verdict = run_verdict(args.facet, ran, args.strict, env_skipped, unadapted)
    if verdict is not None:
        print(verdict, file=sys.stderr)
        sys.exit(2)

    # No file, deliberately, when a target raised: parity.py diffs two emits
    # by (target, id), so a short one reads as a pile of ONLY-PY/ONLY-TS rows
    # rather than as the run that broke. The emit rides beside the report
    # rather than replacing it, so a battery job hands parity its outputs
    # without a second run.
    if args.emit and not raised:
        Path(args.emit).write_text(json.dumps(emit))
    print(f"\n{report.summary()}")
    if raised:
        print(f"{len(raised)} target(s) failed to run", file=sys.stderr)
        sys.exit(1)
    if report.failed:
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main())
