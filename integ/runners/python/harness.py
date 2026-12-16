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
import subprocess
import tempfile
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import aiohttp

from mirage.policy import CommandExplanation, Scope, ShellNode
from mirage.policy.match import Outcome
from mirage.types import FileStat, PathSpec

# integ/runtime holds the runtime suite (its own schema and runners,
# integ/runtime/run.{py,ts} + cli.sh), not battery cases; keep it out. Of
# integ/tools only the battery's folders are listed; the others hold runtime
# and access suites (integ/tools/README.md).
CASE_DIRS = (
    "unix",
    "bash",
    "crossmount",
    "vfs",
    "cli",
    "session",
    "console",
    "secrets",
    "turbofan",
    "tools/mcp",
    "tools/openapi",
)

# A service entry names the env vars each host needs, and may declare
# ``shared``: the fake behind it holds ONE world rather than a namespace per
# run, so two targets on it can never be in flight together. Everything else
# mints a fresh run id per ``open_target`` and is free to overlap.
SERVICE_KEYS = frozenset({"python", "typescript", "shared"})
SHARED_TARGETS = frozenset(
    {
        "sharepoint",
        "sharepoint-prefix",
        "onedrive",
        "box",
        "gdrive",
        "gdrive-folder",
    }
)

# What runs one target. The pool takes it as an argument so a gate can pass
# a recorder and watch what actually overlaps, which no end-to-end run can
# show: every service-free target finishes in one event-loop tick.
TargetRunner = Callable[
    [dict, list[dict], Path, "Report | None", "list[dict] | None"],
    Awaitable[None],
]


def integ_root() -> Path:
    return Path(__file__).resolve().parents[2]


def load_targets(root: Path) -> dict:
    data = json.loads((root / "targets.json").read_text())
    validate_targets(data)
    return {t["id"]: t for t in data["targets"]}


def validate_targets(data: dict) -> list[dict]:
    """Reject target execution flags that are not booleans.

    The twin of the ``shared`` check in :func:`validate_services`, and for
    the same reason: one file is read by two hosts, and a hand-edited
    ``"exclusive": 1`` would run the target alone on one of them and pool
    it on the other. That is the failure this key exists to prevent --
    a secrets target's fetch function replaced under a sibling asserting
    call counts against it, or opfs swapping ``globalThis.navigator``
    while another target reads it -- arriving as a typescript-only flake
    rather than as a manifest error.

    Args:
        data (dict): the parsed targets.json.

    Returns:
        list[dict]: the validated target list.
    """
    for target in data["targets"]:
        if "non_root" in target and not isinstance(target["non_root"], bool):
            raise KeyError(
                f"targets.json: target {target['id']!r} declares "
                f"'non_root' as {type(target['non_root']).__name__}, must be a boolean"
            )
        flag = target.get("exclusive")
        if flag is not None and not isinstance(flag, bool):
            raise KeyError(
                f"targets.json: target {target['id']!r} declares "
                f"'exclusive' as {type(flag).__name__}, must be a "
                f"boolean"
            )
    return data["targets"]


def load_services(root: Path) -> dict:
    """The service -> per-host required env vars table.

    An empty list means the host needs nothing because its adapter starts
    an in-process fake (or the backend needs no service). The two hosts
    differ per service (python starts s3 and ssh itself where typescript
    reads an endpoint; typescript needs nothing for quickjs where python
    reads MIRAGE_QUICKJS_HOME), so each host's list is spelled out in
    targets.json rather than inferred.

    Args:
        root (Path): the integ directory.

    Returns:
        dict: service name -> {"python": [...], "typescript": [...]}.
    """
    return validate_services(json.loads((root / "targets.json").read_text()))


def validate_services(data: dict) -> dict:
    """Reject a services table that has drifted from the target list.

    Args:
        data (dict): the parsed targets.json.

    Returns:
        dict: the validated services table.
    """
    services = data["services"]
    named = {t["service"] for t in data["targets"] if t.get("service")}
    undeclared = sorted(named - set(services))
    if undeclared:
        raise KeyError(
            f"targets.json: services missing an entry: {', '.join(undeclared)}"
        )
    unused = sorted(set(services) - named)
    if unused:
        raise KeyError(
            f"targets.json: services entry names no target: "
            f"{', '.join(unused)}"
        )
    for name, hosts in services.items():
        if not {"python", "typescript"} <= set(hosts):
            raise KeyError(
                f"targets.json: service {name!r} must declare "
                f"both 'python' and 'typescript'"
            )
        unknown = sorted(set(hosts) - SERVICE_KEYS)
        if unknown:
            raise KeyError(
                f"targets.json: service {name!r} declares unknown "
                f"key(s): {', '.join(unknown)}"
            )
        # The value, not only the key. One file is read by two hosts, and
        # python reads `shared` for truth where typescript reads it for
        # `=== true`, so a hand-edited `"shared": 1` would serialize the
        # lane here and pool it there -- two targets on a one-world fake
        # in flight together, as a typescript-only flake.
        if "shared" in hosts and not isinstance(hosts["shared"], bool):
            raise KeyError(
                f"targets.json: service {name!r} declares "
                f"'shared' as {type(hosts['shared']).__name__}, "
                f"must be a boolean"
            )
    return services


