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

import asyncio
import contextlib
import functools
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, patch

import check_case_targets as case_targets
import shard
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))

import harness
import main as runner_main
from request_budget import request_notes
from suite_slice import parse_slice, select_slice

from mirage.types import (
    DEFAULT_READ_TTL,
    Limit,
    MountMode,
    ReadPolicy,
    ReadSpec,
    WritePolicy,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.spec import Mount

ROOT = harness.integ_root()
MAIN = ROOT / "runners" / "python" / "main.py"
TSX = ROOT / "node_modules" / ".bin" / "tsx"
CASE_TARGETS = ROOT / "runners" / "tools" / "check_case_targets.py"
FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    if ok:
        print(f"ok   {name}")
        return
    FAILURES.append(f"{name}: {detail}")
    print(f"FAIL {name}: {detail}")


def raises(fn, needle: str) -> tuple[bool, str]:
    """Whether fn() raises an error whose text contains needle.

    Args:
        fn (Callable): zero-argument callable expected to raise.
        needle (str): substring the error message must contain.

    Returns:
        tuple: (passed, detail) for check().
    """
    try:
        fn()
    except (KeyError, ValueError) as exc:
        text = str(exc)
        return needle in text, f"raised {text!r}, wanted {needle!r}"
    return False, "did not raise"


def with_manifest(mutate) -> dict:
    """A copy of targets.json with mutate applied, written to a temp root.

    Args:
        mutate (Callable): receives the parsed manifest and edits it.

    Returns:
        dict: the mutated manifest.
    """
    data = json.loads((ROOT / "targets.json").read_text())
    mutate(data)
    return data


def selftest_services_table() -> None:

    def drop_entry() -> None:
        data = with_manifest(lambda d: d["services"].pop("trello"))
        harness.validate_services(data)

    check(
        "services: a service with no entry is rejected",
        *raises(drop_entry, "missing an entry"),
    )

    def orphan_entry() -> None:
        data = with_manifest(
            lambda d: d["services"].update(
                {"nosuchsvc": {"python": [], "typescript": []}}
            )
        )
        harness.validate_services(data)

    check(
        "services: an entry naming no target is rejected",
        *raises(orphan_entry, "names no target"),
    )

    def half_declared() -> None:
        data = with_manifest(
            lambda d: d["services"].update({"trello": {"python": []}})
        )
        harness.validate_services(data)

    check(
        "services: an entry missing a host is rejected",
        *raises(half_declared, "must declare"),
    )


def selftest_case_validation() -> None:
    cases = [
        {"id": "dup", "targets": ["ram"], "_source": "a.json"},
        {"id": "dup", "targets": ["ram"], "_source": "b.json"},
    ]
    check(
        "cases: a duplicate id is rejected",
        *raises(lambda: harness.validate_cases(ROOT, cases), "duplicate"),
    )

    unknown = [
        {"id": "solo", "targets": ["nosuchtarget"], "_source": "a.json"}
    ]
    check(
        "cases: an unknown target ref is rejected",
        *raises(lambda: harness.validate_cases(ROOT, unknown), "unknown"),
    )

    unread = [
        {
            "id": "unread",
            "targets": ["ram"],
            "mount_read": {"/data": "bounded"},
            "_source": "a.json",
        }
    ]
    check(
        "cases: a mount_read without a read is rejected",
        *raises(lambda: harness.validate_cases(ROOT, unread), "mount_read"),
    )

    for name, case, needle in [
        (
            "a request budget on a scenario case",
            {"read": "fresh", "expect": {"requests": []}},
            "requests need a plain case",
        ),
        (
            "a capacity_door without a mount_capacity",
            {"capacity_door": "load"},
            "capacity_door needs mount_capacity",
        ),
        (
            "an unknown capacity_door",
            {"mount_capacity": {"/data": 10}, "capacity_door": "loud"},
            "capacity_door is open or load",
        ),
        (
            "a mount_capacity on a scenario case",
            {"mount_capacity": {"/data": 10}, "read": "bounded", "ttl": 5},
            "mount_capacity rides plain cases only",
        ),
    ]:
        capped = [
            {"id": "capped", "targets": ["ram"], "_source": "a.json", **case}
        ]
        check(
            f"cases: {name} is rejected",
            *raises(lambda: harness.validate_cases(ROOT, capped), needle),
        )

    real = harness.load_cases(ROOT)
    check(
        "cases: the shipped battery passes both gates",
        len(real) > 0,
        f"loaded {len(real)} cases",
    )


def selftest_request_budget(typescript: bool = False) -> None:
    """Check both runners reject extra calls and incorrect page parameters.

    Args:
        typescript (bool): run the same examples through Node.
    """
    listing = {"method": "GET", "path": "/items", "query": {"limit": "1"}}
    page = {
        "method": "POST",
        "path": "/graphql",
        "operation": "Issues",
        "variables": {"after": None},
    }
    expected = [listing, page]
    attempts = [
        [page, listing],
        [listing, page, page],
        [listing],
        [{**listing, "query": {"limit": "100"}}, page],
        [listing, {**page, "operation": "Projects"}],
        [listing, {**page, "variables": {"after": "private-cursor"}}],
    ]
    if typescript:
        proc = subprocess.run(
            [
                str(TSX),
                "--eval",
                "import('./runners/typescript/request_budget.ts').then(m => {"
                f"const rows = {json.dumps(attempts)};"
                "console.log(JSON.stringify(rows.map(actual =>"
                f" m.requestNotes({json.dumps(expected)}, actual))))"
                "})",
            ],
            capture_output=True,
            text=True,
            cwd=ROOT,
            check=True,
        )
        results = json.loads(proc.stdout)
    else:
        results = [request_notes(expected, actual) for actual in attempts]
    host = "ts" if typescript else "py"
    check(
        f"request budgets ({host}) check counts and keep arguments private",
        [bool(notes) for notes in results]
        == [False, True, True, True, True, True]
        and "private-cursor" not in str(results),
    )


def selftest_mount_read() -> None:
    """A consistency case's per-mount read override, refused and applied.

    A key naming no mount of the target would leave every leg under the
    workspace policy, so it is refused before anything opens; the needle
    carries the target id, which only that refusal names; the wrap's own
    ValueError does not. The wrap keeps a mount's mode and limits and
    carries the case's ttl, none of which the shipped cases can see: their
    mounts are bare and they set no ttl.
    """
    bound = ReadSpec(policy=ReadPolicy.BOUNDED, ttl=45)
    target = {"id": "t", "mounts": [{"path": "/data", "vfs": "ram"}]}
    check(
        "mount_read: an override naming an unmounted prefix is refused",
        *raises(
            lambda: asyncio.run(
                runner_main.adapters.open_consistency(
                    target,
                    ReadSpec(),
                    {"/nope": bound},
                    WritePolicy.UNCONDITIONAL,
                )
            ),
            "t: mount_read names no mount: /nope",
        ),
    )

    # A refused override must still tear down what was built.
    torn: list[tuple] = []
    real_teardown = runner_main.adapters.teardown_target

    async def record_teardown(*args) -> None:
        torn.append(args)
        await real_teardown(*args)

    runner_main.adapters.teardown_target = record_teardown
    try:
        refused = raises(
            lambda: asyncio.run(
                runner_main.adapters.open_consistency(
                    target,
                    ReadSpec(),
                    {"/data": ReadSpec(policy=ReadPolicy.FRESH)},
                    WritePolicy.UNCONDITIONAL,
                )
            ),
            "read: fresh",
        )
    finally:
        runner_main.adapters.teardown_target = real_teardown
    check(
        "mount_read: a refused override still tears down what it built",
        refused[0] and len(torn) == 1 and len(torn[0][1]) == 2,
        f"{refused[1]}; teardowns {torn!r}",
    )

    bare, moded, limited, kept = RAMVFS(), RAMVFS(), RAMVFS(), RAMVFS()
    limits = {"cat": Limit(max_lines=5)}
    out = runner_main.adapters.apply_mount_read(
        {
            "/data": bare,
            "/ro": (moded, MountMode.READ),
            "/lim": (limited, MountMode.READ, limits),
            "/keep": kept,
        },
        {"/data": bound, "/ro": bound, "/lim": bound},
    )
    check(
        "mount_read: a bare mount keeps the workspace's mode",
        out["/data"] == Mount(vfs=bare, read=bound),
        repr(out["/data"]),
    )
    check(
        "mount_read: a read-only mount keeps its mode",
        out["/ro"] == Mount(vfs=moded, mode=MountMode.READ, read=bound),
        repr(out["/ro"]),
    )
    check(
        "mount_read: a mount keeps its command limits",
        out["/lim"]
        == Mount(
            vfs=limited, mode=MountMode.READ, command_limits=limits, read=bound
        ),
        repr(out["/lim"]),
    )
    check(
        "mount_read: a mount the override does not name is untouched",
        out["/keep"] is kept,
        repr(out["/keep"]),
    )
    got = runner_main.mount_read_of(
        {"mount_read": {"/d": "bounded"}, "ttl": 45}
    )
    check(
        "mount_read: the case's ttl rides into each override",
        got == {"/d": bound},
        repr(got),
    )
    got = runner_main.mount_read_of({"mount_read": {"/d": "bounded"}})
    check(
        "mount_read: with no ttl an override takes the default bound",
        got
        == {"/d": ReadSpec(policy=ReadPolicy.BOUNDED, ttl=DEFAULT_READ_TTL)},
        repr(got),
    )


def selftest_delete_refused() -> None:
    """A delete step on a target with no delete mutator fails, loudly.

    A plain mutate falls back to a write through the shadow, which is right
    for a writable mount. A delete has no such fallback: writing instead
    would leave the file there and let the case pass on what it never did.
    The shadow is asked afterwards, so a write that happened anyway shows.
    Disk, because it has a shadow on both hosts and no service to start.
    """
    target = {"id": "t", "mounts": [{"path": "/data", "vfs": "disk"}]}

    async def probe() -> tuple[str, bool]:
        (
            read_ws,
            mutate,
            remove,
            mutate_line,
            cleanup,
        ) = await runner_main.adapters.open_consistency(
            target, ReadSpec(), {}, WritePolicy.UNCONDITIONAL
        )
        try:
            try:
                await harness.run_scenario(
                    read_ws,
                    mutate,
                    remove,
                    mutate_line,
                    [{"mutate": {"path": "/data/x.txt", "delete": True}}],
                )
            except RuntimeError as exc:
                refused = str(exc)
            else:
                refused = ""
            try:
                await mutate_line("test ! -e /data/x.txt")
            except RuntimeError:
                return refused, False
            return refused, True
        finally:
            await cleanup()

    try:
        refused, absent = asyncio.run(probe())
    except Exception as exc:
        check(
            "consistency: a delete with no delete mutator is refused",
            False,
            f"{type(exc).__name__}: {exc}",
        )
        return
    check(
        "consistency: a delete with no delete mutator is refused",
        "t: no delete mutator" in refused and "/data/x.txt" in refused,
        repr(refused),
    )
    check(
        "consistency: a refused delete writes nothing",
        absent,
        "the shadow has /data/x.txt",
    )


# A step's ``delete`` is a flag: only ``true`` removes. ``false`` is a
# plain mutate, the same as leaving the key out, so a case reads alike on
# both hosts. Steps the scenario runs through recording stubs.
DELETE_FLAG_STEPS = [
    {"mutate": {"path": "/data/a.txt", "content": "a", "delete": False}},
    {"mutate": {"path": "/data/b.txt", "delete": True}},
    {"mutate": {"path": "/data/c.txt", "content": "c"}},
]
DELETE_FLAG_CALLS = [
    ["write", "/data/a.txt", "a"],
    ["remove", "/data/b.txt"],
    ["write", "/data/c.txt", "c"],
]

MALFORMED_STEPS = [
    {"path": "/data/a.txt", "delete": False},
    {"path": "/data/a.txt"},
    {"path": "/data/a.txt", "content": 1},
    {"path": "/data/a.txt", "delete": "yes"},
    {"path": "/data/a.txt", "content": "a", "delete": 1},
]
MALFORMED_ERRORS = [
    'malformed mutate step {"path":"/data/a.txt","delete":false}: '
    '"content" must be a string unless "delete" is true',
    'malformed mutate step {"path":"/data/a.txt"}: '
    '"content" must be a string unless "delete" is true',
    'malformed mutate step {"path":"/data/a.txt","content":1}: '
    '"content" must be a string unless "delete" is true',
    'malformed mutate step {"path":"/data/a.txt","delete":"yes"}: '
    '"delete" must be true or false',
    'malformed mutate step {"path":"/data/a.txt","content":"a","delete":1}: '
    '"delete" must be true or false',
]


def selftest_delete_flag() -> None:
    """Only ``"delete": true`` removes; ``false`` writes its content."""
    calls: list[list[str]] = []

    async def mutate(path: str, content: bytes) -> None:
        calls.append(["write", path, content.decode()])

    async def remove(path: str) -> None:
        calls.append(["remove", path])

    async def mutate_line(command: str) -> None:
        calls.append(["line", command])

    asyncio.run(
        harness.run_scenario(
            None, mutate, remove, mutate_line, DELETE_FLAG_STEPS
        )
    )
    check(
        "consistency: only delete: true removes, false writes",
        calls == DELETE_FLAG_CALLS,
        repr(calls),
    )
    calls.clear()
    errors = []
    for spec in MALFORMED_STEPS:
        try:
            asyncio.run(
                harness.run_scenario(
                    None, mutate, remove, mutate_line, [{"mutate": spec}]
                )
            )
            errors.append(None)
        except Exception as exc:
            errors.append(
                f"{type(exc).__name__}: {exc}"
                if not isinstance(exc, ValueError)
                else str(exc)
            )
    check(
        "consistency: a mutate step without content or a boolean delete "
        "is refused",
        (errors, calls) == (MALFORMED_ERRORS, []),
        repr((errors, calls)),
    )


def selftest_case_target_defaults(typescript: bool = False) -> None:
    """Both loaders preserve explicit overrides and reject untested cases.

    Args:
        typescript (bool): exercise the TypeScript loader when true.
    """
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / "targets.json").write_text((ROOT / "targets.json").read_text())
        folder = root / "unix"
        folder.mkdir()
        path = folder / "targets.json"
        inherited = {"id": "inherited", "seq": 2, "command": "echo inherited"}
        explicit = {
            "id": "explicit",
            "seq": 1,
            "targets": ["disk"],
            "command": "echo explicit",
        }
        data = {"targets": ["ram"], "cases": [inherited, explicit]}
        expected = [
            {**explicit, "_source": "unix/targets.json"},
            {**inherited, "targets": ["ram"], "_source": "unix/targets.json"},
        ]
        for label, block, valid in [
            ("inherit and override", data, True),
            (
                "empty override",
                {**data, "cases": [{**inherited, "targets": []}]},
                False,
            ),
            ("missing targets", {"cases": [inherited]}, False),
            ("invalid targets", {**data, "targets": "ram"}, False),
        ]:
            path.write_text(json.dumps(block))
            host = "ts" if typescript else "py"
            name = f"case targets ({host}): {label}"
            if typescript:
                proc = subprocess.run(
                    [
                        str(TSX),
                        "--eval",
                        "import('./runners/typescript/harness.ts').then(m => "
                        "console.log(JSON.stringify(m.loadCases(process.env.CASE_ROOT))))",
                    ],
                    cwd=ROOT,
                    env={**os.environ, "CASE_ROOT": temp},
                    capture_output=True,
                    text=True,
                )
                if valid:
                    check(
                        name,
                        proc.returncode == 0
                        and json.loads(proc.stdout) == expected,
                        proc.stderr,
                    )
                else:
                    check(
                        name,
                        proc.returncode != 0
                        and "nonempty string list" in proc.stderr,
                        proc.stderr,
                    )
            elif valid:
                check(name, harness.load_cases(root) == expected)
            else:
                check(
                    name,
                    *raises(
                        functools.partial(harness.load_cases, root),
                        "nonempty string list",
                    ),
                )


