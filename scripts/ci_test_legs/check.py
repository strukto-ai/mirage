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
import subprocess
import sys
from pathlib import Path
from typing import Any

import yaml
from audits import (
    audit,
    audit_gates,
    audit_invocation,
    audit_packages,
    audit_rest_config,
    audit_rest_inventory,
)
from cases import GROUPS, Fixture
from constants import (
    LEG_PREFIX,
    MATRIX_REF,
    NO_LEG_DIM,
    NO_MATRIX,
    PACKAGES,
    REPO,
    REST_COMMAND,
    REST_CONFIG,
    ROOT_MANIFEST,
    TS_ROOT,
    WORKFLOW,
)


def leg_scripts(manifest: dict[str, Any]) -> dict[str, str]:
    """Read the `test:leg:<name>` scripts out of the root manifest.

    Args:
        manifest (dict[str, Any]): the parsed typescript/package.json.

    Returns:
        A mapping of leg name to the script body that runs it.
    """
    scripts = manifest.get("scripts", {})
    return {
        name[len(LEG_PREFIX) :]: body
        for name, body in scripts.items()
        if name.startswith(LEG_PREFIX)
    }


def test_matrix(workflow: dict[str, Any]) -> dict[str, Any]:
    """Reach the `test` job's matrix, naming the miss if the shape moved.

    Args:
        workflow (dict[str, Any]): the parsed test_typescript.yml.

    Returns:
        The matrix mapping.
    """
    where = str(WORKFLOW.relative_to(REPO))
    node: Any = workflow
    for key in ("jobs", "test", "strategy", "matrix"):
        if not isinstance(node, dict) or key not in node:
            raise SystemExit(NO_MATRIX.format(file=where, key=key))
        node = node[key]
    # The loop proves each container it descends INTO is a mapping, never
    # the value it lands on, so a `matrix:` written as a list reached the
    # `leg` test as a list and reported a missing dimension instead of a
    # moved shape.
    if not isinstance(node, dict):
        raise SystemExit(NO_MATRIX.format(file=where, key="matrix"))
    if "leg" not in node:
        raise SystemExit(NO_LEG_DIM.format(file=where))
    return node


def gated_steps(workflow: dict[str, Any]) -> dict[str, list[str]]:
    """Map each `matrix.<key>` a step's `if:` reads to the steps reading it.

    Args:
        workflow (dict[str, Any]): the parsed test_typescript.yml.

    Returns:
        A mapping of matrix key to the names of the steps gated on it.
    """
    gated: dict[str, list[str]] = {}
    for step in workflow["jobs"]["test"].get("steps", []):
        for key in MATRIX_REF.findall(str(step.get("if", ""))):
            gated.setdefault(key, []).append(step.get("name", "<unnamed>"))
    return gated


def package_members() -> dict[str, tuple[str, str | None]]:
    """Read each `typescript/packages/*` member once.

    Returns:
        Directory name to package name and its test script.
    """
    members: dict[str, tuple[str, str | None]] = {}
    for manifest in sorted(PACKAGES.glob("*/package.json")):
        data = json.loads(manifest.read_text())
        members[manifest.parent.name] = (
            data["name"],
            data.get("scripts", {}).get("test"),
        )
    return members


VITEST_INSPECT = """
import { createVitest, parseCLI } from 'vitest/node'

const { options } = parseCLI(['vitest', 'run', ...process.argv.slice(1)])
const vitest = await createVitest('test', options)
try {
  // Compare execution settings separately from root-specific paths,
  // the random API token and the file inventory.
  const {
    root, config, c, api, cache, attachmentsDir, include, coverage, ...settings
  } = vitest.config
  // Vitest automatically excludes the config and the test globs from coverage.
  const { include: sources, exclude, ...coverageOptions } = coverage
  settings['coverage.include'] = sources ?? []
  settings['coverage.exclude'] = exclude.filter(
    glob => glob !== config && !include.includes(glob)
  )
  settings.coverage = coverageOptions
  const specs = await vitest.globTestSpecifications()
  const files = specs.map(spec => spec.moduleId)
  console.log(JSON.stringify({ files, settings }, (_, value) =>
    value instanceof RegExp || typeof value === 'function' ? String(value) : value
  ))
} finally {
  await vitest.close()
}
"""