def parse_allow_skip(services: dict, value: str) -> set[str]:
    """Service names a caller declares it knowingly does not provision.

    Rejects a name that is not a real service so the list cannot rot into
    a typo that quietly widens what --strict tolerates.

    Args:
        services (dict): the table from load_services.
        value (str): comma-separated service names, possibly empty.

    Returns:
        set[str]: the declared service names.
    """
    names = {n.strip() for n in value.split(",") if n.strip()}
    unknown = sorted(names - set(services))
    if unknown:
        raise KeyError(
            f"--allow-skip names unknown service(s): {', '.join(unknown)}"
        )
    return names


def missing_env(services: dict, target: dict, host: str) -> list[str]:
    """Env vars this host needs for this target and does not have.

    Args:
        services (dict): the table from load_services.
        target (dict): a target entry.
        host (str): "python" or "typescript".

    Returns:
        list[str]: unset variable names, empty when the target can run.
    """
    service = target.get("service")
    if service is None:
        return []
    return [v for v in services[service][host] if not os.environ.get(v)]


def discover_case_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for name in CASE_DIRS:
        files.extend(sorted((root / name).rglob("*.json")))
    return files


def load_cases(root: Path) -> list[dict]:
    cases: list[dict] = []
    for path in discover_case_files(root):
        data = json.loads(path.read_text())
        for case in data["cases"]:
            case = {"targets": data.get("targets", []), **case}
            case["_source"] = str(path.relative_to(root))
            cases.append(case)
    cases.sort(key=lambda c: c.get("seq", 1 << 30))
    validate_cases(root, cases)
    return cases


def select_suite(root: Path, cases: list[dict], name: str) -> list[dict]:
    """Select an ordered backend contract suite from the shared corpus.

    Args:
        root (Path): the integ directory.
        cases (list[dict]): loaded cases, in execution order.
        name (str): the suite manifest name.
    """
    if name not in {"nextcloud", "shared"}:
        raise ValueError(f"unknown suite: {name}")
    data = json.loads((root / "ci" / f"{name}.json").read_text())
    if name == "shared":
        if not isinstance(data, dict) or set(data) != {"targets", "selectors"}:
            raise ValueError("suite shared: expected targets and selectors")
        targets = data["targets"]
        if (
            not isinstance(targets, list)
            or any(not isinstance(target, str) for target in targets)
            or len(targets) != len(SHARED_TARGETS)
            or set(targets) != SHARED_TARGETS
        ):
            raise ValueError(
                "suite shared: targets must name the six shared backends"
            )
        focused = set(targets)
        selectors = data["selectors"]
    else:
        focused = {name}
        selectors = data
    if (
        not isinstance(selectors, list)
        or not selectors
        or any(not isinstance(s, str) or not s for s in selectors)
        or len(set(selectors)) != len(selectors)
    ):
        raise ValueError("suite selectors must be unique nonempty strings")
    eligible = [
        case for case in cases if focused.intersection(case["targets"])
    ]
    selected: set[str] = set()
    for selector in selectors:
        matches = [
            case["id"]
            for case in eligible
            if case["id"] == selector
            or case["_source"] == selector
            or selector.endswith("/")
            and case["_source"].startswith(selector)
        ]
        if not matches:
            raise ValueError(f"suite {name}: unused selector {selector}")
        selected.update(matches)
    if name == "nextcloud":
        return [case for case in eligible if case["id"] in selected]
    selected.update(
        case["id"]
        for case in eligible
        if not {"ram", "disk"} <= set(case["targets"])
        or case.get("clear_cache")
        or "check" in case
        or case["_source"].startswith(
            ("vfs/", "crossmount/", "unix/rm/", "unix/rmdir/")
        )
    )
    for target in focused:
        if not any(
            target in case["targets"] and case["id"] in selected
            for case in eligible
        ):
            raise ValueError(f"suite shared: no cases selected for {target}")
    result: list[dict] = []
    for case in cases:
        if case["id"] in selected:
            result.append(case)
        else:
            targets = [
                target for target in case["targets"] if target not in focused
            ]
            if targets:
                result.append({**case, "targets": targets})
    return result