def selftest_nextcloud_suite(typescript: bool = False) -> None:
    """Check selection, rejection and host parity without starting a service.

    Args:
        typescript (bool): exercise the TypeScript selector when true.
    """
    cases = [
        {"id": "first", "targets": ["nextcloud"], "_source": "unix/rm/a.json"},
        {"id": "other", "targets": ["ram"], "_source": "unix/rm/a.json"},
        {
            "id": "second",
            "targets": ["nextcloud"],
            "_source": "unix/cat/a.json",
        },
        {
            "id": "omitted",
            "targets": ["nextcloud"],
            "_source": "unix/date/a.json",
        },
    ]
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / "ci").mkdir()
        for label, selectors, expected in [
            (
                "ordered union",
                ["second", "unix/rm/", "first"],
                ["first", "second"],
            ),
            ("exact file", ["unix/cat/a.json"], ["second"]),
            ("unknown selector", ["gone"], None),
            ("wrong target", ["other"], None),
            ("directory boundary", ["unix/r/"], None),
            ("empty", [], None),
            ("duplicate selector", ["first", "first"], None),
            ("wrong shape", {"cases": ["first"]}, None),
            ("wrong type", [1], None),
        ]:
            (root / "ci" / "nextcloud.json").write_text(json.dumps(selectors))
            host = "ts" if typescript else "py"
            name = f"nextcloud suite ({host}): {label}"
            if typescript:
                proc = subprocess.run(
                    [
                        str(TSX),
                        "--eval",
                        "import('./runners/typescript/harness.ts').then(m => "
                        "console.log(JSON.stringify(m.selectSuite("
                        "process.env.CASE_ROOT, "
                        "JSON.parse(process.env.SUITE_CASES), "
                        "'nextcloud').map(c => c.id))))",
                    ],
                    cwd=ROOT,
                    env={
                        **os.environ,
                        "CASE_ROOT": temp,
                        "SUITE_CASES": json.dumps(cases),
                    },
                    capture_output=True,
                    text=True,
                )
                check(
                    name,
                    proc.returncode != 0
                    if expected is None
                    else proc.returncode == 0
                    and json.loads(proc.stdout) == expected,
                    proc.stderr,
                )
            elif expected is None:
                try:
                    harness.select_suite(root, cases, "nextcloud")
                except ValueError:
                    check(name, True)
                else:
                    check(name, False, "invalid selection accepted")
            else:
                actual = harness.select_suite(root, cases, "nextcloud")
                check(name, [c["id"] for c in actual] == expected)

    real = harness.load_cases(ROOT)
    chosen = harness.select_suite(ROOT, real, "nextcloud")
    ids = {c["id"] for c in chosen}
    required = {
        c["id"]
        for c in real
        if "nextcloud" in c["targets"]
        and (
            not {"ram", "disk"} <= set(c["targets"])
            or c.get("clear_cache")
            or "check" in c
            or c["_source"].startswith(
                ("vfs/", "crossmount/", "unix/rm/", "unix/rmdir/")
            )
        )
    }
    check(
        "nextcloud suite: backend distinctions, cache checks and removals remain",
        required <= ids,
        repr(sorted(required - ids)),
    )
    if typescript:
        proc = subprocess.run(
            [
                str(TSX),
                "--eval",
                "import('./runners/typescript/harness.ts').then(m => "
                "console.log(JSON.stringify(m.selectSuite("
                "m.integRoot(), m.loadCases(m.integRoot()), "
                "'nextcloud').map(c => c.id))))",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        check(
            "nextcloud suite: both hosts select the same ordered cases",
            proc.returncode == 0
            and json.loads(proc.stdout) == [c["id"] for c in chosen],
            proc.stderr,
        )


def selftest_shared_suite(typescript: bool = False) -> None:
    """Protect backend coverage and unchanged targets in the focused suite.

    Args:
        typescript (bool): exercise the TypeScript selector when true.
    """
    targets = [
        "sharepoint",
        "sharepoint-prefix",
        "onedrive",
        "box",
        "gdrive",
        "gdrive-folder",
    ]
    common = ["ram", "disk", *targets]
    cases = [
        {"id": "format", "targets": common, "_source": "unix/date/a.json"},
        {"id": "read", "targets": common, "_source": "unix/cat/a.json"},
        {"id": "unique", "targets": ["box"], "_source": "unix/date/a.json"},
        {
            "id": "cache",
            "targets": common,
            "_source": "unix/date/a.json",
            "clear_cache": True,
        },
        {
            "id": "check",
            "targets": common,
            "_source": "unix/date/a.json",
            "check": "verify",
        },
        {"id": "remove", "targets": common, "_source": "unix/rm/a.json"},
        {
            "id": "untouched",
            "targets": ["nextcloud", "gdrive-shared"],
            "_source": "unix/date/a.json",
        },
    ]
    expected = [
        {**c, "targets": ["ram", "disk"]} if c["id"] == "format" else c
        for c in cases
    ]
    config = {"targets": targets, "selectors": ["unix/cat/", "unique"]}
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / "ci").mkdir()
        for label, manifest, want in [
            ("ordered memberships and capability gaps", config, expected),
            ("unknown selector", {**config, "selectors": ["gone"]}, None),
            (
                "selector on unaffected target",
                {**config, "selectors": ["untouched"]},
                None,
            ),
            ("empty selectors", {**config, "selectors": []}, None),
            (
                "duplicate selector",
                {**config, "selectors": ["read", "read"]},
                None,
            ),
            ("invalid selector", {**config, "selectors": [1]}, None),
            ("empty target list", {**config, "targets": []}, None),
            (
                "unknown target",
                {**config, "targets": [*targets, "gone"]},
                None,
            ),
            (
                "duplicate target",
                {**config, "targets": [*targets, "box"]},
                None,
            ),
            ("wrong shape", ["read"], None),
        ]:
            (root / "ci" / "shared.json").write_text(json.dumps(manifest))
            host = "ts" if typescript else "py"
            name = f"shared suite ({host}): {label}"
            if typescript:
                proc = subprocess.run(
                    [
                        str(TSX),
                        "--eval",
                        "import('./runners/typescript/harness.ts').then(m => "
                        "console.log(JSON.stringify(m.selectSuite("
                        "process.env.CASE_ROOT, JSON.parse(process.env.SUITE_CASES), "
                        "'shared'))))",
                    ],
                    cwd=ROOT,
                    env={
                        **os.environ,
                        "CASE_ROOT": temp,
                        "SUITE_CASES": json.dumps(cases),
                    },
                    capture_output=True,
                    text=True,
                )
                check(
                    name,
                    proc.returncode != 0
                    if want is None
                    else proc.returncode == 0
                    and json.loads(proc.stdout) == want,
                    proc.stderr,
                )
            elif want is None:
                try:
                    harness.select_suite(root, cases, "shared")
                except ValueError:
                    check(name, True)
                else:
                    check(name, False, "invalid manifest accepted")
            else:
                before = json.dumps(cases)
                actual = harness.select_suite(root, cases, "shared")
                check(name, actual == want)
                check(
                    "shared suite: input corpus remains unchanged",
                    json.dumps(cases) == before,
                )

    real = harness.load_cases(ROOT)
    chosen = harness.select_suite(ROOT, real, "shared")
    selected = {c["id"]: set(c["targets"]) for c in chosen}
    for target in harness.load_targets(ROOT):
        before = [c for c in real if target in c["targets"]]
        after = [c for c in chosen if target in c["targets"]]
        if target not in targets:
            check(
                f"shared suite: {target} remains full",
                [c["id"] for c in after] == [c["id"] for c in before],
            )
            continue
        check(
            f"shared suite: {target} keeps a nonempty ordered subset",
            0 < len(after) < len(before)
            and [c["id"] for c in after]
            == [
                c["id"]
                for c in before
                if target in selected.get(c["id"], set())
            ],
        )
        missing = [
            c["id"]
            for c in before
            if target not in selected.get(c["id"], set())
            and (
                not {"ram", "disk"} <= set(c["targets"])
                or c.get("clear_cache")
                or "check" in c
                or c["id"]
                in {
                    "heredoc_cleanup",
                    "grep_m1",
                    "sort_empty_file",
                    "diff_shared_binary_nul",
                    "wc_missing_operands_still_print_a_total",
                    "cmp_l_pads_offsets_and_octal_and_names_an_empty_file",
                }
                or c["_source"].startswith(
                    (
                        "vfs/",
                        "crossmount/",
                        "unix/rm/",
                        "unix/rmdir/",
                        "unix/awk/redirect.json",
                        "unix/awk/getline.json",
                        "unix/awk/bytes.json",
                        "unix/grep/basic.json",
                        "unix/grep/binary.json",
                        "unix/grep/s.json",
                        "unix/grep/r.json",
                        "unix/grep/filters.json",
                        "unix/rg/basic.json",
                        "unix/rg/z.json",
                        "unix/rg/pre.json",
                        "unix/rg/E.upper.json",
                        "unix/rg/text.json",
                        "unix/rg/L.upper.json",
                        "unix/rg/files_without_match.json",
                        "unix/rg/stats.json",
                        "unix/rg/json.json",
                        "unix/sed/read.json",
                        "unix/sed/write.json",
                        "unix/sed/inplace.json",
                        "unix/sed/bytes.json",
                        "unix/truncate/",
                        "unix/gzip/",
                        "unix/gunzip/",
                        "unix/zcat/",
                        "unix/zgrep/",
                        "vfs/search/",
                    )
                )
            )
        ]
        check(
            f"shared suite: {target} keeps protected storage behavior",
            not missing,
            repr(missing),
        )
    if typescript:
        proc = subprocess.run(
            [
                str(TSX),
                "--eval",
                "import('./runners/typescript/harness.ts').then(m => "
                "console.log(JSON.stringify(m.selectSuite(m.integRoot(), "
                "m.loadCases(m.integRoot()), 'shared').map(c => "
                "[c.id, c.targets]))))",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        check(
            "shared suite: both hosts select identical ordered target/case pairs",
            proc.returncode == 0
            and json.loads(proc.stdout)
            == [[c["id"], c["targets"]] for c in chosen],
            proc.stderr,
        )


def run_main(args: list[str], env: dict) -> int:
    return run_main_out(args, env)[0]


def run_main_err(args: list[str], env: dict) -> str:
    """The python runner's stderr, for the pool's own notice.

    Args:
        args (list[str]): runner arguments.
        env (dict): environment overrides; an empty value unsets.

    Returns:
        str: stderr.
    """
    merged = {**os.environ, **env}
    for k, v in env.items():
        if v == "":
            merged.pop(k, None)
    proc = subprocess.run(
        [sys.executable, str(MAIN), *args],
        capture_output=True,
        text=True,
        env=merged,
    )
    return proc.stderr


def run_main_out(args: list[str], env: dict) -> tuple[int, str]:
    """Run the python runner, keeping stdout for an equivalence check.

    Args:
        args (list[str]): runner arguments.
        env (dict): environment overrides; an empty value unsets.

    Returns:
        tuple: exit code and stdout.
    """
    merged = {**os.environ, **env}
    for k, v in env.items():
        if v == "":
            merged.pop(k, None)
    proc = subprocess.run(
        [sys.executable, str(MAIN), *args],
        capture_output=True,
        text=True,
        env=merged,
    )
    return proc.returncode, proc.stdout


def selftest_batch_failure(host: str, command: list[str]) -> None:
    """A broken opener must fail the batch without losing later targets.

    Args:
        host (str): the host named in the verdict.
        command (list[str]): runner invocation from the integ directory.
    """
    with tempfile.TemporaryDirectory() as tmp:
        emit = Path(tmp) / "batch.json"
        proc = subprocess.run(
            [
                *command,
                "--strict",
                "--target",
                "mongodb",
                "--target",
                "ram-root",
                "--emit",
                str(emit),
            ],
            cwd=ROOT,
            env={**os.environ, "MONGODB_URI": "invalid://localhost"},
            capture_output=True,
            text=True,
        )
        check(
            f"batch ({host}): keep later results and reject partial parity",
            proc.returncode == 1
            and "ERROR [mongodb]" in proc.stderr
            and "1 target(s) failed to run" in proc.stderr
            and "ok   [ram-root]" in proc.stdout
            and not emit.exists(),
            f"exit {proc.returncode}: {proc.stderr[-400:]}",
        )


def selftest_strict_exit() -> None:
    """The deliverable: a strict run that loses a target must not be green.

    Uses --target rather than --facet so the older all-skipped facet guard
    cannot be what fires; this pins the new per-target gate on its own.
    """
    blanked = {"TRELLO_URL": ""}
    code = run_main(["--target", "trello", "--strict"], blanked)
    check("strict: a skipped target exits non-zero", code != 0, f"exit {code}")

    code = run_main(["--target", "trello"], blanked)
    check(
        "permissive: the same run still exits 0 for local convenience",
        code == 0,
        f"exit {code}",
    )

    # The partial-skip case the facet guard cannot see: one target of a
    # facet ran and another skipped for env. No facet mixes an env-free
    # target with a gated one (project's linear and trello both need a URL
    # on both hosts), so a --facet run here would lose every target and the
    # facet guard would be what fired. The verdict is asserted directly.
    partial = ["trello (TRELLO_URL)"]
    verdict = runner_main.run_verdict("project", 1, True, partial, [])
    check(
        "strict: a facet that loses only some targets fails",
        verdict is not None and verdict.startswith("strict:"),
        str(verdict),
    )
    verdict = runner_main.run_verdict("project", 1, False, partial, [])
    check(
        "permissive: that same partial facet passes",
        verdict is None,
        str(verdict),
    )
    verdict = runner_main.run_verdict("project", 0, True, partial, [])
    check(
        "facet guard: a facet that ran nothing fails first",
        verdict == "facet 'project' ran no targets",
        str(verdict),
    )
    verdict = runner_main.run_verdict(None, 1, True, [], ["nosuchtarget"])
    check(
        "strict: a target with no adapter for this host fails",
        verdict is not None and "no python adapter" in verdict,
        str(verdict),
    )
    verdict = runner_main.run_verdict(None, 1, False, [], ["nosuchtarget"])
    check(
        "permissive: a target with no adapter still passes locally",
        verdict is None,
        str(verdict),
    )

    # A facet split across CI jobs declares the services it does not
    # provision; a declared skip is tolerated, a typo'd one is rejected so
    # the list cannot rot into silently widening what --strict accepts.
    code = run_main(
        ["--target", "trello", "--strict", "--allow-skip", "trello"], blanked
    )
    check(
        "allow-skip: a declared skip is tolerated under --strict",
        code == 0,
        f"exit {code}",
    )
    code = run_main(
        ["--target", "trello", "--strict", "--allow-skip", "nosuchsvc"],
        blanked,
    )
    check(
        "allow-skip: an unknown service name is rejected",
        code != 0,
        f"exit {code}",
    )


# Read from the manifest rather than restated: a service gaining or losing
# `shared` must move the lanes the pool asserts below, not a copy here.
SHARED_SERVICES = {
    name
    for name, service in json.loads((ROOT / "targets.json").read_text())[
        "services"
    ].items()
    if service.get("shared")
}
# opfs swaps globalThis.navigator; a secrets target publishes a fetch
# function into the process-global source registry under a fixed name.
PROCESS_GLOBAL_TARGETS = [
    "opfs",
    "secrets-dead",
    "secrets-env",
    "secrets-gated",
    "secrets-implicit",
]


def selftest_fake_ports() -> None:
    """No two fakes default to one port, and none to a port CI pins for
    another fake: a fake started without --port next to one that holds
    its default fails to bind, or answers as the wrong service."""
    defaults: dict[str, int] = {}
    services = ROOT.parent / "world" / "typescript" / "src" / "sims"
    for config in sorted(services.glob("*/config.ts")):
        found = re.search(r"defaultPort:\s*(\d+)", config.read_text())
        if found is not None:
            defaults[config.parent.name] = int(found.group(1))
    check(
        "fake ports: the scan found the fakes",
        len(defaults) > 10,
        f"{sorted(defaults)}",
    )
    by_port: dict[int, list[str]] = {}
    for name, port in defaults.items():
        by_port.setdefault(port, []).append(name)
    shared = {port: names for port, names in by_port.items() if len(names) > 1}
    check(
        "fake ports: no two fakes share a default port",
        not shared,
        f"{shared}",
    )
    clashes = [
        f"{name} defaults to {port}, which CI pins for {other}"
        for config in ("fakes.json", "events-fakes.json")
        for other, arm in json.loads(
            (ROOT / "ci" / config).read_text()
        ).items()
        if isinstance(arm, dict)
        for name, port in defaults.items()
        if arm.get("port") == port and other.replace("-", "_") != name
    ]
    workflow = (
        ROOT.parent / ".github" / "workflows" / "test_integ.yml"
    ).read_text()
    clashes += [
        f"{name} defaults to {port}, which CI starts {other} on"
        for other, port_text in re.findall(
            r"cli\.ts serve ([\w-]+)(?: --fixture-root \S+)? --port (\d+)",
            workflow,
        )
        for name, port in defaults.items()
        if port == int(port_text) and other.replace("-", "_") != name
    ]
    check(
        "fake ports: no default is a port CI gives another fake",
        not clashes,
        "; ".join(sorted(set(clashes))),
    )


def selftest_target_pool() -> None:
    """The pool may reorder work, never output, and never a shared fake.

    Three separable claims, because they fail separately. A target whose
    fake holds one world must hold that fake's lane; a target that scopes
    itself by run id must NOT, since serializing those would give the pool
    nothing to do (gws carries five core targets, s3 three, and they are
    the slow ones); and a concurrent run must print what a serial run
    printed, which is what lets a reader diff two CI logs.
    """
    data = json.loads((ROOT / "targets.json").read_text())
    services = harness.validate_services(data)
    alone, pool = harness.plan_run(data["targets"], services)

    targets = data["targets"]
    named = sorted(targets[i]["id"] for i in alone)
    check(
        "pool: exactly the process-global openers run alone",
        named == PROCESS_GLOBAL_TARGETS,
        f"ran alone: {named}",
    )

    lanes = {lane for _, lane in pool if not lane.startswith("solo:")}
    check(
        "pool: exactly the one-world fakes hold a lane",
        lanes == SHARED_SERVICES,
        f"lanes: {sorted(lanes)}",
    )

    scoped = [lane for i, lane in pool if targets[i].get("service") == "gws"]
    check(
        "pool: a run-scoped service does not serialize its own targets",
        len(scoped) > 1 and all(la.startswith("solo:") for la in scoped),
        f"gws lanes: {scoped}",
    )

    # GitHub selects and seeds its fixture inside each run's namespace.
    # A second repository target must be able to run beside the first.
    twinned = with_manifest(
        lambda d: d["targets"].append(
            {
                **next(t for t in d["targets"] if t["id"] == "github"),
                "id": "github-twin",
            }
        )
    )
    _, twin_pool = harness.plan_run(twinned["targets"], services)
    twin_lanes = [
        lane
        for i, lane in twin_pool
        if twinned["targets"][i]["id"].startswith("github")
    ]
    check(
        "pool: GitHub targets have independent lanes",
        len(twin_lanes) == 2
        and len(set(twin_lanes)) == 2
        and all(lane.startswith("solo:") for lane in twin_lanes),
        f"lanes: {twin_lanes}",
    )

    bad_shared = with_manifest(
        lambda d: d["services"]["github"].update({"shared": 1})
    )
    check(
        "services: a non-boolean 'shared' is rejected",
        *raises(
            functools.partial(harness.validate_services, bad_shared),
            "must be a boolean",
        ),
    )

    bad_exclusive = with_manifest(
        lambda d: next(t for t in d["targets"] if t["id"] == "opfs").update(
            {"exclusive": 1}
        )
    )
    check(
        "targets: a non-boolean 'exclusive' is rejected",
        *raises(
            functools.partial(harness.validate_targets, bad_exclusive),
            "must be a boolean",
        ),
    )

    stray_key = with_manifest(
        lambda d: d["services"]["trello"].update({"nosuchkey": True})
    )
    check(
        "services: an unknown key on a service entry is rejected",
        *raises(
            functools.partial(harness.validate_services, stray_key),
            "unknown key",
        ),
    )

    code = run_main(["--target", "ram", "--target-jobs", "0"], {})
    check("--target-jobs below one is refused", code == 2, f"exit {code}")

    # The equivalence itself, end to end. argerr is the one multi-target
    # facet that needs no service at all, so this costs a few seconds.
    serial_code, serial_out = run_main_out(
        ["--facet", "argerr", "--strict"], {}
    )
    pool_code, pool_out = run_main_out(
        ["--facet", "argerr", "--strict", "--target-jobs", "4"], {}
    )
    check(
        "pool: a concurrent run exits as the serial run did",
        serial_code == 0 and pool_code == 0,
        f"serial {serial_code}, pool {pool_code}",
    )
    check(
        "pool: a concurrent run prints what the serial run printed",
        serial_out == pool_out and serial_out != "",
        f"{len(serial_out)} vs {len(pool_out)} chars",
    )


class PoolProbe:
    """Records what the pool really had in flight.

    No end-to-end run can show this. The only facet with several targets
    and no services is ``argerr``, whose targets all finish inside one
    event-loop tick and therefore in creation order -- so buffering,
    lane exclusion and the width itself are all unobservable from
    stdout. Mutation testing confirmed it: making ``--target-jobs`` a
    no-op left every other gate green.

    Args:
        lanes (dict[str, str]): target id -> its lane.
        alone (set[str]): target ids that must overlap nothing.
        delays (dict[str, float]): how long each target takes.
    """

    def __init__(
        self, lanes: dict[str, str], alone: set[str], delays: dict[str, float]
    ) -> None:
        self.lanes = lanes
        self.alone = alone
        self.delays = delays
        self.live: set[str] = set()
        self.peak = 0
        self.lane_clashes: list[str] = []
        self.alone_clashes: list[str] = []

    async def run(
        self,
        target: dict,
        cases: list[dict],
        root: Path,
        report: object,
        emit: object,
    ) -> None:
        """Stand in for run_target, recording overlap.

        Args:
            target (dict): the target being run.
            cases (list[dict]): ignored.
            root (Path): ignored.
            report (object): this target's slot, recorded into.
            emit (object): ignored.
        """
        del cases, root, emit
        tid = target["id"]
        lane = self.lanes[tid]
        if any(self.lanes[other] == lane for other in self.live):
            self.lane_clashes.append(tid)
        if self.live and (tid in self.alone or self.alone & self.live):
            self.alone_clashes.append(tid)
        self.live.add(tid)
        self.peak = max(self.peak, len(self.live))
        # Long enough that a serial loop cannot reach the next target
        # before this one is recorded as live, and DESCENDING, so the
        # targets finish in reverse selection order. Without that the
        # ordering claim is untestable: the one service-free facet
        # finishes every target in one tick and therefore in the order
        # they were created, which is the answer either way.
        await asyncio.sleep(self.delays.get(tid, 0.02))
        self.live.discard(tid)
        if report is not None:
            report.record(tid, "probe", [])


def probe_pool(
    targets: list[dict], services: dict, width: int
) -> tuple[PoolProbe, list[str]]:
    """Drive the pool with a recorder instead of the real runner.

    Args:
        targets (list[dict]): synthetic targets, already eligible.
        services (dict): the services table they name.
        width (int): the width to drive.

    Returns:
        tuple[PoolProbe, list[str]]: the recorder, and the ids in the
        order the merged report printed them.
    """
    alone, pool = harness.plan_run(targets, services)
    lanes = {targets[i]["id"]: lane for i, lane in pool}
    lanes.update(
        {targets[i]["id"]: f"alone:{targets[i]['id']}" for i in alone}
    )
    delays = {
        t["id"]: 0.02 + 0.01 * (len(targets) - n)
        for n, t in enumerate(targets)
    }
    probe = PoolProbe(lanes, {targets[i]["id"] for i in alone}, delays)
    report = harness.Report()
    buffer = io.StringIO()
    with contextlib.redirect_stdout(buffer):
        asyncio.run(
            runner_main.run_pool(
                targets,
                [],
                ROOT,
                report,
                None,
                services,
                width,
                runner=probe.run,
            )
        )
    printed = [
        line.split("[")[1].split("]")[0]
        for line in buffer.getvalue().splitlines()
        if "[" in line
    ]
    return probe, printed


def selftest_pool_runtime() -> None:
    """The pool must actually pool, and the lanes must actually exclude.

    Every other gate here reads a pure function or diffs two stdouts.
    Neither can see the scheduler: a build that ran every target
    serially, or took no lane lock at all, passes all of them.
    """
    services = {
        "one-world": {"python": [], "typescript": [], "shared": True},
        "scoped": {"python": [], "typescript": []},
    }
    targets = [{"id": f"scoped-{n}", "service": "scoped"} for n in range(6)]
    targets += [{"id": f"world-{n}", "service": "one-world"} for n in range(3)]
    targets.append({"id": "lonely", "exclusive": True})

    wide, printed = probe_pool(targets, services, 4)
    check(
        "pool: four targets really are in flight at width 4",
        wide.peak == 4,
        f"peak {wide.peak}",
    )
    check(
        "pool: two targets on a one-world fake never overlap",
        wide.lane_clashes == [],
        f"overlapped: {wide.lane_clashes}",
    )
    check(
        "pool: an exclusive target overlaps nothing",
        wide.alone_clashes == [],
        f"overlapped: {wide.alone_clashes}",
    )
    # The targets above finish in reverse order by construction, so this
    # fails the moment a slot streams instead of buffering.
    check(
        "pool: output follows selection order, not completion order",
        printed == [t["id"] for t in targets],
        f"printed: {printed}",
    )

    narrow, _ = probe_pool(targets, services, 1)
    check(
        "pool: width one runs one at a time",
        narrow.peak == 1,
        f"peak {narrow.peak}",
    )

    # The dispatch, not the pool: `--target-jobs 4` routing to the serial
    # loop is invisible in stdout, in exit codes and to the probe above,
    # because the probe calls run_pool directly. The notice is the one
    # observable that separates the two paths.
    pooled = run_main_err(["--facet", "argerr", "--target-jobs", "4"], {})
    serial = run_main_err(["--facet", "argerr"], {})
    check(
        "pool: a width above one reaches the pool",
        "pool: " in pooled and "at width 4" in pooled,
        f"stderr: {pooled[-120:]!r}",
    )
    check(
        "pool: width one does not",
        "pool: " not in serial,
        f"stderr: {serial[-120:]!r}",
    )


def run_case_targets(root: Path) -> int:
    """Run the case-target gate under --strict against a scratch tree.

    Args:
        root (Path): repo root the gate should read.

    Returns:
        int: the gate's exit code.
    """
    result = subprocess.run(
        [sys.executable, str(CASE_TARGETS), "--strict"],
        cwd=root,
        capture_output=True,
        text=True,
    )
    return result.returncode


def selftest_case_targets() -> None:
    """A dropped target must move the count, in both directions.

    This gate exists because a backend that cannot pass a case is normally
    just deleted from that case's ``targets``, so the check that matters is
    that the committed tree is *on* its baseline and that either edge --
    one more omission, or one fewer -- is a failure rather than a quieter
    number nobody reads.
    """
    check(
        "case targets: the committed tree sits on its baseline",
        run_case_targets(ROOT.parent) == 0,
    )

    narrow = "integ/unix/example/dialect.json"
    broad = "integ/unix/example/basic.json"
    targets = {
        f"{narrow} :: first": {"ram", "disk"},
        f"{broad} :: first": {"ram", "disk", "remote"},
        f"{broad} :: second": {"ram", "disk", "remote"},
        f"{broad} :: third": {"ram", "disk", "remote"},
    }
    rationale = {"files": {narrow: "Backend-independent dialect cases"}}
    before = case_targets.excuse(case_targets.collect(targets), rationale)
    targets[f"{narrow} :: added"] = {"ram", "disk"}
    after = case_targets.excuse(case_targets.collect(targets), rationale)
    check(
        "case targets: a file rationale covers added dialect cases",
        before == after == ({}, []),
    )
    targets[f"{broad} :: second"] = {"ram"}
    remaining, stale = case_targets.excuse(
        case_targets.collect(targets), rationale
    )
    check(
        "case targets: a file rationale cannot excuse a sibling omission",
        remaining == {f"{broad} :: second": ["disk", "remote"]} and not stale,
    )

    exceptions = ROOT / "target_exceptions.json"
    original = exceptions.read_text()
    loaded = json.loads(original)
    baseline = loaded["baseline"]
    try:
        loaded["baseline"] = baseline + 1
        exceptions.write_text(json.dumps(loaded, indent=2) + "\n")
        check(
            "case targets: a baseline above the real count fails",
            run_case_targets(ROOT.parent) != 0,
        )
        loaded["baseline"] = baseline - 1
        exceptions.write_text(json.dumps(loaded, indent=2) + "\n")
        check(
            "case targets: a baseline below the real count fails",
            run_case_targets(ROOT.parent) != 0,
        )
        loaded["baseline"] = baseline
        loaded["files"] = {"integ/unix/mv/empty_dir.json": "no longer a gap"}
        exceptions.write_text(json.dumps(loaded, indent=2) + "\n")
        check(
            "case targets: a stale exception fails",
            run_case_targets(ROOT.parent) != 0,
        )
    finally:
        exceptions.write_text(original)


def run_typescript(args: list[str], env: dict) -> tuple[int, str]:
    """Run the typescript runner, keeping stderr for the failure message.

    An unbuilt mirage package makes the runner die on import with an exit
    code that looks exactly like a gate verdict, so the tail of stderr
    rides along and says which of the two it was.

    Args:
        args (list[str]): runner arguments.
        env (dict): environment overrides; an empty value unsets.

    Returns:
        tuple: exit code and the last line of stderr.
    """
    merged = {**os.environ, **env}
    for k, v in env.items():
        if v == "":
            merged.pop(k, None)
    proc = subprocess.run(
        [str(TSX), "runners/typescript/main.ts", *args],
        capture_output=True,
        text=True,
        cwd=ROOT,
        env=merged,
    )
    lines = [ln for ln in proc.stderr.splitlines() if ln.strip()]
    errors = [ln for ln in lines if "Error" in ln or "error" in ln]
    return proc.returncode, (
        errors[0] if errors else (lines[-1] if lines else "")
    )


def ts_stdout(args: list[str]) -> str:
    """The typescript runner's stdout, for the pool equivalence check.

    Args:
        args (list[str]): runner arguments.

    Returns:
        str: stdout, or empty when the runner failed.
    """
    proc = subprocess.run(
        [str(TSX), "runners/typescript/main.ts", *args],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    return proc.stdout if proc.returncode == 0 else ""


# Minted back to back, the way the pool starts targets. A clock reading is
# unique only when the caller is slower than its resolution, which the
# serial loop was and the pool is not. Dynamic import because `tsx --eval`
# compiles as cjs, where a top-level await does not parse.
RUN_ID_PROBE = (
    "import('./runners/typescript/adapters/index.ts').then((m) => {\n"
    "  const ids = Array.from({ length: 8 }, () => m.runId())\n"
    "  console.log(new Set(ids).size)\n"
    "})\n"
)


def selftest_run_ids() -> None:
    """Two pooled targets must never be handed one namespace.

    Every backend builds its world out of the run id -- a ``/_run/<id>``
    path on gws, an s3 key prefix, a gridfs database, a dropbox account --
    so a shared one is two targets seeding and resetting each other. The
    typescript host minted ``${pid}-${Date.now()}``, which the serial loop
    made unique by being slower than a millisecond and the pool is not:
    five targets started in one tick took one id.
    """
    proc = subprocess.run(
        [str(TSX), "--eval", RUN_ID_PROBE],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    check(
        "run ids: eight minted in one tick are distinct (ts)",
        proc.stdout.strip() == "8",
        f"distinct: {proc.stdout.strip()!r} {proc.stderr[-200:]}",
    )


# planRun and targetLane are the typescript twins of what selftest_target_pool
# asserts on python, and opfs -- the target `exclusive` exists for -- runs only
# here, so the structural claims were gated on the host that cannot break them.
PLAN_PROBE = (
    "import('./runners/typescript/harness.ts').then((m) => {\n"
    "  const root = m.integRoot()\n"
    "  const services = m.loadServices(root)\n"
    "  const targets = [...m.loadTargets(root).values()]\n"
    "  const { alone, pool } = m.planRun(targets, services)\n"
    "  const named = alone.map((i) => targets[i].id).sort().join(',')\n"
    "  const lanes = [...new Set(pool.map((p) => p.lane)"
    ".filter((l) => !l.startsWith('solo:')))].sort().join(',')\n"
    "  const gws = pool.filter((p) => targets[p.at].service === 'gws')\n"
    "  const solo = gws.length > 1 && gws.every((p) => "
    "p.lane.startsWith('solo:'))\n"
    "  console.log(`${named}|${lanes}|${String(solo)}`)\n"
    "})\n"
)


def selftest_plan_run() -> None:
    """The lane split, asserted on the typescript host too.

    Args:
        None: reads the committed manifest.
    """
    proc = subprocess.run(
        [str(TSX), "--eval", PLAN_PROBE],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    want = (
        f"{','.join(PROCESS_GLOBAL_TARGETS)}|"
        f"{','.join(sorted(SHARED_SERVICES))}|true"
    )
    check(
        "pool (ts): the same targets run alone and the same fakes hold a lane",
        proc.stdout.strip() == want,
        f"got {proc.stdout.strip()!r}, wanted {want!r} {proc.stderr[-200:]}",
    )


# A consistency case whose target cannot build a shadow workspace used to be
# skipped with one stderr line and exit 0 on the typescript host only; python
# has no skip arm. The seam is probed directly because no committed case/target
# pair lacks a shadow any more, which is exactly when a regression would hide.
NO_SHADOW_PROBE = (
    "Promise.all([import('./runners/typescript/harness.ts'),\n"
    "  import('./runners/typescript/execution.ts')]).then(async ([m, e]) => {\n"
    "  const c = { id: 'probe', targets: ['t'], read: 'fresh', scenario: [],\n"
    "    expect: { exit: 0, stdout: '', stderr: '' } }\n"
    "  const t = { id: 't', hosts: [], mounts: [{ path: '/', vfs: 'ram' }] }\n"
    "  const run = await m.runConsistencyCase(async () => null, c, t)\n"
    "  const diffs = e.compare(c, run.exitCode, run.out, run.stderr, 0)\n"
    "  console.log(`${String(diffs.length > 0)}|${run.stderr.trim()}`)\n"
    "})\n"
)


def selftest_no_shadow_fails() -> None:
    """A consistency case with no shadow workspace is a recorded failure.

    Args:
        None: probes the typescript harness directly.
    """
    proc = subprocess.run(
        [str(TSX), "--eval", NO_SHADOW_PROBE],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    failed, _, line = proc.stdout.strip().partition("|")
    check(
        "consistency (ts): a target with no shadow workspace fails the case",
        failed == "true" and "no shadow workspace" in line,
        f"got {proc.stdout.strip()!r} {proc.stderr[-200:]}",
    )


# selftest_mount_read and the mount_read case rule, on the typescript host.
MOUNT_READ_PROBE = (
    "Promise.all([import('./runners/typescript/harness.ts'),\n"
    "  import('./runners/typescript/adapters/index.ts'),\n"
    "  import('@struktoai/mirage-node')]).then(async ([h, a, n]) => {\n"
    "  const out = {}\n"
    "  try {\n"
    "    h.validateCases('.', [{ id: 'unread', targets: ['ram'],\n"
    "      mount_read: { '/data': 'bounded' }, _source: 'a.json' }])\n"
    "    out.unread = 'accepted'\n"
    "  } catch (e) { out.unread = String(e.message) }\n"
    "  const bound = { policy: 'bounded', ttl: 45 }\n"
    "  const t = { id: 't', hosts: [],\n"
    "    mounts: [{ path: '/data', vfs: 'ram' }] }\n"
    "  try {\n"
    "    await a.openConsistency(t, bound, { '/nope': bound }, 'unconditional')\n"
    "    out.nope = 'opened'\n"
    "  } catch (e) { out.nope = String(e.message) }\n"
    "  const bare = new n.RAMVFS()\n"
    "  const moded = new n.RAMVFS()\n"
    "  const limited = new n.RAMVFS()\n"
    "  const kept = new n.RAMVFS()\n"
    "  const limits = { cat: { maxLines: 5 } }\n"
    "  const m = a.applyMountRead({ '/data': bare, '/ro': [moded, 'read'],\n"
    "    '/lim': [limited, 'read', limits], '/keep': kept },\n"
    "    { '/data': bound, '/ro': bound, '/lim': bound })\n"
    "  const opts = (x, vfs) => [x.vfs === vfs, x.options.mode ?? null,\n"
    "    x.options.read.policy, x.options.read.ttl]\n"
    "  out.data = opts(m['/data'], bare)\n"
    "  out.ro = opts(m['/ro'], moded)\n"
    "  out.lim = [...opts(m['/lim'], limited),\n"
    "    m['/lim'].options.commandLimits === limits]\n"
    "  out.keep = m['/keep'] === kept\n"
    "  out.ttl = h.mountReadOf({ mount_read: { '/d': 'bounded' }, ttl: 45 })\n"
    "  out.nottl = h.mountReadOf({ mount_read: { '/d': 'bounded' } })\n"
    "  console.log(JSON.stringify(out))\n"
    "})\n"
)


def selftest_mount_read_typescript() -> None:
    """selftest_mount_read's claims on the typescript host."""
    proc = subprocess.run(
        [str(TSX), "--eval", MOUNT_READ_PROBE],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    try:
        out = json.loads(proc.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as exc:
        check(
            "mount_read (ts): the probe ran",
            False,
            f"{exc}: {proc.stdout[-200:]} {proc.stderr[-400:]}",
        )
        return
    check(
        "cases (ts): a mount_read without a read is rejected",
        "mount_read" in out["unread"],
        repr(out["unread"]),
    )
    check(
        "mount_read (ts): an override naming an unmounted prefix is refused",
        "t: mount_read names no mount: /nope" in out["nope"],
        repr(out["nope"]),
    )
    check(
        "mount_read (ts): a bare mount keeps the workspace's mode",
        out["data"] == [True, None, "bounded", 45],
        repr(out["data"]),
    )
    check(
        "mount_read (ts): a read-only mount keeps its mode",
        out["ro"] == [True, "read", "bounded", 45],
        repr(out["ro"]),
    )
    check(
        "mount_read (ts): a mount keeps its command limits",
        out["lim"] == [True, "read", "bounded", 45, True],
        repr(out["lim"]),
    )
    check(
        "mount_read (ts): a mount the override does not name is untouched",
        out["keep"] is True,
        repr(out["keep"]),
    )
    check(
        "mount_read (ts): the case's ttl rides into each override",
        out["ttl"] == {"/d": {"policy": "bounded", "ttl": 45}},
        repr(out["ttl"]),
    )
    check(
        "mount_read (ts): with no ttl an override takes the default bound",
        out["nottl"] == {"/d": {"policy": "bounded", "ttl": DEFAULT_READ_TTL}},
        repr(out["nottl"]),
    )


# selftest_delete_refused on the typescript host. A delete step used to reach
# the write fallback as an empty `content`, so it wrote a zero-byte file.
DELETE_PROBE = (
    "Promise.all([import('./runners/typescript/harness.ts'),\n"
    "  import('./runners/typescript/adapters/index.ts')])"
    ".then(async ([h, a]) => {\n"
    "  const t = { id: 't', hosts: [],\n"
    "    mounts: [{ path: '/data', vfs: 'disk' }] }\n"
    "  const read = { policy: 'bounded', ttl: 45 }\n"
    "  const o = await a.openConsistency(t, read, {}, 'unconditional')\n"
    "  if (o === null) {\n"
    "    const out = { refused: 'no shadow', absent: false }\n"
    "    console.log(JSON.stringify(out))\n"
    "    return\n"
    "  }\n"
    "  let refused = ''\n"
    "  try {\n"
    "    await h.runScenario(o.ws, o.mutate, o.remove, o.mutateLine,\n"
    "      [{ mutate: { path: '/data/x.txt', delete: true } }])\n"
    "  } catch (e) { refused = String(e.message) }\n"
    "  let absent = true\n"
    "  try { await o.mutateLine('test ! -e /data/x.txt') }\n"
    "  catch { absent = false }\n"
    "  await o.cleanup()\n"
    "  console.log(JSON.stringify({ refused, absent }))\n"
    "})\n"
)


def selftest_delete_refused_typescript() -> None:
    """selftest_delete_refused's claims on the typescript host."""
    proc = subprocess.run(
        [str(TSX), "--eval", DELETE_PROBE],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    try:
        out = json.loads(proc.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as exc:
        check(
            "consistency (ts): the delete probe ran",
            False,
            f"{exc}: {proc.stdout[-200:]} {proc.stderr[-400:]}",
        )
        return
    check(
        "consistency (ts): a delete with no delete mutator is refused",
        "t: no delete mutator" in out["refused"]
        and "/data/x.txt" in out["refused"],
        repr(out["refused"]),
    )
    check(
        "consistency (ts): a refused delete writes nothing",
        out["absent"] is True,
        "the shadow has /data/x.txt",
    )


DELETE_FLAG_PROBE = (
    "import('./runners/typescript/harness.ts').then(async (h) => {\n"
    "  const calls = []\n"
    "  const dec = new TextDecoder()\n"
    "  await h.runScenario(null,\n"
    "    async (p, c) => { calls.push(['write', p, dec.decode(c)]) },\n"
    "    async (p) => { calls.push(['remove', p]) },\n"
    "    async (l) => { calls.push(['line', l]) },\n"
    f"    {json.dumps(DELETE_FLAG_STEPS)})\n"
    "  const errors = []\n"
    "  const stray = []\n"
    f"  for (const spec of {json.dumps(MALFORMED_STEPS)}) {{\n"
    "    try {\n"
    "      await h.runScenario(null, async () => { stray.push('write') },\n"
    "        async () => { stray.push('remove') }, async () => {},\n"
    "        [{ mutate: spec }])\n"
    "      errors.push(null)\n"
    "    } catch (err) { errors.push(err.message) }\n"
    "  }\n"
    "  console.log(JSON.stringify(calls))\n"
    "  console.log(JSON.stringify([errors, stray]))\n"
    "})\n"
)


def selftest_delete_flag_typescript() -> None:
    """selftest_delete_flag's claim on the typescript host."""
    proc = subprocess.run(
        [str(TSX), "--eval", DELETE_FLAG_PROBE],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    try:
        calls, (errors, stray) = (
            json.loads(line) for line in proc.stdout.strip().splitlines()[-2:]
        )
    except (ValueError, json.JSONDecodeError) as exc:
        check(
            "consistency (ts): the delete-flag probe ran",
            False,
            f"{exc}: {proc.stdout[-200:]} {proc.stderr[-400:]}",
        )
        return
    check(
        "consistency (ts): only delete: true removes, false writes",
        calls == DELETE_FLAG_CALLS,
        repr(calls),
    )
    check(
        "consistency (ts): a mutate step without content or a boolean "
        "delete is refused",
        (errors, stray) == (MALFORMED_ERRORS, []),
        repr((errors, stray)),
    )


def typescript_inventories(
    suite: str | None, targets: list[str], slices: tuple[str, ...]
) -> dict:
    """Load the corpus once for the requested TypeScript slice plans.

    Args:
        suite (str | None): selection before slicing.
        targets (list[str]): targets to inventory.
        slices (tuple[str, ...]): slice specs to evaluate, starting with 1/1.
    """
    script = """
        const h = await import('./runners/typescript/harness.ts')
        const s = await import('./runners/typescript/suite_slice.ts')
        const [suite, targets, slices] = JSON.parse(process.env.PLAN)
        const root = h.integRoot()
        const all = h.loadCases(root)
        const cases = suite ? h.selectSuite(root, all, suite) : all
        const plans = {}
        for (const part of slices) {
            const selected = s.selectSlice(root, cases, ...s.parseSlice(part))
            const rows = targets.map(t => [t, s.caseIds(selected, t)])
            plans[part] = Object.fromEntries(rows)
        }
        console.log(JSON.stringify(plans))
    """
    return json.loads(
        subprocess.check_output(
            [str(TSX), "--eval", f"(async () => {{ {script} }})()"],
            cwd=ROOT,
            env={
                **os.environ,
                "PLAN": json.dumps([suite, targets, list(slices)]),
            },
        )
    )


def flag_values(tokens: list[str], flag: str) -> list[str]:
    """Return every value immediately following `flag` in tokenized argv.

    Args:
        tokens (list[str]): whitespace-split command tokens.
        flag (str): CLI flag name to match.
    """
    return [tokens[i + 1] for i, tok in enumerate(tokens[:-1]) if tok == flag]


def selftest_slices() -> None:
    """Compare both runners with the corpus before any service opens."""
    workflow = ROOT.parent / ".github/workflows/test_integ.yml"
    jobs = yaml.safe_load(workflow.read_text())["jobs"]
    for job, command_counts in [
        (
            "integ-ts",
            [
                (
                    "--target nextcloud ",
                    "--target nextcloud --suite nextcloud --strict",
                    1,
                ),
                ("office_conformance.ts", "office_conformance.ts", 1),
                ("pdf_conformance.ts", "pdf_conformance.ts", 1),
            ],
        ),
        (
            "integ-data",
            [
                (
                    "--slice 1/2",
                    "--target nextcloud --suite nextcloud --slice 1/2 --strict",
                    1,
                ),
                (
                    "--slice 2/2",
                    "--target nextcloud --suite nextcloud --slice 2/2 --strict",
                    1,
                ),
            ],
        ),
    ]:
        battery = jobs[job]
        matrix = battery.get("strategy", {}).get("matrix")
        slice_env = battery.get("env", {}).get("BATTERY_SLICE")
        check(
            f"{job}: expected matrix and required by integ-gate",
            job in jobs["gate"]["needs"]
            and (matrix, slice_env) == (None, None),
        )
        for match, command, count in command_counts:
            steps = [
                step
                for step in battery["steps"]
                if match in step.get("run", "")
            ]
            check(
                f"{job}: {command} runs unconditionally",
                len(steps) == count
                and all(
                    "if" not in step
                    and command in step["run"]
                    and (job != "integ-ts" or "--slice" not in step["run"])
                    for step in steps
                ),
            )

    tidb_job = jobs["integ-tidb-filesystem"]
    tidb_steps = tidb_job["steps"]
    tidb_batteries = {
        index: step
        for index, step in enumerate(tidb_steps)
        if "--target tidb-filesystem " in step.get("run", "")
    }
    tidb_run = "\n".join(step["run"] for step in tidb_batteries.values())
    gate_run = "\n".join(step.get("run", "") for step in jobs["gate"]["steps"])
    check(
        "integ-tidb-filesystem: one required job runs both full batteries",
        "integ-tidb-filesystem" in jobs["gate"]["needs"]
        and 'test "$INTEG_TIDB_RESULT" = success' in gate_run
        and "strategy" not in tidb_job
        and "BATTERY_SLICE" not in tidb_job["env"]
        and tidb_run.count("--target tidb-filesystem ") == 2
        and "--slice" not in tidb_run
        and "--suite" not in tidb_run
        and all(
            "if" not in step
            and step.get("env")
            == {
                "TIDB_FILESYSTEM_HOST": "http://127.0.0.1:5120",
                "TIDB_FILESYSTEM_TOKEN": "drive9-integ-token",
            }
            for step in tidb_batteries.values()
        )
        and all(
            f"{runner} --target tidb-filesystem --strict" in tidb_run
            for runner in (
                "integ/runners/python/main.py",
                "runners/typescript/main.ts",
            )
        ),
    )
    simulator_index = next(
        (
            index
            for index, step in enumerate(tidb_steps)
            if step.get("working-directory") == "world/typescript"
            and "src/cli.ts serve drive9 " in step.get("run", "")
            and "--port 5120 --fixture-root ../../integ/fixtures"
            in step["run"]
            and "if" not in step
        ),
        -1,
    )
    real_index = next(
        (
            index
            for index, step in enumerate(tidb_steps)
            if 'echo "REAL_DRIVE9_TOKEN=$token" >> "$GITHUB_ENV"'
            in step.get("run", "")
            and "if" not in step
        ),
        -1,
    )
    check(
        "integ-tidb-filesystem: setup, simulator, batteries, then real provisioning",
        len(tidb_steps) >= 2
        and tidb_steps[0].get("uses", "").startswith("actions/checkout@")
        and tidb_steps[1].get("uses")
        == "./.github/actions/integ-battery-setup"
        and "if" not in tidb_steps[1]
        and 1 < simulator_index < min(tidb_batteries, default=-1)
        and max(tidb_batteries, default=-1) < real_index,
    )
    check(
        "integ-tidb-filesystem: both wire conformance checks use the real server",
        tidb_job["env"].get("REAL_DRIVE9_URL") == "http://127.0.0.1:9009"
        and any(
            index > real_index
            and "if" not in step
            and step.get("env")
            == {
                "TIDB_FILESYSTEM_HOST": "${{ env.REAL_DRIVE9_URL }}",
                "TIDB_FILESYSTEM_TOKEN": "${{ env.REAL_DRIVE9_TOKEN }}",
            }
            and step.get("run", "").splitlines()
            == [
                "./python/.venv/bin/python integ/tidb_filesystem_conformance.py",
                "pnpm -C integ run tidb-filesystem:conformance",
            ]
            for index, step in enumerate(tidb_steps)
        ),
    )
    check(
        "integ-facets: runs the Drive9 simulator selftest",
        any(
            "if" not in step
            and step.get("working-directory") == "world/typescript"
            and step.get("run")
            == "pnpm run selftest drive9 --fixture-root ../../integ/fixtures"
            for step in jobs["integ-facets"]["steps"]
        ),
    )
    for host in ["py", "ts"]:
        check(
            f"integ-tidb-filesystem: collect the {host} battery unless cancelled",
            any(
                step.get("run")
                == f"integ/scripts/background.sh wait tidb-filesystem-{host}"
                and step.get("if") == "${{ !cancelled() }}"
                for step in tidb_steps
            ),
        )

    shared_shard_counts = {"integ-shared-py": 5, "integ-shared-ts": 4}
    expected_shared_legs = [
        f"{job} ({shard})"
        for job, count in shared_shard_counts.items()
        for shard in range(count)
    ]
    expected_integ_legs = [
        "integ-ts",
        "integ-data",
        "integ-tidb-filesystem",
        *[f"integ-runtime ({leg})" for leg in "abcdefghij"],
        "integ-sandboxes",
    ]
    check(
        "test_integ.yml: integ-gate checks every selected job in its inventory",
        "actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs"
        in gate_run
        and all(f'"{leg}"' in gate_run for leg in expected_integ_legs)
        and re.findall(r'"(integ-shared-(?:py|ts) \(\d+\))"', gate_run)
        == expected_shared_legs,
    )

    shared_full_wf = yaml.safe_load(
        (ROOT.parent / ".github/workflows/test_shared_full.yml").read_text()
    )["jobs"]
    sf_job = shared_full_wf["shared-full"]
    sf_steps = [
        step
        for step in sf_job["steps"]
        if "--slice $BATTERY_SLICE" in step.get("run", "")
    ]
    sf_uploads = [
        step["with"]["name"]
        for step in sf_job["steps"]
        if step.get("uses", "").startswith("actions/upload-artifact")
    ]
    check(
        "test_shared_full.yml: slices full mode unconditionally and gates parity",
        sf_job["strategy"]["matrix"]["slice"]
        == "${{ fromJSON(inputs.focused && '[1]' || '[1, 2]') }}"
        and sf_job["env"]["BATTERY_SLICE"]
        == "${{ matrix.slice }}/${{ inputs.focused && '1' || '2' }}"
        and len(sf_steps) == 1
        and "if" not in sf_steps[0]
        and sf_steps[0]["run"].count("--slice $BATTERY_SLICE") == 2
        and len(sf_uploads) == 2
        and all("${{ matrix.slice }}" in name for name in sf_uploads)
        and "shared-full" in shared_full_wf["shared-full-parity"]["needs"]
        and set(shared_full_wf["shared-full-gate"]["needs"])
        == {"shared-full", "shared-full-parity"},
    )

    nc_full_wf = yaml.safe_load(
        (ROOT.parent / ".github/workflows/test_nextcloud_full.yml").read_text()
    )["jobs"]
    nc_job = nc_full_wf["nextcloud"]
    nc_env = nc_job["env"]
    python_url = nc_env["NEXTCLOUD_PYTHON_URL"]
    typescript_url = nc_env["NEXTCLOUD_TYPESCRIPT_URL"]
    nc_steps = nc_job["steps"]
    launches = [
        step
        for step in nc_steps
        if "--target nextcloud --strict" in step.get("run", "")
    ]
    check(
        "test_nextcloud_full.yml: isolated simulators for both hosts",
        "services" not in nc_job
        and "strategy" not in nc_job
        and python_url == "http://127.0.0.1:5119/remote.php/dav/files/admin/"
        and typescript_url
        == "http://127.0.0.1:5120/remote.php/dav/files/admin/"
        and any(
            "if" not in step
            and step.get("working-directory") == "world/typescript"
            and "for port in 5119 5120" in step.get("run", "")
            and 'serve nextcloud --port "$port"' in step.get("run", "")
            for step in nc_steps
        ),
    )
    background = "integ/scripts/background.sh"
    check(
        "test_nextcloud_full.yml: starts both full batteries and waits for each",
        len(launches) == 1
        and "if" not in launches[0]
        and "--suite" not in launches[0]["run"]
        and "--slice" not in launches[0]["run"]
        and all(
            f"{background} start {host}" in launches[0]["run"]
            and any(
                step.get("run") == f"{background} wait {host}"
                and step.get("if") == "${{ !cancelled() }}"
                for step in nc_steps
            )
            for host in ("python", "typescript")
        ),
    )

    conformance = nc_full_wf["nextcloud-conformance"]
    conformance_steps = [
        step for step in conformance["steps"] if "if" not in step
    ]
    check(
        "test_nextcloud_full.yml: tunes live Nextcloud and checks wire conformance",
        "nextcloud:30-apache" in conformance["services"]["nextcloud"]["image"]
        and conformance["env"]["NEXTCLOUD_URL"]
        == "http://localhost:8080/remote.php/dav/files/admin/"
        and nc_job["timeout-minutes"] == 30
        and conformance["timeout-minutes"] == 30
        and any(
            step.get("uses") == "./.github/actions/nextcloud-tune"
            for step in conformance_steps
        )
        and all(
            any(command in step.get("run", "") for step in conformance_steps)
            for command in ("selftest nextcloud", "nextcloud:conformance")
        ),
    )

    nc_gate = nc_full_wf["nextcloud-full-gate"]
    nc_gate_step = nc_gate["steps"][0]
    nc_gate_run = nc_gate_step["run"]
    check(
        "test_nextcloud_full.yml: requires both jobs to complete successfully",
        nc_gate.get("if") == "${{ always() }}"
        and set(nc_gate["needs"]) == {"nextcloud", "nextcloud-conformance"}
        and nc_gate.get("permissions", {}).get("actions") == "read"
        and nc_gate_step["env"]["BATTERY_RESULT"]
        == "${{ needs.nextcloud.result }}"
        and nc_gate_step["env"]["CONFORMANCE_RESULT"]
        == "${{ needs.nextcloud-conformance.result }}"
        and all(
            f'test "${variable}" = success' in nc_gate_run
            for variable in ("BATTERY_RESULT", "CONFORMANCE_RESULT")
        )
        and "actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs"
        in nc_gate_run
        and r"completed\tsuccess" in nc_gate_run
        and all(
            f'"{job}"' in nc_gate_run
            for job in ("Nextcloud full", "Nextcloud conformance")
        ),
    )

    if len(launches) == 1:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / background
            script.parent.mkdir(parents=True)
            script.write_bytes((ROOT.parent / background).read_bytes())
            script.chmod(0o755)
            expected = {
                "python": (
                    "./python/.venv/bin/python",
                    python_url,
                    "integ/runners/python/main.py --target nextcloud --strict",
                ),
                "typescript": (
                    str(root / "bin" / "pnpm"),
                    typescript_url,
                    "exec tsx --v8-flag runners/typescript/main.ts "
                    "--target nextcloud --strict",
                ),
            }
            for host, (command, _, _) in expected.items():
                exe = root / command
                exe.parent.mkdir(parents=True)
                exe.write_text(
                    f'#!/bin/sh\nprintf "%s|%s|%s\\n" "$0" "$NEXTCLOUD_URL" "$*" '
                    f'> "$RUNNER_TEMP/{host}.log"\n'
                )
                exe.chmod(0o755)
            env = {
                **os.environ,
                **nc_env,
                "PATH": f"{root / 'bin'}:{os.environ.get('PATH', '')}",
                "RUNNER_TEMP": str(root / "tmp"),
                "TSX_V8_FLAGS": "--v8-flag",
            }
            launch = subprocess.run(
                ["bash", "-eo", "pipefail", "-c", launches[0]["run"]],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            check(
                "test_nextcloud_full.yml: launches both background workers",
                launch.returncode == 0,
                launch.stdout + launch.stderr,
            )
            for host, invocation in expected.items():
                wait = subprocess.run(
                    [background, "wait", host],
                    cwd=root,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=15,
                    check=False,
                )
                log = root / "tmp" / f"{host}.log"
                actual = log.read_text() if log.is_file() else ""
                check(
                    f"test_nextcloud_full.yml: dispatches {host} to its simulator",
                    wait.returncode == 0
                    and actual == "|".join(invocation) + "\n",
                    repr((wait.returncode, wait.stdout, wait.stderr, actual)),
                )

    shared = set().union(*shard.SLICED_TARGETS.values())
    parity = jobs["integ-shared-parity"]
    parity_tokens = parity["steps"][-1]["run"].split()
    parity_facets = flag_values(parity_tokens, "--require-facet")
    parity_allow = flag_values(parity_tokens, "--allow-skip")
    parity_skip = flag_values(parity_tokens, "--skip-targets")
    check(
        "shared parity requires all scheduled shard facets",
        parity_facets == ["core", "http"]
        and len(parity_allow) == 1
        and len(parity_skip) == 1
        and "integ-shared-parity" in jobs["gate"]["needs"],
    )
    for name, count in shared_shard_counts.items():
        job = jobs[name]
        shard_step = next(
            (
                step["run"]
                for step in job["steps"]
                if "runners/tools/shard.py" in step.get("run", "")
            ),
            "",
        )
        shard_tokens = shard_step.split()
        check(
            f"{name}: {count} shards feed parity with matching scope",
            name in parity["needs"]
            and name in jobs["gate"]["needs"]
            and job["strategy"]["matrix"]["shard"] == list(range(count))
            and "--slice-targets" in shard_tokens
            and flag_values(shard_tokens, "--facet") == parity_facets
            and flag_values(shard_tokens, "--allow-skip") == parity_allow
            and flag_values(shard_tokens, "--skip-targets") == parity_skip,
        )
    groups = json.loads((ROOT / "ci/scenario_groups.json").read_text())
    cases = harness.load_cases(ROOT)
    sources = {Path(c["_source"]).as_posix() for c in cases}
    owner: dict[str, str] = {}
    for group, selectors in groups.items():
        for selector in selectors:
            matches = {
                s
                for s in sources
                if s == selector
                or selector.endswith("/")
                and s.startswith(selector)
            }
            check(
                f"slice selector {selector} owns distinct sources",
                bool(matches) and not matches.intersection(owner),
            )
            owner.update(dict.fromkeys(matches, group))

    # The copy and move populate /data/sub/deep. The link and archive
    # change the listing that later cross-mount cases read.
    for chain in [
        (
            "unix/cp/",
            "unix/mv/",
            "unix/ln/",
            "unix/lnzip/",
            "unix/zip/",
            "unix/inv/",
            "crossmount/",
        ),
        ("unix/disp/", "bash/history/", "bash/bash/"),
        ("bash/source/", "bash/quoted/", "bash/shift/"),
        (
            "unix/head/",
            "unix/tail/",
            "unix/find/",
            "unix/ls/",
            "unix/diff/",
            "unix/du/",
            "unix/readfail/",
        ),
    ]:
        check(
            f"single group for {chain}",
            len({owner.get(s) for s in sources if s.startswith(chain)}) == 1,
        )

    for suite, targets, slice_count in [
        ("shared", sorted(shared | {"ram", "disk"}), 2),
        ("nextcloud", ["nextcloud"], 2),
        (None, sorted(harness.SHARED_TARGETS), 2),
        (None, ["nextcloud"], 3),
    ]:
        parts = (
            "1/1",
            *(f"{i}/{slice_count}" for i in range(1, slice_count + 1)),
        )
        selected = harness.select_suite(ROOT, cases, suite) if suite else cases
        python: dict[str, dict[str, list[str]]] = {}
        for part in parts:
            sliced = select_slice(ROOT, selected, *parse_slice(part))
            python[part] = {}
            for target in targets:
                plain, isolated = runner_main.target_cases(sliced, target)
                python[part][target] = [c["id"] for c in plain + isolated]
        typescript = typescript_inventories(suite, targets, parts)
        check(
            f"slice {suite} (N={slice_count}): "
            "both hosts agree on order and membership",
            python == typescript,
        )
        for host, inventories in [
            ("python", python),
            ("typescript", typescript),
        ]:
            for target in targets:
                whole = inventories["1/1"][target]
                slices = [
                    inventories[f"{i}/{slice_count}"][target]
                    for i in range(1, slice_count + 1)
                ]
                expected = {
                    c["id"]: owner.get(Path(c["_source"]).as_posix(), "")
                    for c in selected
                    if target in c["targets"]
                }
                counts = " + ".join(str(len(s)) for s in slices)
                label = (
                    f"{host} {target} ({suite or 'full'}, N={slice_count}): "
                    f"{counts} of {len(whole)}"
                )
                union = set().union(*slices)
                check(
                    f"{label} exact inventory",
                    all(slices)
                    and set(whole) == union == expected.keys()
                    and len(whole)
                    == len(union)
                    == sum(len(s) for s in slices),
                    f"missing {sorted(expected.keys() - union)[:5]}, "
                    f"extra {sorted(union - expected.keys())[:5]}",
                )
                for index, part_ids in enumerate(slices, start=1):
                    members = {expected[key] for key in part_ids}
                    check(
                        f"{label} slice {index} has intact ordered groups",
                        part_ids
                        == [key for key in whole if expected[key] in members],
                    )
                if "history_last_two" in whole:
                    history = next(
                        s for s in slices if "history_last_two" in s
                    )
                    check(
                        f"{label} full history before history_last_two",
                        history.index("history_last_two") >= 500,
                    )


def selftest_typescript_gates(require: bool) -> None:
    """The same two exits on the typescript host, so the gate is symmetric.

    A silent skip here would be the very thing this file exists to catch —
    a check that reports success having run nothing — so CI passes
    --require-ts and a missing tsx is a failure rather than a skip.

    Args:
        require (bool): whether an absent tsx fails instead of skipping.
    """
    if not TSX.is_file():
        if require:
            check(
                "typescript gates ran",
                False,
                f"--require-ts given but {TSX} is missing",
            )
            return
        print(
            "skip typescript gates: no tsx (run pnpm install from typescript/)"
        )
        return
    selftest_slices()
    # Prove the runner starts before reading exit codes as verdicts: an
    # unbuilt mirage package dies on import with a non-zero code, which
    # would make the strict assertion below pass for the wrong reason. An
    # unknown facet exits 2 without running any case, so it costs nothing.
    code, err = run_typescript(["--facet", "__selftest_no_such_facet__"], {})
    check(
        "typescript runner starts (packages built)",
        code == 2,
        f"exit {code}: {err}",
    )

    blanked = {"TRELLO_URL": ""}
    code, err = run_typescript(["--target", "trello", "--strict"], blanked)
    check(
        "strict (ts): a skipped target exits non-zero",
        code != 0,
        f"exit {code}: {err}",
    )
    code, err = run_typescript(["--target", "trello"], blanked)
    check(
        "permissive (ts): the same run still exits 0",
        code == 0,
        f"exit {code}: {err}",
    )
    selftest_case_target_defaults(typescript=True)
    selftest_request_budget(typescript=True)
    selftest_nextcloud_suite(typescript=True)
    selftest_shared_suite(typescript=True)
    selftest_run_ids()
    selftest_plan_run()
    selftest_no_shadow_fails()
    selftest_mount_read_typescript()
    selftest_delete_refused_typescript()
    selftest_delete_flag_typescript()

    code, err = run_typescript(["--target", "ram", "--target-jobs=0"], {})
    check("--target-jobs=0 is refused (ts)", code == 2, f"exit {code}: {err}")

    code, err = run_typescript(["--target", "ram", "--target-jobs"], {})
    check(
        "--target-jobs with no value is refused (ts)",
        code == 2,
        f"exit {code}: {err}",
    )

    # The pool's two claims on this host too. The equivalence needs stdout,
    # which run_typescript drops in favour of stderr, so it spawns its own.
    code, err = run_typescript(["--target", "ram", "--target-jobs", "0"], {})
    check(
        "--target-jobs below one is refused (ts)",
        code == 2,
        f"exit {code}: {err}",
    )
    selftest_batch_failure(
        "typescript", [str(TSX), "runners/typescript/main.ts"]
    )
    serial = ts_stdout(["--facet", "argerr", "--strict"])
    pooled = ts_stdout(["--facet", "argerr", "--strict", "--target-jobs", "4"])
    check(
        "pool (ts): a concurrent run prints what the serial run printed",
        serial == pooled and serial != "",
        f"{len(serial)} vs {len(pooled)} chars",
    )


def selftest_short_batches() -> None:
    """Only adjacent, measured, independent targets can share a process."""
    manifest = {
        "services": {"one-world": {"shared": True}},
        "targets": [
            {"id": "long"},
            *({"id": name} for name in "abcdef"),
            {"id": "alone", "exclusive": True},
            {"id": "permissions", "non_root": True},
            {"id": "flags", "node_flags": ["--expose-gc"]},
            {"id": "shared", "service": "one-world"},
            {"id": "new"},
        ],
    }
    measured = {t["id"]: 10 for t in manifest["targets"] if t["id"] != "new"}
    measured.update(long=21, a=20)
    items = [shard.WorkItem((name,), measured[name]) for name in "abcdef"]
    batches = shard.batch_short_targets(manifest, items, measured)
    check(
        "shard: bound short batches and sum their weights",
        batches
        == [
            shard.WorkItem(tuple("abcd"), 50),
            shard.WorkItem(tuple("ef"), 20),
        ],
        repr(batches),
    )
    for names in (
        ["long"],
        ["alone"],
        ["permissions"],
        ["flags"],
        ["shared"],
        ["new"],
        ["c", "d"],
    ):
        items = [
            shard.WorkItem(("a",), 20),
            shard.WorkItem(tuple(names), measured.get(names[0], 1)),
            shard.WorkItem(("b",), 10),
        ]
        check(
            f"shard: leave {' '.join(names)} in its own process",
            shard.batch_short_targets(manifest, items, measured) == items,
        )
    slices = [
        shard.WorkItem(("a",), 10, "1/2"),
        shard.WorkItem(("a",), 10, "2/2"),
    ]
    check(
        "shard: slices each get their own runner process",
        shard.batch_short_targets(manifest, slices, measured) == slices,
    )
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        probe = [
            sys.executable,
            "-c",
            "import json, sys; from pathlib import Path; "
            "Path(sys.argv[-1]).write_text(json.dumps(sys.argv[1:-1])); "
            "sys.exit(1)",
            "--strict",
        ]
        batch = shard.WorkItem(("a", "b"), 30)
        item, code, _, _ = shard.run_item(batch, probe, root, root)
        emit = root / "a.json"
        check(
            "shard: a batch forwards every target, one emit and a failing exit",
            item == batch
            and code == 1
            and emit.is_file()
            and json.loads(emit.read_text())
            == ["--strict", "--target", "a", "--target", "b", "--emit"],
            repr((item, code)),
        )
        logs = [shard.run_item(item, probe, root, root)[3] for item in slices]
        emits = [
            json.loads((root / f"a.slice-{index}-of-2.json").read_text())
            for index in (1, 2)
        ]
        check(
            "shard: slices keep distinct emits and logs when artifacts merge",
            emits
            == [
                [
                    "--strict",
                    "--target",
                    "a",
                    "--slice",
                    f"{index}/2",
                    "--emit",
                ]
                for index in (1, 2)
            ]
            and len(set(logs)) == len(slices),
            repr((emits, logs)),
        )


def selftest_shard() -> None:
    """The shard jobs run every target of their facets once, and nothing
    else: a facet that puts no target into the split, a target the host
    cannot run, or a service another job provisions must not ride it."""
    selftest_short_batches()
    items = [
        shard.WorkItem((str(i),), weight)
        for i, weight in enumerate([9, 6, 4, 6, 6, 4, 1, 10, 8, 7, 6, 3])
    ]
    parts = shard.split(items, 3, 2)
    check(
        "shard: worker-aware placement avoids a fourteen-second tail",
        max(shard.parallel_seconds(part, 2) for part in parts) == 12,
        repr(parts),
    )
    items = [
        shard.WorkItem((str(i),), weight)
        for i, weight in enumerate([2, 3, 3, 2, 4, 9, 8, 9, 4, 8, 6, 8])
    ]
    parts = shard.split(items, 3, 2, {"0", "1", "2", "3", "4"})
    check(
        "shard: retain the weight split when worker placement makes it slower",
        max(shard.parallel_seconds(part, 2) for part in parts) == 12,
        repr(parts),
    )
    check(
        "shard: finish time honors the worker count and an empty shard",
        [
            shard.parallel_seconds(
                [
                    shard.WorkItem((i,), w)
                    for i, w in zip("abc", (9, 6, 4), strict=True)
                ],
                p,
            )
            for p in (1, 2, 4)
        ]
        == [19, 10, 9]
        and shard.parallel_seconds([], 4) == 0,
        "unexpected worker-pool finish time",
    )
    manifest = json.loads((ROOT / "targets.json").read_text())
    counts = shard.case_counts(ROOT)
    by_id = {target["id"]: target for target in manifest["targets"]}
    skip = {"nextcloud", "notion"}
    ci_skip = {
        "chroma",
        "lancedb",
        "nextcloud",
        "notion",
        "postgres",
        "qdrant",
        "tidb_filesystem",
    }
    for host in ("python", "typescript"):
        seconds = shard.target_seconds(shard.SECONDS, host)
        items = shard.work_items(
            manifest, ["core", "http"], host, skip, counts, seconds
        )
        ran = [target_id for item in items for target_id in item.ids]
        want = sorted(
            target["id"]
            for target in manifest["targets"]
            if target.get("facet", "core") in ("core", "http")
            and shard.runs_on(target, host)
            and target.get("service") not in skip
        )
        check(
            f"shard ({host}): the split holds each eligible target once",
            sorted(ran) == want,
            f"{sorted(set(ran) ^ set(want))}",
        )
        shared = shard.launched(
            manifest, json.loads(shard.FAKES.read_text()), host
        )
        for procs in (1, 4):
            for shards in (2, 3):
                for fakes in (None, shared):
                    parts = shard.split(items, shards, procs, fakes)
                    label = f"{shards} shards, {procs} workers" + (
                        "" if fakes is None else ", fakes first"
                    )
                    spread = [
                        target_id
                        for part in parts
                        for item in part
                        for target_id in item.ids
                    ]
                    check(
                        f"shard ({host}): {label} partition the split",
                        sorted(spread) == sorted(ran),
                        f"{len(spread)} vs {len(ran)}",
                    )
                    check(
                        f"shard ({host}): {label}, each shard gets a target",
                        all(parts),
                        f"{[len(part) for part in parts]}",
                    )
                    check(
                        f"shard ({host}): {label}, each shard runs largest first",
                        all(
                            [item.seconds for item in part]
                            == sorted(
                                (item.seconds for item in part), reverse=True
                            )
                            for part in parts
                        ),
                        f"{[[item.seconds for item in part] for part in parts]}",
                    )
        check(
            f"shard ({host}): the launcher serves box and sharepoint, not s3",
            {"box", "sharepoint"} <= shared and not {"ram", "s3"} & shared,
            f"{sorted(shared)}",
        )
        check(
            f"shard ({host}): a renamed instance answers for the fake it builds",
            "github"
            in shard.launched(manifest, {"gh-cli": {"sim": "github"}}, host),
            "github missing",
        )
        check(
            f"shard ({host}): a renamed token answers for no other service",
            "github"
            not in shard.launched(
                manifest,
                {"github": {"token": "GITHUB_EVENTS_URL"}},
                host,
            ),
            "github still launched",
        )
        fake_load = [
            sum(item.seconds for item in part if shared.intersection(item.ids))
            for part in shard.split(items, 3, 4, shared)
        ]
        heaviest = max(
            item.seconds for item in items if shared.intersection(item.ids)
        )
        check(
            f"shard ({host}): launcher load spreads within one target",
            max(fake_load) - min(fake_load) <= heaviest,
            f"{fake_load} vs {heaviest}",
        )
        check(
            f"shard ({host}): no skipped service and no foreign host",
            all(
                by_id[target_id].get("service") not in skip
                and shard.runs_on(by_id[target_id], host)
                for target_id in ran
            ),
            f"{ran}",
        )
        check(
            f"shard ({host}): core and http both put work in the split",
            shard.idle_facets(manifest, ["core", "http"], items) == [],
            f"{shard.idle_facets(manifest, ['core', 'http'], items)}",
        )
        check(
            f"shard ({host}): a misspelled facet is reported idle",
            shard.idle_facets(manifest, ["core", "htpp"], items) == ["htpp"],
            f"{shard.idle_facets(manifest, ['core', 'htpp'], items)}",
        )
        check(
            f"shard ({host}): the seconds table names only targets it splits",
            set(seconds) <= set(want),
            f"{sorted(set(seconds) - set(want))}",
        )
        check(
            f"shard ({host}): a measured target weighs its seconds",
            all(
                item.seconds == seconds[item.ids[0]]
                for item in items
                if len(item.ids) == 1 and item.ids[0] in seconds
            ),
            repr([item for item in items if item.ids[0] in seconds][:3]),
        )
        unmeasured = shard.work_items(
            manifest, ["core", "http"], host, skip, counts, {}
        )
        check(
            f"shard ({host}): with no seconds a target weighs its cases",
            all(
                item.seconds == sum(counts[i] for i in item.ids)
                for item in unmeasured
            ),
            f"{unmeasured[:3]}",
        )
        left = shard.work_items(
            manifest,
            ["core", "http"],
            host,
            skip,
            counts,
            seconds,
            frozenset(harness.SHARED_TARGETS),
        )
        check(
            f"shard ({host}): a skipped target leaves the split, no other",
            sorted(i for item in left for i in item.ids)
            == sorted(set(ran) - harness.SHARED_TARGETS),
            f"{sorted({i for item in left for i in item.ids} ^ set(ran))}",
        )
        for scope, selected in (("focused", items), ("full", left)):
            parts = shard.split(
                selected, 3 if host == "python" else 2, 4, shared
            )
            for index, part in enumerate(parts):
                batches = shard.batch_short_targets(manifest, part, seconds)
                check(
                    f"shard ({host}, {scope}, {index}): batches preserve target order",
                    [i for item in batches for i in item.ids]
                    == [i for item in part for i in item.ids],
                    repr(batches),
                )
        sliced = shard.work_items(
            manifest,
            ["core", "http"],
            host,
            ci_skip,
            counts,
            seconds,
            frozenset(harness.SHARED_TARGETS),
            shard.SLICED_TARGETS[host],
        )
        parts = shard.split(sliced, 5, 4, shared)
        batched = [
            item
            for part in parts
            for item in shard.batch_short_targets(manifest, part, seconds)
        ]
        check(
            f"shard ({host}): all scheduled slices survive batching",
            sorted(
                (target, item.case_slice)
                for item in batched
                for target in item.ids
            )
            == sorted(
                (target, item.case_slice)
                for item in sliced
                for target in item.ids
            )
            and len({item.filename for item in batched}) == len(batched),
        )
        for target_id in sorted(shard.SLICED_TARGETS[host]):
            slices_by_shard = [
                [item for item in part if target_id in item.ids]
                for part in parts
            ]
            slices = [item for part in slices_by_shard for item in part]
            check(
                f"shard ({host}): {target_id} halves run on separate shards",
                all(len(part) <= 1 for part in slices_by_shard)
                and [item.ids for item in slices]
                == [(target_id,), (target_id,)]
                and {item.case_slice for item in slices} == {"1/2", "2/2"}
                and sum(item.seconds for item in slices) == seconds[target_id],
                repr(slices_by_shard),
            )
    check(
        "shard: a browser-only target is not split onto the python host",
        "opfs"
        not in [
            target_id
            for item in shard.work_items(
                manifest, ["core"], "python", set(), counts, {}
            )
            for target_id in item.ids
        ],
        "opfs scheduled on python",
    )


def selftest_non_root_targets() -> None:
    """A root run skips permission fixtures before opening a workspace."""
    out = io.StringIO()
    err = io.StringIO()
    run = AsyncMock()
    with (
        tempfile.TemporaryDirectory() as tmp,
        patch.object(os, "geteuid", return_value=0),
        patch.object(
            sys,
            "argv",
            [
                str(MAIN),
                "--target",
                "disk-capacity-permissions",
                "--strict",
                "--emit",
                str(Path(tmp) / "py.json"),
            ],
        ),
        patch.object(runner_main, "run_target", run),
        contextlib.redirect_stdout(out),
        contextlib.redirect_stderr(err),
    ):
        asyncio.run(runner_main.main())
        rows = json.loads((Path(tmp) / "py.json").read_text())
    check(
        "non-root target (py): emits an explicit skip",
        rows == [{"target": "disk-capacity-permissions", "skip": "non_root"}],
        str(rows),
    )
    check(
        "non-root target (py): root skips without opening it",
        run.await_count == 0 and "requires a non-root user" in err.getvalue(),
        out.getvalue() + err.getvalue(),
    )
    for value in (1, "true", None):
        data = {"targets": [{"id": "bad", "non_root": value}]}
        check(
            f"non-root target (py): rejects {value!r}",
            *raises(lambda: harness.validate_targets(data), "non_root"),
        )
    if not TSX.is_file():
        return
    script = (
        "process.geteuid = () => 0; "
        "process.argv = ['node', 'main.ts', '--target', "
        "'disk-capacity-permissions', '--strict', '--emit', process.env.SKIP_EMIT]; "
        "import('./runners/typescript/main.ts')"
    )
    with tempfile.TemporaryDirectory() as tmp:
        emit = Path(tmp) / "ts.json"
        proc = subprocess.run(
            [str(TSX), "--eval", script],
            cwd=ROOT,
            capture_output=True,
            text=True,
            env={**os.environ, "SKIP_EMIT": str(emit)},
        )
        check(
            "non-root target (ts): emits an explicit skip",
            emit.is_file()
            and json.loads(emit.read_text())
            == [{"target": "disk-capacity-permissions", "skip": "non_root"}],
            proc.stdout + proc.stderr,
        )
    check(
        "non-root target (ts): root skips the permission fixture",
        proc.returncode == 0
        and "requires a non-root user" in proc.stderr
        and "0 passed" in proc.stdout,
        proc.stdout + proc.stderr,
    )
    script = (
        "import('./runners/typescript/harness.ts').then(m => { "
        "for (const value of [1, 'true', null]) { "
        "let caught = false; "
        "try { m.validateTargets([{ id: 'bad', non_root: value }]); } "
        "catch (e) { if (!String(e).includes('non_root')) throw e; caught = true; } "
        "if (!caught) throw new Error('non_root accepted ' + String(value)); "
        "} })"
    )
    proc = subprocess.run(
        [str(TSX), "--eval", script], cwd=ROOT, capture_output=True, text=True
    )
    check(
        "non-root target (ts): rejects invalid flags",
        proc.returncode == 0,
        proc.stderr,
    )


def parity_row(target: str, case_id: str) -> dict:
    return {
        "target": target,
        "id": case_id,
        "exit": 0,
        "stdout": "",
        "stderr": "",
        "check": None,
    }


def run_saved_parity(root: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            sys.executable,
            "-S",
            str(ROOT / "runners" / "parity.py"),
            "--from",
            str(root),
            *args,
        ],
        capture_output=True,
        text=True,
        check=False,
    )


def selftest_saved_skips() -> None:
    """Saved comparisons distinguish explicit skips from missing results."""
    target = "disk-capacity-permissions"
    skip = {"target": target, "skip": "non_root"}
    corpus = harness.load_cases(ROOT)
    disk = [
        parity_row(target, case["id"])
        for case in corpus
        if target in case["targets"]
    ]
    other = "ram-history"
    history = [
        parity_row(other, case["id"])
        for case in corpus
        if other in case["targets"]
    ]
    cases = [
        ("matching skips", [skip], [skip], 0),
        ("missing outputs", [], [], 2),
        ("missing host", [skip], [], 2),
        ("different reasons", [skip], [{**skip, "skip": "other"}], 1),
        ("skip versus cases", [skip], disk, 2),
        ("matching cases", disk, disk, 0),
        ("skips alongside cases", [skip, *history], [skip, *history], 0),
        ("one-sided skip alongside cases", [skip, *history], history, 1),
        ("missing target alongside cases", history, history, 2),
        ("skip alongside its own cases", [skip, *disk], [skip, *disk], 1),
        (
            "invalid target skip",
            [skip, {"target": other, "skip": "non_root"}],
            [skip, {"target": other, "skip": "non_root"}],
            1,
        ),
    ]
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for host in ("python", "typescript"):
            (root / host).mkdir()
        for name, py, ts, code in cases:
            (root / "python" / "emit.json").write_text(json.dumps(py))
            (root / "typescript" / "emit.json").write_text(json.dumps(ts))
            proc = run_saved_parity(
                root,
                target,
                *(
                    [other]
                    if any(r["target"] == other for r in py + ts)
                    else []
                ),
            )
            check(
                f"saved skips: {name}",
                proc.returncode == code,
                proc.stdout + proc.stderr,
            )


def selftest_saved_inventory() -> None:
    """Check the full or focused corpus across all saved shards."""
    focused_target = "box"
    required_target = "disk-capacity-permissions"
    skip = {"target": required_target, "skip": "non_root"}
    corpus = harness.load_cases(ROOT)
    focused = harness.select_suite(ROOT, corpus, "shared")
    expected = [
        parity_row(focused_target, case["id"])
        for case in focused
        if focused_target in case["targets"]
    ]
    selected_ids = {row["id"] for row in expected}
    outside_suite = next(
        case
        for case in corpus
        if focused_target in case["targets"] and case["id"] not in selected_ids
    )
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        paths = {}
        for host in ("python", "typescript"):
            for part in ("first", "second"):
                path = root / host / part / "emit.json"
                path.parent.mkdir(parents=True)
                paths[host, part] = path

        cases = [
            ("complete focused suite", expected, 0, []),
            (
                "same case missing on both hosts",
                expected[1:],
                1,
                [
                    f"MISSING [{host}, {focused_target}] {expected[0]['id']!r}"
                    for host in ("python", "typescript")
                ],
            ),
            (
                "case outside focused suite",
                [*expected, parity_row(focused_target, outside_suite["id"])],
                1,
                [
                    f"UNEXPECTED [{host}, {focused_target}] {outside_suite['id']!r}"
                    for host in ("python", "typescript")
                ],
            ),
        ]
        for name, rows, code, errors in cases:
            for host in ("python", "typescript"):
                paths[host, "first"].write_text(json.dumps([skip, *rows[::2]]))
                paths[host, "second"].write_text(json.dumps(rows[1::2]))
            proc = run_saved_parity(root, "--suite", "shared", required_target)
            check(
                f"saved inventory: {name}",
                proc.returncode == code
                and all(error in proc.stderr for error in errors),
                proc.stdout + proc.stderr,
            )

        py = paths["python", "first"]
        ts = paths["typescript", "first"]
        for host in ("python", "typescript"):
            paths[host, "second"].write_text("[]")
        py.write_text(json.dumps([skip, *expected]))
        ts.write_text(
            json.dumps(
                [skip, {**expected[0], "stdout": "different"}, *expected[1:]]
            )
        )
        options = ("--suite", "shared", "--require-target", focused_target)
        proc = run_saved_parity(root, *options, required_target)
        check(
            "saved inventory: require complete coverage without diffing output",
            proc.returncode == 0,
            proc.stdout + proc.stderr,
        )
        ts.write_text(json.dumps([skip]))
        proc = run_saved_parity(root, *options, required_target)
        check(
            "saved inventory: required target missing on one host",
            proc.returncode == 1
            and f"MISSING [typescript, {focused_target}] {expected[0]['id']!r}"
            in proc.stderr,
            proc.stdout + proc.stderr,
        )

        first = paths["typescript", "first"]
        second = paths["typescript", "second"]
        duplicate = expected[0]
        key = ("typescript", focused_target, duplicate["id"])
        for scope, other in (("within", first), ("across", second)):
            first.write_text(json.dumps([duplicate]))
            other.write_text(
                json.dumps(
                    [duplicate, duplicate] if other == first else [duplicate]
                )
            )
            proc = run_saved_parity(root, "--suite", "shared", required_target)
            check(
                f"saved inventory: duplicate {scope} files",
                proc.returncode == 2
                and repr(key) in proc.stderr
                and f"{first} row 1" in proc.stderr
                and f"{other} row {2 if other == first else 1}" in proc.stderr,
                proc.stdout + proc.stderr,
            )

        manifest = json.loads((ROOT / "targets.json").read_text())
        ci_allow = (
            "chroma,lancedb,nextcloud,notion,postgres,qdrant,tidb_filesystem"
        )
        ci_skip = (
            "sharepoint,sharepoint-prefix,onedrive,box,gdrive,gdrive-folder"
        )
        allow_set = set(ci_allow.split(","))
        skip_set = set(ci_skip.split(","))
        by_target: dict[str, list[dict]] = {}
        for case in focused:
            for target_id in case["targets"]:
                by_target.setdefault(target_id, []).append(
                    parity_row(target_id, case["id"])
                )
        scheduled_rows: dict[str, dict[str, list[dict]]] = {}
        for host in ("python", "typescript"):
            host_targets = {
                t["id"]
                for t in manifest["targets"]
                if t.get("facet", "core") in {"core", "http"}
                and shard.runs_on(t, host)
                and t.get("service") not in allow_set
                and t["id"] not in skip_set
            }
            scheduled_rows[host] = {
                target_id: (
                    [skip]
                    if target_id == required_target
                    else by_target[target_id]
                )
                for target_id in sorted(host_targets)
            }
        facet_args = (
            "--suite",
            "shared",
            "--require-facet",
            "core",
            "--require-facet",
            "http",
            "--allow-skip",
            ci_allow,
            "--skip-targets",
            ci_skip,
            "ram",
            required_target,
        )

        def write_scheduled(
            omit_py: set[str], omit_ts: set[str]
        ) -> subprocess.CompletedProcess:
            for host, omit in (("python", omit_py), ("typescript", omit_ts)):
                rows = [
                    row
                    for target_id, target_rows in scheduled_rows[host].items()
                    if target_id not in omit
                    for row in target_rows
                ]
                paths[host, "first"].write_text(json.dumps(rows))
                paths[host, "second"].write_text("[]")
            return run_saved_parity(root, *facet_args)

        proc = write_scheduled(set(), set())
        check(
            "saved inventory: complete scheduled facets pass",
            proc.returncode == 0,
            proc.stdout + proc.stderr,
        )
        proc = write_scheduled({"ast-grep-sql"}, set())
        check(
            "saved inventory: whole scheduled target missing on one host fails",
            proc.returncode == 1
            and "MISSING [python, ast-grep-sql]" in proc.stderr,
            proc.stdout + proc.stderr,
        )
        proc = write_scheduled({"ast-grep-sql"}, {"ast-grep-sql"})
        check(
            "saved inventory: whole scheduled target missing on both hosts fails",
            proc.returncode == 2
            and "no rows in" in proc.stderr
            and "ast-grep-sql" in proc.stderr,
            proc.stdout + proc.stderr,
        )
        proc = write_scheduled(set(), {"opfs"})
        check(
            "saved inventory: host-only scheduled target missing fails",
            proc.returncode == 2
            and "MISSING [typescript, opfs]" in proc.stderr
            and "opfs" in proc.stderr,
            proc.stdout + proc.stderr,
        )
        for label, bad_args in [
            ("unknown facet", ("--require-facet", "nosuch", "ram")),
            (
                "unknown allow-skip",
                (
                    "--require-facet",
                    "core",
                    "--allow-skip",
                    "nosuchsvc",
                    "ram",
                ),
            ),
            (
                "unknown skip-targets",
                (
                    "--require-facet",
                    "core",
                    "--skip-targets",
                    "nosuchtarget",
                    "ram",
                ),
            ),
            ("allow-skip without facet", ("--allow-skip", "notion", "ram")),
        ]:
            proc = run_saved_parity(root, *bad_args)
            check(
                f"saved inventory: rejects {label}",
                proc.returncode == 2,
                proc.stdout + proc.stderr,
            )


RUNTIME_DRIVER_PROBE = r"""
import json
import os
import sys
import time
from pathlib import Path

root = Path(os.environ["RUNNER_TEMP"])
host = "python" if Path(sys.argv[0]).name == "python" else "typescript"
suites = sys.argv[2:] if host == "python" else sys.argv[4:]
claims = os.environ.get("INTEG_RUNTIME_CLAIMS", "")
if os.environ.get("INTEG_RUNTIME_HELPER") == "1":
    (root / f"{host}-{os.getpid()}.helper").write_text(
        json.dumps([claims, suites])
    )
    (root / f"{host}.helped").touch()
    sys.exit(1 if os.environ["FAIL_DRIVER"] == "helper" else 0)
shared = set(suites) & {"backend/mongodb", "sandbox/mounts"}
serial = host == "typescript" and bool(shared)
name = suites[0].replace("/", "-") if serial and len(suites) == 1 else host
(root / f"{name}-{os.getpid()}-{time.time_ns()}.json").write_text(
    json.dumps([[host, suite] for suite in suites])
)
(root / f"{name}.claims").write_text(claims)
if serial:
    assert (root / "python.done").exists(), f"{shared} raced Python"
(root / f"{name}.started").touch()
if not serial and os.environ["EXPECT_OVERLAP"] == "1":
    peer = "typescript" if host == "python" else "python"
    deadline = time.monotonic() + 3
    while not (root / f"{peer}.started").exists():
        assert time.monotonic() < deadline, "drivers did not overlap"
        time.sleep(0.01)
if not serial and os.environ.get("HOLD_DRIVERS") == "1":
    deadline = time.monotonic() + 5
    while not (root / f"{host}.helped").exists():
        assert time.monotonic() < deadline, "no helper came"
        time.sleep(0.01)
(root / f"{name}.done").touch()
sys.exit(1 if os.environ["FAIL_DRIVER"] == name else 0)
"""


def stub_runtime_drivers(base: Path) -> None:
    """Lay out a repository whose two drivers are the probe.

    Args:
        base (Path): the empty directory to lay it out in.
    """
    scripts = base / "integ" / "scripts"
    scripts.mkdir(parents=True)
    (scripts / "background.sh").symlink_to(ROOT / "scripts" / "background.sh")
    for relative in ("python/.venv/bin/python", "bin/pnpm"):
        stub = base / relative
        stub.parent.mkdir(parents=True, exist_ok=True)
        stub.write_text(f"#!{sys.executable}\n" + RUNTIME_DRIVER_PROBE)
        stub.chmod(0o755)


def selftest_runtime_helpers() -> None:
    """Run the CI driver with both drivers still at work, then with none."""
    driver = ROOT / "runtime" / "parallel.sh"
    background = ROOT / "scripts" / "background.sh"
    suites = "write/append path/stat"
    hosts = ("python", "typescript")
    for held, failing in ((True, ""), (True, "helper"), (False, "")):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            stub_runtime_drivers(base)
            env = {
                **os.environ,
                "PATH": f"{base / 'bin'}{os.pathsep}{os.environ['PATH']}",
                "RUNNER_TEMP": tmp,
                "SUITES": suites,
                "FAIL_DRIVER": failing,
                "EXPECT_OVERLAP": "1",
                "HOLD_DRIVERS": "1" if held else "0",
                "INTEG_RUNTIME_HELPERS": "2",
            }
            started = subprocess.run(
                ["bash", str(driver), "start"],
                cwd=base,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            for host in () if held else hosts:
                while not subprocess.run(
                    ["bash", str(background), "running", f"json-{host}"],
                    env=env,
                    timeout=10,
                ).returncode:
                    pass
            done = subprocess.run(
                ["bash", str(driver), "wait"],
                cwd=base,
                env=env,
                capture_output=True,
                text=True,
                timeout=20,
            )
            folder = {
                host: (base / f"{host}.claims").read_text() for host in hosts
            }
            helpers = sorted(
                json.loads(path.read_text()) for path in base.glob("*.helper")
            )
            want = sorted(
                [folder[host], suites.split()]
                for host in hosts
                for _ in range(2 if held else 0)
            )
            label = f"held={held}, fail={failing or 'none'}"
            check(
                f"runtime drivers: only a driver still at work is helped, "
                f"in its own claims folder ({label})",
                started.returncode == 0
                and done.returncode == bool(failing)
                and helpers == want
                and folder["python"] != folder["typescript"]
                and all(Path(path).is_dir() for path in folder.values()),
                repr(helpers) + started.stderr + done.stdout + done.stderr,
            )


def selftest_runtime_parallel() -> None:
    """Run the CI driver against barriers and deliberate host failures."""
    driver = ROOT / "runtime" / "parallel.sh"
    mixed = "write/append backend/mongodb sandbox/mounts path/stat"
    shared = {"backend/mongodb", "sandbox/mounts"}
    for suites, failing in (
        (mixed, ""),
        (mixed, "python"),
        (mixed, "typescript"),
        (mixed, "backend-mongodb"),
        (mixed, "sandbox-mounts"),
        ("backend/mongodb", ""),
        ("sandbox/mounts", ""),
        ("backend/mongodb sandbox/mounts", "backend-mongodb"),
        ("write/append path/stat", ""),
    ):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            stub_runtime_drivers(base)
            env = {
                **os.environ,
                "PATH": f"{base / 'bin'}{os.pathsep}{os.environ['PATH']}",
                "RUNNER_TEMP": tmp,
                "SUITES": suites,
                "FAIL_DRIVER": failing,
                "EXPECT_OVERLAP": "1" if set(suites.split()) - shared else "0",
            }
            started = subprocess.run(
                ["bash", str(driver), "start"],
                cwd=base,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            done = subprocess.run(
                ["bash", str(driver), "wait"],
                cwd=base,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            rows = [
                row
                for path in base.glob("*.json")
                for row in json.loads(path.read_text())
            ]
            want = [
                [host, suite]
                for host in ("python", "typescript")
                for suite in suites.split()
            ]
            label = f"{suites}, fail={failing or 'none'}"
            check(
                f"runtime drivers: overlap and failure propagation ({label})",
                started.returncode == 0
                and done.returncode == bool(failing)
                and (base / "python.done").exists()
                and all(
                    (base / f"{suite.replace('/', '-')}.done").exists()
                    for suite in set(suites.split()) & shared
                )
                and (
                    not set(suites.split()) - shared
                    or (base / "typescript.done").exists()
                ),
                started.stdout + started.stderr + done.stdout + done.stderr,
            )
            check(
                f"runtime drivers: every host/suite runs exactly once ({label})",
                sorted(rows) == sorted(want),
                repr(rows),
            )
            if suites == mixed and not failing:
                repeated = [
                    subprocess.run(
                        ["bash", str(driver), action],
                        cwd=base,
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    for action in ("start", "wait")
                ]
                duplicate_rows = [
                    row
                    for path in base.glob("*.json")
                    for row in json.loads(path.read_text())
                ]
                check(
                    "runtime drivers: duplicate launches remain visible",
                    all(proc.returncode == 0 for proc in repeated)
                    and sorted(duplicate_rows) == sorted(want * 2),
                    repr(duplicate_rows),
                )


def main() -> None:
    selftest_services_table()
    selftest_case_validation()
    selftest_request_budget()
    selftest_mount_read()
    selftest_delete_refused()
    selftest_delete_flag()
    selftest_case_target_defaults()
    selftest_nextcloud_suite()
    selftest_shared_suite()
    selftest_strict_exit()
    selftest_batch_failure("python", [sys.executable, str(MAIN)])
    selftest_fake_ports()
    selftest_target_pool()
    selftest_pool_runtime()
    selftest_case_targets()
    selftest_shard()
    selftest_runtime_parallel()
    selftest_runtime_helpers()
    selftest_non_root_targets()
    selftest_saved_skips()
    selftest_saved_inventory()
    selftest_typescript_gates("--require-ts" in sys.argv)
    print()
    if FAILURES:
        print(f"{len(FAILURES)} gate(s) failed", file=sys.stderr)
        sys.exit(1)
    print("all integ runner gates hold")


if __name__ == "__main__":
    main()
