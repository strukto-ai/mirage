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

import dataclasses
from typing import Any

from audits import (
    audit,
    audit_gates,
    audit_invocation,
    audit_packages,
    audit_rest_config,
    audit_rest_inventory,
)
from constants import REST_COMMAND

CORE = "@struktoai/mirage-core"
NODE = "@struktoai/mirage-node"
DSH = "@struktoai/mirage-dsh"
BOTH = {CORE, NODE}
AB = ["a", "b"]
MATRIX = {"node-version": ["24"], "leg": ["core", "cli", "server"]}
LIVE = "pnpm run test:leg:${{ matrix.leg }}"


@dataclasses.dataclass(frozen=True, kw_only=True)
class Fixture:
    """A made-up repo and the refusal it has to produce.

    `expect` is the answer key: a substring the refusal must contain, or
    empty for a fixture the gate has to pass in silence.
    """

    name: str
    expect: str = ""

    def problems(self) -> list[str]:
        """Run the audit this fixture exercises.

        Returns:
            Every refusal the audit produced for this fixture.
        """
        raise NotImplementedError


@dataclasses.dataclass(frozen=True, kw_only=True)
class LegCase(Fixture):
    """A leg table, against the workspace it claims to cover.

    The defaults are the healthy two-leg repo, so a fixture spells out
    only what it breaks. `tested` is the packages that have a `test`
    script and `known` is every package that exists: a name in neither is
    a typo, one in `known` alone is a package that lost its script.
    """

    scripts: dict[str, str]
    rest: tuple[str, ...] = ()
    declared: list[str] = dataclasses.field(default_factory=AB.copy)
    tested: set[str] = dataclasses.field(default_factory=BOTH.copy)
    known: set[str] = dataclasses.field(default_factory=BOTH.copy)

    def problems(self) -> list[str]:
        """Audit the leg table.

        Returns:
            Every refusal `audit` produced for this fixture.
        """
        return audit(
            self.scripts, self.declared, self.tested, self.known, self.rest
        )


@dataclasses.dataclass(frozen=True, kw_only=True)
class GateCase(Fixture):
    """Matrix include rows, against the steps whose `if:` reads them."""

    include: list[dict[str, Any]]
    gated: dict[str, list[str]]

    def problems(self) -> list[str]:
        """Audit the include rows against the gated steps.

        Returns:
            Every refusal `audit_gates` produced for this fixture.
        """
        return audit_gates({**MATRIX, "include": self.include}, self.gated)


@dataclasses.dataclass(frozen=True, kw_only=True)
class InvocationCase(Fixture):
    """A `test` job, against the leg script it is supposed to run."""

    job: dict[str, Any]

    def problems(self) -> list[str]:
        """Audit the job's invocation of the selected leg.

        Returns:
            Every refusal `audit_invocation` produced for this fixture.
        """
        problems, _ = audit_invocation(self.job)
        return problems


@dataclasses.dataclass(frozen=True, kw_only=True)
class PackageCase(Fixture):
    """Workspace members, against whether each declares a `test` script."""

    members: dict[str, str | None]
    rest: tuple[str, ...] = ()

    def problems(self) -> list[str]:
        """Audit the members for a missing `test` script.

        Returns:
            Every refusal `audit_packages` produced for this fixture.
        """
        return audit_packages(self.members, self.rest)


@dataclasses.dataclass(frozen=True, kw_only=True)
class ConfigCase(Fixture):
    """Overrides to a shared Vitest config and one standalone package."""

    shared: dict[str, Any] = dataclasses.field(default_factory=dict)
    package: dict[str, Any] = dataclasses.field(default_factory=dict)

    def problems(self) -> list[str]:
        """Check the resolved settings for lost execution requirements.

        Returns:
            Every refusal from the configuration audit.
        """
        base = {
            "isolate": True,
            "globalSetup": [],
            "environment": "node",
            "testTimeout": 5000,
            "hookTimeout": 10000,
        }
        return audit_rest_config(
            {
                **base,
                "coverage.include": ["packages/node/src/**/*.ts"],
                "globalSetup": ["simworld.ts"],
                "testTimeout": 15000,
                "hookTimeout": 65000,
                **self.shared,
            },
            {"node": {**base, **self.package}},
        )


@dataclasses.dataclass(frozen=True, kw_only=True)
class InventoryCase(Fixture):
    """Test files collected by package configs and the shared config."""

    standalone: list[str]
    consolidated: list[str]

    def problems(self) -> list[str]:
        """Compare the file inventories.

        Returns:
            Every refusal `audit_rest_inventory` produced for this fixture.
        """
        return audit_rest_inventory(self.standalone, self.consolidated)