def validate_cases(root: Path, cases: list[dict]) -> None:
    """Fail loudly on the ways a case silently stops being tested.

    A duplicate id collides in the parity runner, which keys rows by
    (target, id), so one of the pair is dropped from the py/ts diff
    without a word. A target id that matches no manifest entry means the
    case never runs anywhere, which reads as "passing" everywhere. A
    `mount_read` or a `write` without a `read` is routed as an ordinary
    case, where the selector is never applied, and ``faults`` beside a
    ``read`` goes to the scenario runner, which never arms them; so does
    a ``mount_capacity``, and a ``capacity_door`` needs one to open. An
    ``rss`` expectation measures the TypeScript host's wasm, so a case
    carrying one names no target this host runs.

    Args:
        root (Path): the integ directory.
        cases (list[dict]): every loaded case.
    """
    targets_by_id = load_targets(root)
    known = set(targets_by_id)
    seen: dict[str, str] = {}
    duplicates: list[str] = []
    unknown: list[str] = []
    for case in cases:
        targets = case.get("targets")
        if (
            not isinstance(targets, list)
            or not targets
            or any(not isinstance(target, str) for target in targets)
        ):
            raise ValueError(
                f"case {case['id']}: targets must be a nonempty string list"
            )
        if "mount_read" in case and "read" not in case:
            raise ValueError(
                f"case {case['id']}: mount_read needs read, "
                "the policy every other mount inherits"
            )
        if "write" in case and "read" not in case:
            raise ValueError(
                f"case {case['id']}: write needs read, "
                "which routes a case to the scenario runner"
            )
        if "faults" in case and "read" in case:
            raise ValueError(
                f"case {case['id']}: faults ride plain cases only; "
                "the scenario runner never arms them"
            )
        if "capacity_door" in case and "mount_capacity" not in case:
            raise ValueError(
                f"case {case['id']}: capacity_door needs mount_capacity"
            )
        if case.get("capacity_door", "open") not in ("open", "load"):
            raise ValueError(
                f"case {case['id']}: capacity_door is open or load, "
                f"got {case['capacity_door']!r}"
            )
        if "rss" in case.get("expect", {}) and any(
            "python" in targets_by_id.get(t, {}).get("hosts", [])
            for t in targets
        ):
            raise ValueError(
                f"case {case['id']}: rss measures the TypeScript host's "
                "wasm; drop the python host"
            )
        if "mount_capacity" in case and "read" in case:
            raise ValueError(
                f"case {case['id']}: mount_capacity rides plain cases "
                "only; the scenario runner never applies it"
            )
        first = seen.get(case["id"])
        if first is not None:
            duplicates.append(f"{case['id']} ({first} and {case['_source']})")
        else:
            seen[case["id"]] = case["_source"]
        for target in case["targets"]:
            if target not in known:
                unknown.append(f"{case['id']} -> {target} ({case['_source']})")
    if duplicates:
        raise ValueError("duplicate case ids: " + "; ".join(duplicates))
    if unknown:
        raise ValueError(
            "cases naming an unknown target: " + "; ".join(unknown)
        )


def build_fixture(
    base: Path,
) -> tuple[Path, tempfile.TemporaryDirectory | None]:
    """Where a fixture's files are, building them first if it says to.

    A fixture holding a ``build.sh`` generates its own contents into a
    temporary directory instead of shipping them. Only git needs this
    so far, and it needs it absolutely: a repository cannot hold another
    repository's ``.git``, because ``git add`` silently refuses any path
    with a ``.git`` component, so a checked-in tree would look staged
    and never be. Generating also keeps the fixture readable as a script
    rather than as zlib blobs.

    Args:
        base (Path): the fixture directory under integ/fixtures.
    """
    script = base / "build.sh"
    if not script.is_file():
        return base, None
    holder = tempfile.TemporaryDirectory(prefix="integ-fixture-")
    built = Path(holder.name) / "root"
    subprocess.run([str(script), str(built)], check=True)
    return built, holder


async def seed_fixture(
    ws, fixture: str | None, mount_path: str, root: Path
) -> None:
    if not fixture:
        return
    base, holder = build_fixture(root / "fixtures" / fixture)
    try:
        for src in sorted(base.rglob("*")):
            if not src.is_file():
                continue
            rel = src.relative_to(base).as_posix()
            dest = f"{mount_path.rstrip('/')}/{rel}"
            parent = dest.rsplit("/", 1)[0]
            await ws.shell(f"mkdir -p {parent}")
            await ws.shell(f"tee {dest} > /dev/null", stdin=src.read_bytes())
    finally:
        if holder is not None:
            holder.cleanup()


