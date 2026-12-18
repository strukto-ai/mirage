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
from collections.abc import Sequence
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
    REST_OVERLAP,
    REST_WORDS,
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


def invoked_script(body: str, words: list[str]) -> str | None:
    """Name the npm script a leg body actually runs.

    Tokenised rather than pattern-matched: `-` and `:` are regex word
    boundaries, so a pattern loose enough to accept the repo's own
    `pnpm ... test` spelling also accepts `run test:unit`. A chained body
    returns None rather than being segmented, since the point is to name
    one script.

    Args:
        body (str): the script body from typescript/package.json.
        words (list[str]): the script's shell words.

    Returns:
        The script name, or None when the body chains or invokes nothing.
    """
    if any(sep in body for sep in ("&&", ";", "|")):
        return None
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


def parse_shard(arguments: list[str]) -> tuple[int, int]:
    """Read one Vitest shard option and refuse any extra arguments.

    Args:
        arguments (list[str]): arguments following the runner command.

    Returns:
        The one-based index and total.
    """
    match arguments:
        case [option] if option.startswith("--shard="):
            value = option.removeprefix("--shard=")
        case ["--shard", value]:
            pass
        case _:
            raise ValueError(
                "may pass only --shard=index/total or --shard index/total"
            )
    if not re.fullmatch(r"[0-9]+/[0-9]+", value):
        raise ValueError("expected --shard=index/total")
    index, total = map(int, value.split("/"))
    if not 1 <= index <= total:
        raise ValueError("--shard needs 1 <= index <= total")
    return index, total


def package_shard(
    words: list[str], script: str | None
) -> tuple[int, int] | None:
    """Read a package leg's optional Vitest shard.

    Args:
        words (list[str]): the script's shell words.
        script (str | None): the package script invoked by the leg.

    Returns:
        The one-based index and total, or None for an unsharded run.
    """
    shard_position = next(
        (
            index
            for index, word in enumerate(words)
            if word == "--shard" or word.startswith("--shard=")
        ),
        None,
    )
    if shard_position is None:
        return None
    if "run" not in words or script != "test":
        raise ValueError("sharded legs must invoke `run test`")
    start = words.index("run") + 2
    if shard_position < start:
        raise ValueError("sharded legs may pass only --shard after `run test`")
    return parse_shard(words[start:])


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
    for leg in scripts:
        if leg not in declared:
            problems.append(SCRIPT_UNUSED.format(prefix=LEG_PREFIX, leg=leg))

    claims: dict[str, list[str]] = {}
    shards: dict[str, tuple[int, int] | None] = {}
    rest_legs: list[str] = []
    for leg in declared:
        if leg not in scripts:
            problems.append(NO_LEG_SCRIPT.format(leg=leg, prefix=LEG_PREFIX))
            continue
        body = scripts[leg]
        tokens: Sequence[str]
        try:
            words = shlex.split(body)
            if words and words[0] == REST_WORDS[0]:
                if words[: len(REST_WORDS)] != REST_WORDS or any(
                    newline in body for newline in ("\n", "\r")
                ):
                    raise ValueError(f"rest must run `{REST_COMMAND}`")
                arguments = words[len(REST_WORDS) :]
                shards[leg] = parse_shard(arguments) if arguments else None
                rest_legs.append(leg)
                tokens = rest
            else:
                ran = invoked_script(body, words)
                if ran != "test":
                    problems.append(
                        WRONG_VERB.format(
                            prefix=LEG_PREFIX,
                            leg=leg,
                            ran=ran
                            or "no single script (the body chains commands)",
                        )
                    )
                shards[leg] = package_shard(words, ran)
                tokens = FILTER.findall(body)
        except ValueError as exc:
            problems.append(f"leg {leg!r}: {exc}")
            continue
        seen: set[str] = set()
        for token in tokens:
            if "..." in token:
                problems.append(CLOSURE_FILTER.format(leg=leg, token=token))
            name = package_of(token)
            if name in seen:
                problems.append(DOUBLE_FILTER.format(leg=leg, name=name))
                continue
            seen.add(name)
            claims.setdefault(name, []).append(leg)

    if rest and not rest_legs:
        problems.append(
            f"restPackages requires exactly `{REST_COMMAND}` with optional --shard"
        )
    problems.extend(audit_shards("rest", rest_legs, shards))
    rest_leg_set = set(rest_legs)
    for name, legs in sorted(claims.items()):
        if name not in packages:
            problems.append(
                BAD_PACKAGE.format(
                    legs=", ".join(sorted(legs)),
                    name=name,
                    why=NO_TEST_WHY if name in known else UNKNOWN_WHY,
                )
            )
        elif rest_leg_set.isdisjoint(legs):
            problems.extend(audit_shards(name, legs, shards))
        elif filtered := sorted(set(legs) - rest_leg_set):
            problems.append(
                REST_OVERLAP.format(
                    name=name,
                    rest=", ".join(rest_legs),
                    filtered=", ".join(filtered),
                )
            )
    for name in sorted(packages - set(claims)):
        problems.append(UNCLAIMED.format(name=name))
    return problems