CLEAN = {"a": f"--filter {CORE} run test", "b": f"--filter {NODE} run test"}
WORKSPACE = {**CLEAN, "b": REST_COMMAND}
LEG_CASES = (
    LegCase(name="shared workspace", scripts=WORKSPACE, rest=(NODE,)),
    LegCase(
        name="workspace misses a package",
        scripts=WORKSPACE,
        expect="claimed by no leg",
    ),
    LegCase(
        name="workspace repeats a package",
        scripts=WORKSPACE,
        rest=(NODE, NODE),
        expect="more than once",
    ),
    LegCase(
        name="workspace overlaps a filtered leg",
        scripts=WORKSPACE,
        rest=(CORE, NODE),
        expect="more than one leg",
    ),
    LegCase(
        name="workspace command narrows the collection",
        scripts={**CLEAN, "b": f"{REST_COMMAND} --project=shared"},
        rest=(NODE,),
        expect="claimed by no leg",
    ),
    LegCase(
        name="rest script filters test names",
        scripts={**CLEAN, "b": f"{REST_COMMAND} --testNamePattern=none"},
        rest=(NODE,),
        expect="restPackages requires exactly",
    ),
    LegCase(name="clean table", scripts=CLEAN),
    LegCase(
        name="package claimed by no leg",
        scripts={"a": CLEAN["a"]},
        declared=["a"],
        expect="claimed by no leg",
    ),
    LegCase(
        name="package claimed twice",
        scripts={**CLEAN, "b": f"--filter {CORE} --filter {NODE} run test"},
        expect="more than one leg",
    ),
    LegCase(
        name="filter names a package that does not exist",
        scripts={**CLEAN, "a": f"{CLEAN['a']} --filter @struktoai/ghost"},
        expect="is not a workspace package",
    ),
    LegCase(
        name="filter names a package that lost its test script",
        scripts={**CLEAN, "a": f"--filter {CORE} --filter {DSH} run test"},
        known=BOTH | {DSH},
        expect="declares no `test` script",
    ),
    LegCase(
        name="script the matrix never runs",
        scripts=CLEAN,
        declared=["a"],
        expect="is never run",
    ),
    LegCase(
        name="matrix leg with no script",
        scripts={"a": f"--filter {CORE} --filter {NODE} run test"},
        expect="has no test:leg:b",
    ),
    LegCase(
        name="leg script runs the wrong verb",
        scripts={**CLEAN, "a": f"--filter {CORE} run build"},
        expect="not `test`",
    ),
    LegCase(
        name="ellipsis selector",
        scripts={**CLEAN, "a": f"--filter {CORE}... run test"},
        expect="dependency closure",
    ),
    LegCase(
        name="same package filtered twice in one leg",
        scripts={**CLEAN, "a": f"--filter {CORE} --filter {CORE} run test"},
        expect="more than once",
    ),
    LegCase(
        name="--filter=name is read, not missed",
        scripts={**CLEAN, "a": f"--filter={CORE} run test"},
    ),
    LegCase(
        name="a quoted name is read, not reported stale",
        scripts={
            "a": f"--filter '{CORE}' run test",
            "b": f'--filter "{NODE}" run test',
        },
    ),
)