async def seed_mount_root(ws, mount_path: str) -> None:
    """Materialise a fixtureless mount's backing folder on the service.

    Prefix-scoped object stores treat an absent prefix as an empty
    directory, and the gws adapter pre-creates each mount's root folder
    chain, but folder-backed services (dropbox, sharepoint) 404 when a
    mount roots at a folder nothing ever created. Writing and removing a
    marker file rides the same workspace plumbing fixture seeding uses:
    the upload auto-creates the folder chain and the delete leaves the
    folders behind, so the mount lists as empty like every other target.

    Args:
        ws: the target workspace.
        mount_path (str): the mount to materialise.
    """
    marker = f"{mount_path.rstrip('/')}/.seed"
    await ws.shell(f"tee {marker} > /dev/null", stdin=b"seed\n")
    await ws.shell(f"rm {marker}")


def _check_field(st: FileStat, name: str) -> str:
    if name == "mode":
        value = oct(st.mode)[2:] if st.mode is not None else "-"
    elif name == "uid":
        value = str(st.uid) if st.uid is not None else "-"
    elif name == "gid":
        value = str(st.gid) if st.gid is not None else "-"
    else:
        # First 19 chars ("2026-01-02T15:30:00") so the Z vs +00:00 suffix
        # never reaches the comparison.
        value = st.modified[:19] if st.modified else "-"
    return f"{name}={value}"


async def stat_check(ws, check: dict) -> str:
    """The probe a case runs beside its command, as one printable line.

    Two forms. ``stat`` names a path and the FileStat fields to print.
    ``read`` names a path and a byte window, and prints what that window
    returned: no shell command asks for one, because commands read whole
    files, so the ranged read op is only reachable through the dispatcher
    FUSE and ``ws.vfs`` use. ``read`` with ``stream`` reads the stored
    bytes as the dispatcher streams them and fails when they come back whole.
    ``max_chunk_size`` bounds each chunk; ``take_bytes`` closes a read
    after its prefix to exercise partial consumption.

    Args:
        ws: the workspace the case runs against.
        check (dict): the case's ``check`` block.
    """
    if "read" in check and check.get("stream"):
        stream, _ = await ws.dispatch(
            "read",
            PathSpec.from_str_path(check["read"]),
            stream=True,
            filetype=None,
        )
        if not hasattr(stream, "__aiter__"):
            raise TypeError(f"{check['read']}: the read was not streamed")
        parts = []
        remaining = check.get("take_bytes")
        try:
            async for chunk in stream:
                if len(chunk) > check.get("max_chunk_size", float("inf")):
                    raise AssertionError("stream exceeded max_chunk_size")
                parts.append(chunk if remaining is None else chunk[:remaining])
                if remaining is not None:
                    remaining -= len(parts[-1])
                    if remaining == 0:
                        break
        finally:
            await stream.aclose()
        data = b"".join(parts)
        return data.decode("utf-8", "replace")
    if "read" in check:
        data, _ = await ws.dispatch(
            "read",
            PathSpec.from_str_path(check["read"]),
            offset=check.get("offset", 0),
            size=check.get("size"),
        )
        return data.decode("utf-8", "replace")
    try:
        st, _ = await ws.dispatch(
            "stat", PathSpec.from_str_path(check["stat"])
        )
    except FileNotFoundError:
        return "absent\n"
    line = " ".join(_check_field(st, name) for name in check["fields"])
    return line + "\n"


def bind_mount(case: dict, mount_path: str) -> dict:
    """Substitute {mount}, {http} and {http_host} in a case with run-time
    values.

    {mount} lets one case assert a behavior that every backend shares while
    each target keeps its own mount path. {http} carries the fixture HTTP
    server's base URL, which is only known once the server has bound a port,
    and {http_host} its host and port, which a session profile's network
    routes name. Cases without a token are returned untouched, so this is
    inert for the existing suite.

    Args:
        case (dict): case as loaded from disk.
        mount_path (str): the target's primary mount path.

    Returns:
        dict: the case with the tokens replaced in command and expectations.
    """
    http = os.environ.get("HTTP_ENDPOINT", "")
    tokens = {
        "{mount}": mount_path.rstrip("/"),
        "{http_host}": urlsplit(http).netloc,
        "{http}": http,
    }
    encoded = json.dumps(case)
    tokens = {t: v for t, v in tokens.items() if t in encoded}
    if not tokens:
        return case
    bound = dict(case)
    if "session_profiles" in bound:
        profiles = json.dumps(bound["session_profiles"])
        for token, value in tokens.items():
            profiles = profiles.replace(token, value)
        bound["session_profiles"] = json.loads(profiles)
    if "command" in bound:
        for token, value in tokens.items():
            bound["command"] = bound["command"].replace(token, value)
    check = bound.get("check")
    if isinstance(check, dict):
        bound["check"] = dict(check)
        for name in ("stat", "read"):
            if isinstance(check.get(name), str):
                for token, value in tokens.items():
                    bound["check"][name] = bound["check"][name].replace(
                        token, value
                    )
    expect = dict(bound["expect"])
    for name in ("stdout", "stderr", "check"):
        if isinstance(expect.get(name), str):
            for token, value in tokens.items():
                expect[name] = expect[name].replace(token, value)
    bound["expect"] = expect
    return bound


