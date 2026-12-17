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

import re
import shlex
from collections import Counter
from typing import Any

from constants import (
    BAD_PACKAGE,
    CLOSURE_FILTER,
    DOUBLE_CLAIM,
    DOUBLE_FILTER,
    FALSY_GATE,
    FILTER,
    JOB_MAY_FAIL,
    LEG_PREFIX,
    NO_LEG_SCRIPT,
    NO_LIVE_STEP,
    NO_TEST_SCRIPT,
    NO_TEST_WHY,
    REST_COMMAND,
    SCRIPT_UNUSED,
    STRAY_INCLUDE,
    UNCLAIMED,
    UNKNOWN_WHY,
    UNSET_GATE,
    WRONG_VERB,
)


def package_of(token: str) -> str:
    """Reduce a `--filter` token to the package name it selects.

    `strip` is the wrong tool for pnpm's `...pkg` closure syntax: it would
    eat the leading dot of a path selector like `./packages/core`.

    Args:
        token (str): one whitespace-delimited word following `--filter`.

    Returns:
        The package name, without quoting or closure syntax.
    """
    name = token.strip("\"'")
    return name.removeprefix("...").removesuffix("...")


def invoked_script(body: str) -> str | None:
    """Name the npm script a leg body actually runs.

    Tokenised rather than pattern-matched: `-` and `:` are regex word
    boundaries, so a pattern loose enough to accept the repo's own
    `pnpm ... test` spelling also accepts `run test:unit`. A chained body
    returns None rather than being segmented, since the point is to name
    one script.

    Args:
        body (str): the script body from typescript/package.json.

    Returns:
        The script name, or None when the body chains or invokes nothing.
    """
    if any(sep in body for sep in ("&&", ";", "|")):
        return None
    words = shlex.split(body)
    if "run" in words:
        rest = words[words.index("run") + 1 :]
        return rest[0] if rest else None
    return words[-1] if words else None


def audit_packages(
    members: dict[str, str | None], rest: tuple[str, ...]
) -> list[str]:
    """Check that consolidation skips no package-specific test commands.

    Args:
        members (dict[str, str | None]): package names and test scripts.
        rest (tuple[str, ...]): packages run directly by Vitest.

    Returns:
        One refusal per missing or bypassed script.
    """
    problems = []
    for name, script in sorted(members.items()):
        if not script:
            problems.append(NO_TEST_SCRIPT.format(name=name))
        elif name in rest and script != "vitest run":
            problems.append(f"{name}: rest requires exactly `vitest run`")
    return problems


def audit_rest_config(
    shared: dict[str, Any], packages: dict[str, dict[str, Any]]
) -> list[str]:
    """Check the resolved execution settings that file lists cannot prove.

    Args:
        shared (dict[str, Any]): consolidated Vitest settings.
        packages (dict[str, dict[str, Any]]): standalone settings by folder.

    Returns:
        One refusal per filter, unsafe setting or lost package requirement.
    """
    problems = []
    for name, config in (("rest", shared), *packages.items()):
        for key in ("testNamePattern", "shard", "projects", "related"):
            if config.get(key) is not None:
                problems.append(f"{name}: {key} must be unset")
        for key in (
            "changed",
            "passWithNoTests",
            "bail",
            "project",
            "tagsFilter",
            "standalone",
            "dangerouslyIgnoreUnhandledErrors",
        ):
            if config.get(key):
                problems.append(f"{name}: {key} must be disabled")
        if config.get("isolate") is not True:
            problems.append(f"{name}: isolate must be true")
    for folder, config in packages.items():
        sources = {"src/**/*.ts", *config.get("coverage.include", [])}
        for source in sorted(sources):
            pattern = f"packages/{folder}/{source}"
            if pattern not in shared.get("coverage.include", []):
                problems.append(
                    f"rest: coverage.include must contain {pattern}"
                )
        # The shared hook starts lazily. Packages without it can use the
        # same pool, and the shared deadlines may be longer than theirs.
        if not set(config["globalSetup"]).issubset(shared["globalSetup"]):
            problems.append(f"rest drops {folder}'s globalSetup")
        for key in ("testTimeout", "hookTimeout"):
            if config[key] > shared[key]:
                problems.append(f"rest shortens {folder}'s {key}")
        shared_workers = shared.get("maxWorkers")
        package_workers = config.get("maxWorkers")
        if package_workers is not None and package_workers != shared_workers:
            problems.append(f"rest differs from {folder} on maxWorkers")
        elif shared_workers is not None and (
            isinstance(shared_workers, bool)
            or not isinstance(shared_workers, int)
            or shared_workers < 1
        ):
            problems.append("rest: maxWorkers must be a positive integer")
        for key in sorted(config.keys() | shared.keys()):
            if key in (
                "globalSetup",
                "testTimeout",
                "hookTimeout",
                "maxWorkers",
                "coverage.include",
            ):
                continue
            if config.get(key) != shared.get(key):
                problems.append(f"rest differs from {folder} on {key}")
    return problems