TYPECHECK = {"typecheck": ["Typecheck"]}
EXAMPLES = {"examples": ["Examples"]}
SHARDED = {
    "a": f"--filter {CORE} run test --shard=1/2",
    "b": f"--filter {CORE} run test --shard=2/2",
    "c": f"--filter {NODE} run test",
}
CORE_SHARDS = {
    f"core-{index}": f"pnpm -r --filter {CORE} run test --shard={index}/4"
    for index in range(1, 5)
}
FOUR_SHARDS = {**CORE_SHARDS, "rest": REST_COMMAND}
SHARD_CASES = (
    LegCase(
        name="four core shards and a consolidated leg",
        scripts=FOUR_SHARDS,
        declared=list(FOUR_SHARDS),
        rest=(NODE,),
    ),
    LegCase(
        name="core's fourth shard is absent",
        scripts=FOUR_SHARDS,
        declared=[leg for leg in FOUR_SHARDS if leg != "core-4"],
        rest=(NODE,),
        expect="every shard exactly once",
    ),
    LegCase(
        name="complete shards and an unsharded package",
        scripts=SHARDED,
        declared=list(SHARDED),
    ),
    LegCase(
        name="space-separated shard flag",
        scripts={**CLEAN, "a": f"{CLEAN['a']} --shard 1/1"},
    ),
    LegCase(
        name="shards select different file collections",
        scripts={
            **SHARDED,
            "a": f"--filter {CORE} run test shell --shard=1/2",
            "b": f"--filter {CORE} run test runtime --shard=2/2",
        },
        declared=list(SHARDED),
        expect="only --shard",
    ),
    LegCase(
        name="shards select the same incomplete file collection",
        scripts={
            **SHARDED,
            "a": f"{SHARDED['a']} shell",
            "b": f"{SHARDED['b']} shell",
        },
        declared=list(SHARDED),
        expect="only --shard",
    ),
    *(
        LegCase(
            name=f"shard narrows its test selection: {arguments}",
            scripts={**SHARDED, "a": f"{SHARDED['a']} {arguments}"},
            declared=list(SHARDED),
            expect="only --shard",
        )
        for arguments in (
            "--testNamePattern=matches",
            '--testNamePattern "matches a name"',
            '-t "matches a name"',
            "--exclude=src/runtime/**",
            "--changed",
            "--project=unit",
        )
    ),
    LegCase(
        name="missing shard",
        scripts={**CLEAN, "a": SHARDED["a"]},
        expect="every shard exactly once",
    ),
    LegCase(
        name="duplicated shard",
        scripts={**SHARDED, "b": SHARDED["a"]},
        declared=list(SHARDED),
        expect="every shard exactly once",
    ),
    LegCase(
        name="inconsistent shard totals",
        scripts={**SHARDED, "b": SHARDED["b"].replace("2/2", "2/3")},
        declared=list(SHARDED),
        expect="every shard exactly once",
    ),
    LegCase(
        name="unsharded and sharded runs of the same package",
        scripts={**SHARDED, "d": CLEAN["a"]},
        declared=[*SHARDED, "d"],
        expect="no unsharded run",
    ),
    *(
        LegCase(
            name=f"invalid shard flag: {flag}",
            scripts={**CLEAN, "a": f"{CLEAN['a']} {flag}"},
            expect="--shard",
        )
        for flag in (
            "--shard=0/2",
            "--shard=3/2",
            "--shard=1/0",
            "--shard=one/two",
            "--shard",
            "--shard=1/2 --shard=2/2",
        )
    ),
)

REST_SHARDS = {
    "a": CLEAN["a"],
    "rest-1": f"{REST_COMMAND} --shard=1/2",
    "rest-2": f"{REST_COMMAND} --shard=2/2",
}
REST_SHARD_CASES = (
    LegCase(
        name="two rest shards cover the shared collection",
        scripts=REST_SHARDS,
        declared=list(REST_SHARDS),
        rest=(NODE, DSH),
        tested=BOTH | {DSH},
        known=BOTH | {DSH},
    ),
    LegCase(
        name="space-separated rest shard flag",
        scripts={**REST_SHARDS, "rest-2": f"{REST_COMMAND} --shard 2/2"},
        declared=list(REST_SHARDS),
        rest=(NODE,),
    ),
    LegCase(
        name="matrix omits one rest shard",
        scripts=REST_SHARDS,
        declared=["a", "rest-1"],
        rest=(NODE,),
        expect="every shard exactly once",
    ),
    LegCase(
        name="matrix omits both rest shards",
        scripts={**REST_SHARDS, **CLEAN},
        rest=(NODE,),
        expect="restPackages requires exactly",
    ),
    LegCase(
        name="one rest shard uses a different Vitest config",
        scripts={
            **REST_SHARDS,
            "rest-2": "vitest run --config other.config.ts --shard=2/2",
        },
        declared=list(REST_SHARDS),
        rest=(NODE,),
        expect="leg 'rest-2': rest must run",
    ),
    LegCase(
        name="filtered and rest legs attempt complementary shards",
        scripts={
            "a": f"--filter {CORE} --filter {NODE} run test --shard=1/2",
            "b": REST_SHARDS["rest-2"],
        },
        rest=(CORE, NODE),
        expect="claimed by more than one leg family",
    ),
    *(
        LegCase(
            name=f"rest shard coverage: {label}",
            scripts={**REST_SHARDS, "rest-2": f"{REST_COMMAND}{suffix}"},
            declared=list(REST_SHARDS),
            rest=(NODE,),
            expect="every shard exactly once",
        )
        for label, suffix in (
            ("duplicate", " --shard=1/2"),
            ("inconsistent totals", " --shard=2/3"),
            ("mixed with unsharded invocation", ""),
        )
    ),
    *(
        LegCase(
            name=f"invalid rest shard: {flags}",
            scripts={**REST_SHARDS, "rest-2": f"{REST_COMMAND} {flags}"},
            declared=list(REST_SHARDS),
            rest=(NODE,),
            expect=f"leg 'rest-2': {message}",
        )
        for flags, message in (
            ("--shard=0/2", "--shard needs"),
            ("--shard=3/2", "--shard needs"),
            ("--shard=1/0", "--shard needs"),
            ("--shard=one/two", "expected --shard"),
            ("--shard", "may pass only --shard"),
            ("--shard=1/2 --shard=2/2", "may pass only --shard"),
            ("--shard=2/2 --testNamePattern=unit", "may pass only --shard"),
            ("--shard=2/2 --project=unit", "may pass only --shard"),
            ("--shard=2/2 --exclude=src/**", "may pass only --shard"),
            ("--shard=2/2 src/file.test.ts", "may pass only --shard"),
            ("--shard=2/2 && true", "may pass only --shard"),
        )
    ),
)
GATE_CASES = (
    GateCase(
        name="every gated key is set",
        include=[
            {"leg": "cli", "typecheck": True},
            {"leg": "server", "examples": True},
        ],
        gated={**TYPECHECK, **EXAMPLES},
    ),
    GateCase(
        name="a gated key no include row sets",
        include=[],
        gated=EXAMPLES,
        expect="skipped on every leg",
    ),
    GateCase(
        name="a gated key set to false",
        include=[{"leg": "cli", "typecheck": False}],
        gated=TYPECHECK,
        expect="falsy value",
    ),
    GateCase(
        name="a gated key set to an empty string",
        include=[{"leg": "cli", "examples": ""}],
        gated=EXAMPLES,
        expect="falsy value",
    ),
    GateCase(
        name="an include row for an undeclared leg",
        include=[{"leg": "ghost", "examples": True}],
        gated=EXAMPLES,
        expect="matches no declared leg",
    ),
)