class Answer(StrEnum):
    """The battery's word for a host answer.

    Deliberately not the library's vocabulary: a case says one word
    where the workspace takes an outcome and a scope, so the pairing
    lives in ANSWERS rather than in every case file.
    """

    ALLOW_ONCE = "allow_once"
    ALLOW_SESSION = "allow_session"
    DENY = "deny"


# What each word answers with. DENY is ONCE because a refusal answers
# the one retry it was given for; a session-wide deny would be a rule,
# which is the document's job and not a host's.
ANSWERS: dict[Answer, tuple[Outcome, Scope]] = {
    Answer.ALLOW_ONCE: (Outcome.ALLOW, Scope.ONCE),
    Answer.ALLOW_SESSION: (Outcome.ALLOW, Scope.SESSION),
    Answer.DENY: (Outcome.DENY, Scope.ONCE),
}


async def answer_decisions(ws, answer: str) -> None:
    """The host's side of the ask arm: answer every question waiting on
    the workspace the way the case says, so the command that follows
    finds the answer (or the refusal) the way an agent's retry would.
    How a case exercises the ask arm, since the battery has no host of
    its own.

    The word is resolved through the enum before anything is answered,
    so a case that misspells one fails loudly here. Reading it as an
    open string cost the opposite: every word that was not
    ``allow_once`` fell through to a session-wide allow, so a typo
    passed the case while testing the most permissive answer there is.

    Args:
        ws: the workspace the case runs against.
        answer (str): the case's word for every waiting record.

    Raises:
        ValueError: the case names a word outside the vocabulary.
    """
    outcome, scope = ANSWERS[Answer(answer)]
    for record in ws.decisions.pending():
        await ws.decisions.answer(record.id, outcome, scope)


async def predicted_refusal(ws, case: dict) -> tuple[int, str] | None:
    """What ``explain`` says would refuse this line, None when it says
    the line runs.

    A rule's refusal is the line's: the first one holds the whole line
    before any of it runs. Any other refusal fails only its own command
    and the line goes on (``tar`` refused on a mount root, then ``echo
    after``), so it is the line's only when that command is the line.

    Args:
        ws: the workspace the case runs against.
        case (dict): the case as loaded from disk.
    """
    said = await ws.explain(case["command"], case.get("session") or "")
    if said.exit_code:
        return said.exit_code, said.stderr
    commands = commands_of(said.node)
    if len(commands) == 1 and commands[0].exit_code:
        return commands[0].exit_code, commands[0].stderr
    return None


def commands_of(
    node: ShellNode | CommandExplanation,
) -> list[CommandExplanation]:
    """Every command under a node of an explained line, in source order.

    Args:
        node (ShellNode | CommandExplanation): the node.
    """
    mine = [node] if isinstance(node, CommandExplanation) else []
    return mine + [c for child in node.children for c in commands_of(child)]


def rule_reasons(doc: dict) -> tuple[str, ...]:
    """Every reason a document's rules can speak with.

    These are what a refusal the policy layer wrote looks like on the
    wire, and they are distinctive enough ("sealed until review") to
    tell one apart from an ordinary command failure, which is what
    ``explain_notes`` needs to check the direction a prediction cannot
    check on its own.

    Args:
        doc (dict): the target's permissions document.
    """
    found: list[str] = []
    stack: list[object] = [doc]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            reason = node.get("reason")
            if isinstance(reason, str):
                found.append(reason)
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return tuple(sorted(set(found)))