def audit_rest_inventory(
    standalone: list[str], consolidated: list[str]
) -> list[str]:
    """Compare the package collections with the consolidated collection.

    Args:
        standalone (list[str]): files collected by the individual packages.
        consolidated (list[str]): files collected by the shared config.

    Returns:
        One line per missing, unexpected, or repeated file.
    """
    problems: list[str] = []
    expected = Counter(standalone)
    actual = Counter(consolidated)
    for file in sorted(expected.keys() - actual.keys()):
        problems.append(f"rest omits {file}")
    for file in sorted(actual.keys() - expected.keys()):
        problems.append(f"rest includes unexpected file {file}")
    for label, counts in (
        ("standalone collection", expected),
        ("rest", actual),
    ):
        for file, count in sorted(counts.items()):
            if count > 1:
                problems.append(f"{label} collects {file} {count} times")
    return problems


def audit_invocation(job: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Read the live matrix command and allow only coverage arguments.

    Args:
        job (dict[str, Any]): the parsed `test` job.

    Returns:
        Refusals and the exact options to pass to Vitest.
    """
    wanted = LEG_PREFIX + "${{ matrix.leg }}"
    problems: list[str] = []
    if job.get("continue-on-error") is True:
        problems.append(JOB_MAY_FAIL)
    invocations = []
    for step in job.get("steps", []):
        if step.get("continue-on-error") is True:
            continue
        if str(step.get("if", "")).strip().strip("${} ").lower() == "false":
            continue
        script = step.get("run")
        if not isinstance(script, str) or wanted not in script:
            continue
        raw = script.strip()
        # Actions expands the expression to one word before shell parsing.
        command = wanted.replace(" ", "")
        lines = raw.splitlines()
        if len(lines) > 1:
            live = [
                line.strip()
                for line in lines
                if line.strip() and not line.lstrip().startswith("#")
            ]
            if any(wanted in line for line in live):
                problems.append(
                    f"leg invocation must be a single line: {wanted}"
                )
            continue
        if raw.startswith("#"):
            continue
        try:
            words = shlex.split(raw.replace(wanted, command), comments=False)
        except ValueError as exc:
            problems.append(f"invalid leg invocation: {exc}")
            continue
        if words[:2] == ["pnpm", "run"]:
            words.pop(1)
        if words[:2] != ["pnpm", command]:
            continue
        invocations.append(words[2:])
        for arg in words[2:]:
            if not re.fullmatch(
                r"--coverage\.[\w.-]+(?:=[^\s#;&|<>$`()\\]+)?", arg
            ):
                problems.append(
                    f"only coverage options may follow {wanted}: {arg}"
                )
    if not invocations:
        problems.append(NO_LIVE_STEP.format(wanted=wanted))
    if len(invocations) > 1:
        problems.append("multiple live invocations of the test leg")
    return problems, invocations[0] if invocations else []


def audit_gates(
    matrix: dict[str, Any], gated: dict[str, list[str]]
) -> list[str]:
    """Check every `if: matrix.<key>` step against the include rows.

    Bare truthiness on an absent key is false everywhere, so mistyping
    `examples:` as `example:` deletes a whole battery and leaves the run
    green.

    Args:
        matrix (dict[str, Any]): the `test` job's matrix.
        gated (dict[str, list[str]]): matrix key to the steps gated on it.

    Returns:
        One line per key that is read but never set, or set but never read.
    """
    dims = {key for key in matrix if key != "include"}
    declared = set(matrix["leg"])
    provided: dict[str, list[str]] = {}
    problems: list[str] = []
    for row in matrix.get("include", []):
        leg = row.get("leg")
        if leg is not None and leg not in declared:
            problems.append(
                STRAY_INCLUDE.format(
                    leg=leg,
                    legs=", ".join(matrix["leg"]),
                    lost=", ".join(sorted(set(row) - {"leg"})) or "nothing",
                )
            )
        for key, value in row.items():
            if key in dims:
                continue
            if not value:
                problems.append(
                    FALSY_GATE.format(
                        key=key,
                        value=value,
                        where=f"leg {leg}" if leg is not None else "every leg",
                    )
                )
            provided.setdefault(key, []).append(
                str(leg) if leg is not None else "all"
            )

    for key, steps in sorted(gated.items()):
        if key in dims or key in provided:
            continue
        problems.append(UNSET_GATE.format(steps=", ".join(steps), key=key))
    return problems


def shard_of(body: str) -> tuple[int, int] | None:
    """Read the optional Vitest shard without allowing a filtered collection.

    Args:
        body (str): the leg's pnpm script.

    Returns:
        The one-based index and total, or None for an unsharded run.
    """
    words = shlex.split(body)
    values = []
    for index, word in enumerate(words):
        if word == "--shard":
            values.append(words[index + 1] if index + 1 < len(words) else "")
        elif word.startswith("--shard="):
            values.append(word.removeprefix("--shard="))
    if not values:
        return None
    if len(values) != 1 or not re.fullmatch(r"[0-9]+/[0-9]+", values[0]):
        raise ValueError("expected one --shard=index/total")
    index, total = map(int, values[0].split("/"))
    if not 1 <= index <= total:
        raise ValueError("--shard needs 1 <= index <= total")
    if "run" not in words or invoked_script(body) != "test":
        raise ValueError("sharded legs must invoke `run test`")
    arguments = words[words.index("run") + 2 :]
    # Matching shard numbers cover a package only when every invocation
    # collects all of its tests. Allow only the shard option; new options
    # need an explicit audit before they can change the CI test selection.
    if arguments not in ([f"--shard={values[0]}"], ["--shard", values[0]]):
        raise ValueError(
            "sharded legs may pass only --shard after `run test`; "
            "extra arguments can omit files or test names"
        )
    return index, total


def audit_shards(
    name: str, legs: list[str], shards: dict[str, tuple[int, int] | None]
) -> list[str]:
    """Require a package's legs to cover its full collection exactly once.

    Args:
        name (str): the claimed package.
        legs (list[str]): the legs claiming it.
        shards (dict[str, tuple[int, int] | None]): each leg's shard.

    Returns:
        A refusal for missing, overlapping or inconsistent shards.
    """
    selected = [shards[leg] for leg in legs]
    parts = [part for part in selected if part is not None]
    if not parts:
        return (
            [DOUBLE_CLAIM.format(name=name, legs=", ".join(sorted(legs)))]
            if len(legs) > 1
            else []
        )
    totals = {total for _, total in parts}
    indices = {index for index, _ in parts}
    if (
        len(parts) != len(selected)
        or len(totals) != 1
        or len(indices) != len(parts)
        or len(parts) != parts[0][1]
    ):
        return [
            f"{name}: legs {', '.join(legs)} must cover every shard exactly "
            "once with the same total and no unsharded run"
        ]
    return []


def audit(
    scripts: dict[str, str],
    declared: list[str],
    packages: set[str],
    known: set[str],
    rest: tuple[str, ...] = (),
) -> list[str]:
    """Compare the two halves of the leg table against the workspace.

    Args:
        scripts (dict[str, str]): leg name to `test:leg:*` script body.
        declared (list[str]): the leg names the workflow matrix runs.
        packages (set[str]): workspace members that declare a test script.
        known (set[str]): every workspace member, testable or not.
        rest (tuple[str, ...]): packages selected by the shared config.

    Returns:
        One human-readable line per disagreement, empty when they agree.
    """
    problems: list[str] = []
    if rest and REST_COMMAND not in scripts.values():
        problems.append(f"restPackages requires exactly `{REST_COMMAND}`")
    for leg in declared:
        if leg not in scripts:
            problems.append(NO_LEG_SCRIPT.format(leg=leg, prefix=LEG_PREFIX))
    for leg in declared:
        body = scripts.get(leg)
        if body is None or body == REST_COMMAND:
            continue
        ran = invoked_script(body)
        if ran != "test":
            problems.append(
                WRONG_VERB.format(
                    prefix=LEG_PREFIX,
                    leg=leg,
                    ran=ran or "no single script (the body chains commands)",
                )
            )
    for leg in scripts:
        if leg not in declared:
            problems.append(SCRIPT_UNUSED.format(prefix=LEG_PREFIX, leg=leg))

    claims: dict[str, list[str]] = {}
    shards: dict[str, tuple[int, int] | None] = {}
    for leg in declared:
        try:
            shards[leg] = shard_of(scripts.get(leg, ""))
        except ValueError as exc:
            problems.append(f"leg {leg!r}: {exc}")
            shards[leg] = None
        seen: set[str] = set()
        body = scripts.get(leg, "")
        tokens = rest if body == REST_COMMAND else FILTER.findall(body)
        for token in tokens:
            if "..." in token:
                problems.append(CLOSURE_FILTER.format(leg=leg, token=token))
            name = package_of(token)
            if name in seen:
                problems.append(DOUBLE_FILTER.format(leg=leg, name=name))
                continue
            seen.add(name)
            claims.setdefault(name, []).append(leg)

    for name, legs in sorted(claims.items()):
        if name not in packages:
            problems.append(
                BAD_PACKAGE.format(
                    legs=", ".join(sorted(legs)),
                    name=name,
                    why=NO_TEST_WHY if name in known else UNKNOWN_WHY,
                )
            )
        else:
            problems.extend(audit_shards(name, legs, shards))
    for name in sorted(packages - set(claims)):
        problems.append(UNCLAIMED.format(name=name))
    return problems