def inspect_vitest(
    directory: Path, *options: str
) -> tuple[list[str], dict[str, Any]]:
    """Resolve the CI options and collect files without executing tests.

    Args:
        directory (Path): directory where Vitest loads its config.
        *options (str): Vitest run arguments.

    Returns:
        Workspace-relative test paths and resolved execution settings.
    """
    where = str(directory.relative_to(REPO))
    try:
        result = subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                VITEST_INSPECT,
                "--",
                *options,
            ],
            cwd=directory,
            capture_output=True,
            text=True,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        detail = exc.stderr.strip() or exc.stdout.strip()
        raise ValueError(
            f"Vitest inspection failed in {where} (exit {exc.returncode})\n{detail}"
        ) from exc
    except OSError as exc:
        raise ValueError(f"Cannot start Vitest in {where}: {exc}") from exc
    try:
        data = json.loads(result.stdout)
        files = [
            Path(file).resolve().relative_to(TS_ROOT).as_posix()
            for file in data["files"]
        ]
    except (ValueError, TypeError, KeyError) as exc:
        raise ValueError(
            f"Invalid Vitest inventory in {where}: {exc}"
        ) from exc
    if not files:
        raise ValueError(f"Vitest collected no files in {where}")
    return files, data["settings"]


def run_cases(label: str, cases: tuple[Fixture, ...]) -> int:
    """Run one group of selftest fixtures.

    Args:
        label (str): the group name, printed as a heading.
        cases (tuple[Fixture, ...]): the fixtures in that group.

    Returns:
        The number of fixtures that did not behave as expected.
    """
    failures = 0
    print(f"  {label}")
    for case in cases:
        problems = case.problems()
        hit = any(case.expect in problem for problem in problems)
        if (hit and case.expect) or (not problems and not case.expect):
            print(f"    ok   {case.name}")
            continue
        failures += 1
        want = (
            f"a problem containing {case.expect!r}" if case.expect else "none"
        )
        print(f"    FAIL {case.name}: expected {want}, got {problems}")
    return failures


def selftest() -> int:
    """Prove each refusal fires before trusting the gate to be silent.

    Returns:
        0 when every fixture is classified as expected.
    """
    failures = sum(run_cases(label, cases) for label, cases in GROUPS)
    if failures:
        print(
            f"\n{failures} selftest case(s) failed; the gate cannot see a "
            f"drift it claims to cover."
        )
        return 1
    total = sum(len(cases) for _, cases in GROUPS)
    print(f"\nselftest OK: {total} drift shapes covered")
    return 0


def main() -> int:
    """Fail when the CI leg table and the workspace have drifted apart.

    The package scripts declare the selections, the workflow matrix
    decides which of them run, and Vitest collects the files for the
    consolidated leg.

    Returns:
        0 when the running legs cover every package exactly once and
        the consolidated leg matches its packages' inventories, else 1.
    """
    if "--selftest" in sys.argv[1:]:
        return selftest()

    workflow = yaml.safe_load(WORKFLOW.read_text())
    matrix = test_matrix(workflow)
    manifest = json.loads(ROOT_MANIFEST.read_text())
    scripts = leg_scripts(manifest)
    declared = list(matrix["leg"])
    folders = package_members()
    rest_folders = manifest["restPackages"]
    members = dict(folders.values())
    packages = {name for name, script in members.items() if script}
    rest = tuple(
        folders[folder][0] if folder in folders else f"packages/{folder}"
        for folder in rest_folders
    )
    problems = audit(scripts, declared, packages, set(members), rest)
    problems += audit_gates(matrix, gated_steps(workflow))
    invocation, options = audit_invocation(workflow["jobs"]["test"])
    problems += invocation
    problems += audit_packages(members, rest)
    if not problems and REST_COMMAND in scripts.values():
        try:
            consolidated, shared = inspect_vitest(
                TS_ROOT, "--config", REST_CONFIG, *options
            )
            standalone = []
            configs = {}
            for folder in rest_folders:
                files, configs[folder] = inspect_vitest(
                    PACKAGES / folder, *options
                )
                standalone.extend(files)
            problems += audit_rest_config(shared, configs)
            problems += audit_rest_inventory(standalone, consolidated)
            if not problems:
                print(
                    f"ok: rest matches all {len(consolidated)} test files "
                    f"from {len(rest_folders)} packages exactly once"
                )
        except ValueError as exc:
            problems.append(str(exc))
    if problems:
        print("TypeScript CI test leg audit failed:")
        for problem in problems:
            print(f"  - {problem}")
        return 1
    print(
        f"ok: every workspace package with a test script "
        f"({len(packages)}) is covered exactly once across "
        f"{len(declared)} legs ({', '.join(declared)})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