def explain_notes(
    predicted: tuple[int, str] | None,
    recorded: int,
    exit_code: int,
    out: str,
    err: str,
) -> list[str]:
    """Where the dry run and the run disagreed, empty when they agree.

    Two properties, checked against every policy case rather than only
    the unit tests, because each is a promise the whole surface makes and
    neither is visible in a golden.

    A dry run must record no question, or a host fields requests for
    lines nobody typed. A refusal it predicts must be the refusal that
    arrives.

    The predicted message is looked for on either stream because the
    line's own redirections still apply to the run and not to the
    prediction: ``rm /denied 2>&1`` is refused on stdout.

    Args:
        predicted (tuple[int, str] | None): what explain foresaw.
        recorded (int): questions the decisions gained during explain.
        exit_code (int): what the run exited with.
        out (str): the run's stdout.
        err (str): the run's stderr.
    """
    notes: list[str] = []
    if recorded:
        notes.append(
            f"explain: recorded {recorded} question(s), must record none"
        )
    if predicted is None:
        return notes
    code, text = predicted
    if code != exit_code:
        notes.append(f"explain: predicted exit {code}, run exited {exit_code}")
    if text and text not in err and text not in out:
        notes.append(f"explain: predicted stderr {text!r}, run wrote {err!r}")
    return notes


def undecodable(streams: dict[str, bytes]) -> list[str]:
    """Name each stream whose bytes are not UTF-8.

    The battery compares a replacing decode, which reads a raw byte as
    U+FFFD, so a host that printed the byte and one that printed U+FFFD
    would pass alike. A case whose output is not text pins its bytes
    through ``od -An -tx1`` instead.

    Args:
        streams (dict[str, bytes]): each stream's name and bytes.

    Returns:
        list[str]: one note per stream that is not UTF-8.
    """
    return [
        f"{name}: not UTF-8; pin the bytes with od -An -tx1"
        for name, raw in streams.items()
        if raw.decode(errors="replace").encode() != raw
    ]


def faults_url(base: str) -> str:
    """The engine's fault plans under ``base``, the tenant it names kept.

    Args:
        base (str): the fake's base URL for this run: ``/_run/<id>``
            included, or a ``_tenant`` query naming the account.
    """
    parts = urlsplit(base)
    path = parts.path.rstrip("/") + "/_world/faults"
    return urlunsplit(parts._replace(path=path))


async def arm_faults(base: str, plans: list[dict]) -> None:
    """Arm a case's fault plans on its target's fake.

    Args:
        base (str): the fake's base URL for this run, ``/_run/<id>``
            included or a ``_tenant`` query, so the plans land on this
            run's world or account only.
        plans (list[dict]): the case's ``faults``, as the engine reads them.

    Raises:
        ValueError: the fake refused the plans; it names why.
    """
    async with aiohttp.ClientSession() as session:
        async with session.post(
            faults_url(base), json={"plans": plans}
        ) as resp:
            if resp.status != 200:
                raise ValueError(f"fault plans refused: {await resp.text()}")


async def disarm_faults(base: str) -> list[str]:
    """Disarm every plan on the fake, naming each one that went unspent.

    A plan that served fewer requests than it was armed for means the
    command never made the call the case meant to fault, and an output
    that matches anyway proves nothing about the fault.

    Args:
        base (str): the fake's base URL for this run.

    Returns:
        list[str]: one note per plan that did not serve every request.
    """
    async with aiohttp.ClientSession() as session:
        async with session.delete(faults_url(base)) as resp:
            resp.raise_for_status()
            plans = (await resp.json())["plans"]
    return [
        f"faults: {p['method']} {p['route']} served {p['served']}"
        f" of {p['times']}"
        for p in plans
        if p["served"] != p["times"]
    ]