DEAD = "no step runs"
INVOCATION_CASES = (
    InvocationCase(
        name="implicit run with coverage arguments",
        job={
            "steps": [
                {
                    "run": LIVE.replace(" run ", " ")
                    + " --coverage.enabled --coverage.reporter=json"
                    " --coverage.include='src/**/*.ts'"
                }
            ]
        },
    ),
    *(
        InvocationCase(
            name=f"workflow filters the leg: {args}",
            job={"steps": [{"run": f"{LIVE} --coverage.enabled {args}"}]},
            expect="only coverage options",
        )
        for args in (
            '-t "one test"',
            "--testNamePattern=none",
            "--exclude=src/**",
            "--changed",
            "--project=node",
            "--shard=1/2",
            "--bail",
            "src/only.test.ts",
            "|| true",
            "--coverage.enabled;true",
            "--coverage.exclude=ignored# --testNamePattern=none",
            "# --testNamePattern=none",
        )
    ),
    InvocationCase(
        name="multiline leg invocation",
        job={
            "steps": [
                {
                    "run": f"{LIVE} --coverage.enabled \\\n  --testNamePattern=none"
                }
            ]
        },
        expect="single line",
    ),
    InvocationCase(
        name="bad shell quoting",
        job={"steps": [{"run": LIVE + " 'oops"}]},
        expect="invalid leg invocation",
    ),
    InvocationCase(
        name="two leg invocations",
        job={"steps": [{"run": LIVE}, {"run": LIVE}]},
        expect="multiple live",
    ),
    InvocationCase(
        name="hardcoded leg with matrix in comment",
        job={"steps": [{"run": "pnpm run test:leg:rest # " + LIVE}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="a step runs the selected leg", job={"steps": [{"run": LIVE}]}
    ),
    InvocationCase(
        name="no step runs any leg",
        job={"steps": [{"run": "pnpm -r build"}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="a step hardcodes one leg",
        job={"steps": [{"run": "pnpm run test:leg:core"}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="the step is allowed to fail",
        job={"steps": [{"run": LIVE, "continue-on-error": True}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="the step is turned off with if: false",
        job={"steps": [{"run": LIVE, "if": False}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="the step is turned off with ${{ false }}",
        job={"steps": [{"run": LIVE, "if": "${{ false }}"}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="the leg is only named in a comment",
        job={"steps": [{"run": f"# {LIVE}\necho skipped"}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="the leg is only echoed, not run",
        job={"steps": [{"run": f'echo "{LIVE}"'}]},
        expect=DEAD,
    ),
    InvocationCase(
        name="the whole job is allowed to fail",
        job={"continue-on-error": True, "steps": [{"run": LIVE}]},
        expect="continue-on-error: true",
    ),
)

PACKAGE_CASES = (
    PackageCase(
        name="rest bypasses the package generator",
        members={"a": "node embed.mjs && vitest run"},
        rest=("a",),
        expect="requires exactly",
    ),
    PackageCase(
        name="every package has a test",
        members={"a": "build && vitest run", "b": "vitest run"},
        rest=("b",),
    ),
    PackageCase(
        name="a package with no test script",
        members={"a": "vitest run", "b": None},
        expect="declares no `test` script",
    ),
)

CONFIG_CASES = (
    ConfigCase(name="shared lazy setup and longer deadlines"),
    ConfigCase(
        name="shared uses all runner cores when packages leave maxWorkers unset",
        shared={"maxWorkers": 4},
    ),
    ConfigCase(
        name="rest sets invalid maxWorkers",
        shared={"maxWorkers": 0},
        expect="maxWorkers",
    ),
    ConfigCase(
        name="rest overrides explicit standalone maxWorkers",
        shared={"maxWorkers": 4},
        package={"maxWorkers": 1},
        expect="maxWorkers",
    ),
    *(
        ConfigCase(name=f"rest changes {key}", shared={key: value}, expect=key)
        for key, value in (
            ("testNamePattern", "/never/"),
            ("isolate", False),
            ("passWithNoTests", True),
            ("changed", True),
            ("shard", {"index": 1, "count": 2}),
            ("projects", ["subset"]),
            ("related", ["file.ts"]),
            ("project", ["node"]),
            ("tagsFilter", ["fast"]),
            ("standalone", True),
            ("bail", 1),
            ("dangerouslyIgnoreUnhandledErrors", True),
            ("coverage.include", ["packages/browser/src/**/*.ts"]),
        )
    ),
    *(
        ConfigCase(
            name=f"rest loses standalone {key}",
            package={key: value},
            expect=key,
        )
        for key, value in (
            ("coverage.include", ["src/**/*.ts", "lib/**/*.ts"]),
            ("coverage.exclude", ["src/skip.ts"]),
            ("setupFiles", ["setup.ts"]),
            ("environment", "jsdom"),
            ("fileParallelism", False),
            ("env", {"EXTRA": "1"}),
            ("testNamePattern", "/only/"),
            ("globalSetup", ["other.ts"]),
            ("testTimeout", 20000),
            ("hookTimeout", 70000),
        )
    ),
)

NODE_TEST = "packages/node/src/index.test.ts"
DSH_TEST = "packages/dsh/src/text.test.ts"
CORE_TEST = "packages/core/src/types.test.ts"
INVENTORY_CASES = (
    InventoryCase(
        name="same files in a different order",
        standalone=[NODE_TEST, DSH_TEST],
        consolidated=[DSH_TEST, NODE_TEST],
    ),
    InventoryCase(
        name="a listed package loses a test",
        standalone=[NODE_TEST, DSH_TEST],
        consolidated=[NODE_TEST],
        expect=f"rest omits {DSH_TEST}",
    ),
    InventoryCase(
        name="the shared config pulls in a file from the core leg",
        standalone=[NODE_TEST, DSH_TEST],
        consolidated=[NODE_TEST, DSH_TEST, CORE_TEST],
        expect=f"rest includes unexpected file {CORE_TEST}",
    ),
    InventoryCase(
        name="two shared projects collect the same test file",
        standalone=[NODE_TEST, DSH_TEST],
        consolidated=[NODE_TEST, DSH_TEST, DSH_TEST],
        expect=f"rest collects {DSH_TEST} 2 times",
    ),
    InventoryCase(
        name="the same duplicate appears in both inventories",
        standalone=[NODE_TEST, DSH_TEST, DSH_TEST],
        consolidated=[NODE_TEST, DSH_TEST, DSH_TEST],
        expect=f"standalone collection collects {DSH_TEST} 2 times",
    ),
)

GROUPS: tuple[tuple[str, tuple[Fixture, ...]], ...] = (
    ("leg table", LEG_CASES),
    ("shard coverage", SHARD_CASES),
    ("rest shard coverage", REST_SHARD_CASES),
    ("matrix gates", GATE_CASES),
    ("invocation", INVOCATION_CASES),
    ("packages", PACKAGE_CASES),
    ("rest config", CONFIG_CASES),
    ("rest inventory", INVENTORY_CASES),
)