async def run_case(
    ws,
    case: dict,
    reasons: tuple[str, ...] = (),
    faults: str | None = None,
) -> tuple[int, str, str, float, str | None, list[str]]:
    """Run one case and return what it produced.

    The post-condition a case declares under ``check`` is returned beside
    stdout rather than in place of it, so a case can pin both what the
    command printed and what it left behind.

    Args:
        ws: the workspace the case runs against.
        case (dict): the case as loaded from disk.
        reasons (tuple[str, ...]): every reason the target's document
            can speak with; non-empty turns on the ``ws.explain``
            cross-check, which is worth its extra dry run only where a
            verdict exists to predict. A case whose verdict the command
            plane cannot reach says so in ``explain_blind`` and is left
            out, never silently. A case that sets ``explain`` runs the
            cross-check on a target without reasons, for a session it
            declares itself.
        faults (str | None): the target's fake for this run, where
            a case's ``faults`` are armed for the length of its command;
            None for a target with none.

    Returns:
        tuple: exit code, stdout, stderr, elapsed seconds, the stat line
        for the case's ``check`` (None when it declares none), and any
        notes on where the dry run disagreed with the run.
    """
    for session_id, profile in case.get("session_profiles", {}).items():
        if any(
            session.session_id == session_id for session in ws.list_sessions()
        ):
            await ws.set_session_profile(session_id, profile)
        else:
            ws.create_session(session_id, profile=profile)
    for document in case.get("documents", []):
        method = ws.vfs_md if document["kind"] == "vfs" else ws.skill_md
        await method(document["path"], session_id=document.get("session"))
    if case.get("clear_cache"):
        # A full clear means the file cache AND every mount's index
        # cache: remote listings live in the mount's index, and a
        # listing populated by an earlier case must not leak into this
        # one. Every mount carries a store, built when its driver was
        # placed, so there is nothing to probe for.
        await ws.cache.clear()
        for mount in ws.mounts():
            await mount.index_store.clear()
    start = time.monotonic()
    if case.get("answer") is not None:
        await answer_decisions(ws, case["answer"])
    predicted = None
    recorded = 0
    if (reasons or case.get("explain")) and not case.get("explain_blind"):
        before = len(ws.decisions.pending())
        predicted = await predicted_refusal(ws, case)
        # Counted here, not after the run: the run records its own
        # question, and charging that to the dry run would fail every
        # ask case.
        recorded = len(ws.decisions.pending()) - before
    read_paths = case.get("check", {}).get("read_paths") is True
    record_start = len(ws.vfs.records) if read_paths else 0
    plans = case.get("faults")
    if plans is not None:
        if faults is None:
            raise ValueError(
                f"case {case['id']}: faults need a target on a fake"
            )
        await arm_faults(faults, plans)
    unspent: list[str] = []
    try:
        result = await ws.shell(
            case["command"], session_id=case.get("session")
        )
        elapsed = time.monotonic() - start
        # Read before disarming: output can stream, and a request made
        # while it is read is one the plans were armed for.
        raw_out = await result.materialize_stdout()
        raw_err = await result.materialize_stderr()
    finally:
        if plans is not None and faults is not None:
            unspent = await disarm_faults(faults)
    out = raw_out.decode(errors="replace")
    err = raw_err.decode(errors="replace")
    notes = undecodable({"stdout": raw_out, "stderr": raw_err}) + unspent
    if (reasons or case.get("explain")) and not case.get("explain_blind"):
        notes += explain_notes(predicted, recorded, result.exit_code, out, err)
    check_out = None
    if read_paths:
        paths = [
            r.path for r in ws.vfs.records[record_start:] if r.op == "read"
        ]
        check_out = json.dumps(paths, separators=(",", ":")) + "\n"
    elif case.get("check") is not None:
        check_out = await stat_check(ws, case["check"])
    return result.exit_code, out, err, elapsed, check_out, notes


def malformed_mutate(spec: dict) -> str | None:
    """Why a path mutate step cannot run, or None when it can.

    Only ``"delete": true`` removes; anything else writes ``content``, so a
    step with neither a string content nor a true delete has nothing to
    write. A delete that is not a boolean says neither.

    Args:
        spec (dict): the step's ``mutate`` object, with no ``command``.
    """
    shown = json.dumps(spec, separators=(",", ":"))
    if "delete" in spec and not isinstance(spec["delete"], bool):
        return f'malformed mutate step {shown}: "delete" must be true or false'
    if spec.get("delete") is not True and not isinstance(
        spec.get("content"), str
    ):
        return (
            f'malformed mutate step {shown}: "content" must be a string '
            'unless "delete" is true'
        )
    return None


async def run_scenario(
    read_ws, mutate, remove, mutate_line, steps: list[dict]
) -> tuple[int, str, str, list[str]]:
    outs: list[str] = []
    errs: list[str] = []
    notes: list[str] = []
    exit_code = 0
    for step in steps:
        if "mutate" in step:
            spec = step["mutate"]
            if "command" in spec:
                await mutate_line(spec["command"])
                continue
            refusal = malformed_mutate(spec)
            if refusal is not None:
                raise ValueError(refusal)
            if spec.get("delete") is True:
                await remove(spec["path"])
            else:
                await mutate(spec["path"], spec["content"].encode())
            continue
        session = step.get("session")
        if session is not None and not any(
            item.session_id == session for item in read_ws.list_sessions()
        ):
            read_ws.create_session(session)
        result = await read_ws.shell(step["command"], session_id=session)
        raw_out = await result.materialize_stdout()
        raw_err = await result.materialize_stderr()
        outs.append(raw_out.decode(errors="replace"))
        errs.append(raw_err.decode(errors="replace"))
        notes += undecodable({"stdout": raw_out, "stderr": raw_err})
        exit_code = result.exit_code
    return exit_code, "".join(outs), "".join(errs), notes


def compare(
    case: dict,
    exit_code: int,
    out: str,
    err: str,
    elapsed: float,
    check_out: str | None = None,
    notes: list[str] | None = None,
) -> list[str]:
    expect = case["expect"]
    diffs: list[str] = list(notes or [])
    if exit_code != expect["exit"]:
        diffs.append(f"exit: expected {expect['exit']}, got {exit_code}")
    if out != expect["stdout"]:
        diffs.append(f"stdout: expected {expect['stdout']!r}, got {out!r}")
    if err != expect["stderr"]:
        diffs.append(f"stderr: expected {expect['stderr']!r}, got {err!r}")
    if case.get("check") is not None and check_out != expect["check"]:
        diffs.append(f"check: expected {expect['check']!r}, got {check_out!r}")
    bounds = expect.get("elapsed")
    if bounds is not None and not bounds["min"] <= elapsed <= bounds["max"]:
        diffs.append(
            f"elapsed: expected [{bounds['min']}, {bounds['max']}]"
            f", got {elapsed:.3f}"
        )
    return diffs


@dataclass
class Report:
    passed: int = 0
    failed: int = 0
    failures: list[str] = field(default_factory=list)
    # A concurrent run gives every target its own report and absorbs them in
    # the order the targets were selected, so the printed lines are the serial
    # run's lines whatever order the targets actually finished in. Streaming is
    # the default because a serial run should still report as it goes.
    stream: bool = True
    lines: list[str] = field(default_factory=list)

    def record(self, target: str, case_id: str, diffs: list[str]) -> None:
        if diffs:
            self.failed += 1
            joined = "; ".join(diffs)
            self.failures.append(f"[{target}] {case_id}: {joined}")
            line = f"FAIL [{target}] {case_id}: {joined}"
        else:
            self.passed += 1
            line = f"ok   [{target}] {case_id}"
        if self.stream:
            print(line)
        else:
            self.lines.append(line)

    def absorb(self, other: "Report") -> None:
        """Fold one target's buffered report into the run's, printing it.

        Args:
            other (Report): the per-target report to merge and flush.
        """
        self.passed += other.passed
        self.failed += other.failed
        self.failures.extend(other.failures)
        for line in other.lines:
            print(line)

    def summary(self) -> str:
        return f"{self.passed} passed, {self.failed} failed"


def target_lane(target: dict, services: dict) -> str:
    """The lane a target holds for its whole run.

    Two targets in one lane are never in flight together. A lane is the
    SERVICE only when that service is declared ``shared``, because those
    fakes hold one world: github serves every mount the same repository
    under one token, and trello, discord and linear re-seed themselves
    from the fixture on connect. Every other service mints a namespace
    per ``open_target`` -- gws a ``/_run/<id>`` path, s3 a key prefix,
    gridfs a database, dropbox an account -- so its targets cannot see
    each other and get a lane of their own. That distinction is the
    whole speed of this: gws carries five core targets and s3 three, and
    they are the slow ones.

    Args:
        target (dict): the target manifest entry.
        services (dict): the table from load_services.

    Returns:
        str: the lane name.
    """
    service = target.get("service")
    if service is not None and services[service].get("shared"):
        return service
    return f"solo:{target['id']}"


def plan_run(
    targets: list[dict], services: dict
) -> tuple[list[int], list[tuple[int, str]]]:
    """Split eligible targets into the ones that run alone and the pool.

    A lane bounds a target against its own service's other targets; an
    ``exclusive`` target is bounded against EVERY other target, because
    what it touches is process-global rather than server-side. Two
    kinds carry it today. opfs replaces ``globalThis.navigator`` for the
    length of the run and restores the previous descriptor afterwards,
    which no second target may be reading across. The four ``secrets-*``
    targets publish a fetch function into the process-global source
    registry under a fixed name, and the healthy one's closes over a
    per-open counter the cases assert call counts against, so a second
    target on the same kind would silently replace it. Those run first,
    one at a time, before the pool opens; all five are small.

    Positions rather than entries, because the caller holds one output
    slot per position: two ``--target ram`` on one line are two runs, and
    anything keyed by the entry would merge one slot twice.

    Args:
        targets (list[dict]): eligible targets, in selection order.
        services (dict): the table from load_services.

    Returns:
        tuple: positions that run alone, and (position, lane) for the pool.
    """
    alone = [i for i, t in enumerate(targets) if t.get("exclusive") is True]
    pool = [
        (i, target_lane(t, services))
        for i, t in enumerate(targets)
        if t.get("exclusive") is not True
    ]
    return alone, pool
