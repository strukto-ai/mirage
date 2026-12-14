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
"""Let a push to main skip the job groups a pull request ran on the same tree.

A pull request run tests the pull request merged into main. When main has not
moved by the time it merges, the push holds that same tree, and a job the
pull request ran and passed would only run again on the same files. `record`
runs in a pull request's `changes` job and keeps the tree and the groups its
path filters selected. `lookup` runs in the same job on a push to main and
names the groups a green record of main's tree covers; everything else runs
as it always has. A group the pull request's filters left out never counts,
so main still runs it.

A record is what a pull request's own run wrote, so `lookup` takes one only
from a green run of the pull request the push merged, at the commit it
merged at, which GitHub's own data names. A push that changes this script
or `.github/` skips nothing, so the record it reads was written by the
script and workflows main already held.
"""

import argparse
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path
from typing import Any

GROUPS = (
    "battery",
    "cloudflare",
    "database",
    "fuse",
    "hit",
    "hosting",
    "installer",
    "observability",
    "runtime",
    "shared_full",
    "ts",
)
NO_SKIP_PATHS = (
    "python/uv.lock",
    "typescript/pnpm-lock.yaml",
    ".github",
    "scripts/ci_tested_tree.py",
)
RECORD_FILE = "record.json"
NO_COMMIT = "0" * 40
FILTER_EXTRAS = ("changes",)
FILTER_EXTRA_SUFFIXES = ("_count", "_files")


def output_of(*argv: str) -> bytes:
    """Run a program and return what it wrote to stdout.

    Args:
        argv (str): the program and its arguments.

    Returns:
        The bytes of its stdout.
    """
    return subprocess.run(argv, check=True, capture_output=True).stdout


def api(path: str) -> Any:
    """Read one GitHub API resource as JSON.

    Args:
        path (str): the path after the API root.

    Returns:
        The decoded body.
    """
    return json.loads(output_of("gh", "api", path))


def tree_of(commit: str) -> str:
    """Name the tree a commit holds.

    Args:
        commit (str): a commit the checkout has.

    Returns:
        The tree's hash.
    """
    return output_of("git", "rev-parse", f"{commit}^{{tree}}").decode().strip()


def workflow_file(workflow_ref: str) -> str:
    """Take the workflow's path out of `GITHUB_WORKFLOW_REF`.

    Args:
        workflow_ref (str): `owner/repo/.github/workflows/x.yml@refs/...`.

    Returns:
        The path from the repository root, as the runs API reports it.
    """
    return workflow_ref.split("@", 1)[0].split("/", 2)[2]


def record_name(workflow: str, tree: str) -> str:
    """Name the artifact that holds a workflow's record of a tree.

    Args:
        workflow (str): the workflow's path.
        tree (str): the tree's hash.

    Returns:
        The artifact name, the same for every run that tests this tree.
    """
    return f"tested-{Path(workflow).stem}-{tree}"


def groups_that_ran(outputs: dict[str, str]) -> list[str]:
    """Read the groups a pull request's path filter selected.

    Args:
        outputs (dict[str, str]): the filter step's outputs.

    Returns:
        The names whose filter matched.
    """
    names = {
        name
        for name in outputs
        if name not in FILTER_EXTRAS
        and not name.endswith(FILTER_EXTRA_SUFFIXES)
    }
    unknown = sorted(names - set(GROUPS))
    if unknown:
        raise SystemExit(
            f"no output for {', '.join(unknown)}: add it to GROUPS here and to "
            "the outputs of .github/actions/tested-tree/action.yml"
        )
    return sorted(name for name in names if outputs[name] == "true")


def merged_head(pulls: list[dict[str, Any]], commit: str) -> str | None:
    """Find the last commit of the pull request that merged as a commit.

    Args:
        pulls (list[dict[str, Any]]): the pull requests the API ties to it.
        commit (str): the commit main holds.

    Returns:
        That pull request's head, or None when none merged as this commit.
    """
    for pull in pulls:
        if pull.get("merged_at") and pull.get("merge_commit_sha") == commit:
            head: str = pull["head"]["sha"]
            return head
    return None


def refusal(
    run: dict[str, Any], repository: str, workflow: str, head: str
) -> str | None:
    """Say why a run does not prove a tree was tested.

    Args:
        run (dict[str, Any]): the run as the API reports it.
        repository (str): this repository, `owner/name`.
        workflow (str): the workflow that is asking.
        head (str): the last commit of the pull request the push merged.

    Returns:
        The reason, or None when the run counts.
    """
    if run.get("head_sha") != head:
        return (
            f"it ran {run.get('head_sha')}, and the pull request merged "
            f"at {head}"
        )
    if run.get("event") != "pull_request":
        return f"a {run.get('event')} run"
    if run.get("conclusion") != "success":
        return f"its conclusion is {run.get('conclusion')}"
    if run.get("path") != workflow:
        return f"a run of {run.get('path')}"
    branch_in = (run.get("head_repository") or {}).get("full_name")
    if branch_in != repository:
        return f"its branch is in {branch_in}"
    return None


def groups_in(held: Any, tree: str) -> list[str]:
    """Read the groups an artifact says ran on a tree.

    Args:
        held (Any): what the artifact held, of any shape.
        tree (str): the tree main holds.

    Returns:
        Its groups, or none when it is not a record of that tree.
    """
    if not isinstance(held, dict) or held.get("tree") != tree:
        return []
    ran = held.get("ran")
    if not isinstance(ran, list):
        return []
    return [group for group in ran if isinstance(group, str)]


def tested(tree: str, records: list[Any]) -> list[str]:
    """Gather the groups the records show ran on a tree.

    Args:
        tree (str): the tree main holds.
        records (list[Any]): what green pull request runs kept.

    Returns:
        Every known group one of them ran on that tree.
    """
    found: set[str] = set()
    for held in records:
        found.update(groups_in(held, tree))
    return sorted(found & set(GROUPS))


def read_record(repository: str, artifact: int) -> Any:
    """Download an artifact and read the record in it.

    Args:
        repository (str): this repository, `owner/name`.
        artifact (int): the artifact's id.

    Returns:
        What the artifact held, a record when the script wrote it.
    """
    archive = output_of(
        "gh", "api", f"repos/{repository}/actions/artifacts/{artifact}/zip"
    )
    with zipfile.ZipFile(io.BytesIO(archive)) as held:
        return json.loads(held.read(RECORD_FILE))


def record(outputs: str, out: Path) -> None:
    """Write the record of the tree this pull request run tests.

    Args:
        outputs (str): the path filter's outputs as JSON.
        out (Path): the directory the record goes in.
    """
    workflow = workflow_file(os.environ["GITHUB_WORKFLOW_REF"])
    tree = tree_of("HEAD")
    ran = groups_that_ran(json.loads(outputs))
    out.mkdir(parents=True, exist_ok=True)
    (out / RECORD_FILE).write_text(
        json.dumps({"tree": tree, "workflow": workflow, "ran": ran})
    )
    name = record_name(workflow, tree)
    with open(os.environ["GITHUB_OUTPUT"], "a") as outputs_file:
        outputs_file.write(f"name={name}\n")
    print(f"{name}: ran {' '.join(ran) or 'no group'}")


def look() -> list[str]:
    """Find the groups a green pull request run covered on main's tree.

    Returns:
        The groups this push need not run again.
    """
    repository = os.environ["GITHUB_REPOSITORY"]
    workflow = workflow_file(os.environ["GITHUB_WORKFLOW_REF"])
    before = os.environ.get("BEFORE", "")
    if not before or before == NO_COMMIT:
        print("no commit before this push: every job runs")
        return []
    output_of(
        "git",
        "fetch",
        "--no-tags",
        "--depth=1",
        "--filter=blob:none",
        "origin",
        before,
    )
    paths: tuple[str, ...] = NO_SKIP_PATHS
    if workflow == ".github/workflows/test_rust.yml":
        # Only main saves the Rust test job's dependency cache.
        paths += (
            "rust/Cargo.lock",
            "rust/ast-grep/Cargo.lock",
            "rust/rust-toolchain.toml",
        )
    moved = (
        output_of("git", "diff", "--name-only", before, "HEAD", "--", *paths)
        .decode()
        .split()
    )
    if moved:
        print(
            f"the push changes {' '.join(moved[:5])}: every job runs, since "
            "main saves the caches keyed on the lockfiles, and .github/ and "
            "this script decide what runs"
        )
        return []
    commit = os.environ["GITHUB_SHA"]
    head = merged_head(
        api(f"repos/{repository}/commits/{commit}/pulls"), commit
    )
    if head is None:
        print(f"no pull request merged as {commit}: every job runs")
        return []
    tree = tree_of("HEAD")
    name = record_name(workflow, tree)
    listing = api(
        f"repos/{repository}/actions/artifacts?name={name}&per_page=100"
    )
    records: list[Any] = []
    for artifact in listing["artifacts"]:
        if artifact["expired"]:
            continue
        run = api(
            f"repos/{repository}/actions/runs/{artifact['workflow_run']['id']}"
        )
        why = refusal(run, repository, workflow, head)
        if why:
            print(f"{run['html_url']} does not count: {why}")
            continue
        held = read_record(repository, artifact["id"])
        print(f"{run['html_url']} passed: {json.dumps(held)}")
        records.append(held)
    return tested(tree, records)


def lookup() -> None:
    """Name the groups this push skips; none when anything is in doubt."""
    try:
        groups = look()
    except (
        subprocess.CalledProcessError,
        OSError,
        ValueError,
        LookupError,
        TypeError,
        AttributeError,
        zipfile.BadZipFile,
    ) as error:
        detail = (
            error.stderr.decode(errors="replace")
            if isinstance(error, subprocess.CalledProcessError)
            else ""
        )
        print(f"the lookup failed, so every job runs: {error!r} {detail}")
        groups = []
    with open(os.environ["GITHUB_OUTPUT"], "a") as outputs_file:
        for group in groups:
            outputs_file.write(f"{group}=tested\n")
    print(f"already tested on this tree: {' '.join(groups) or 'nothing'}")


def selftest() -> None:
    """Check the decisions that need no network."""
    repository = "strukto-ai/mirage"
    workflow = ".github/workflows/test_integ.yml"
    ref = f"{repository}/{workflow}@refs/pull/7/merge"
    assert workflow_file(ref) == workflow
    assert record_name(workflow, "abc") == "tested-test_integ-abc"

    outputs = {
        "battery": "true",
        "runtime": "false",
        "changes": '["battery"]',
        "battery_count": "3",
    }
    assert groups_that_ran(outputs) == ["battery"]
    try:
        groups_that_ran({"brand_new": "true"})
    except SystemExit as stop:
        assert "brand_new" in str(stop)
    else:
        raise AssertionError("an unknown group passed")

    merged = {
        "merged_at": "2026-12-01T01:26:45Z",
        "merge_commit_sha": "onmain",
        "head": {"sha": "last"},
    }
    assert merged_head([merged], "onmain") == "last"
    assert merged_head([merged | {"merged_at": None}], "onmain") is None
    assert merged_head([merged], "another") is None
    assert merged_head([], "onmain") is None

    green = {
        "event": "pull_request",
        "conclusion": "success",
        "path": workflow,
        "head_sha": "last",
        "head_repository": {"full_name": repository},
    }
    assert refusal(green, repository, workflow, "last") is None
    assert refusal(green, repository, workflow, "later")
    assert refusal(green | {"event": "push"}, repository, workflow, "last")
    assert refusal(
        green | {"conclusion": "failure"}, repository, workflow, "last"
    )
    assert refusal(green | {"conclusion": None}, repository, workflow, "last")
    assert refusal(
        green | {"path": ".github/workflows/test_cli.yml"},
        repository,
        workflow,
        "last",
    )
    assert refusal(
        green | {"head_repository": {"full_name": "fork/mirage"}},
        repository,
        workflow,
        "last",
    )
    assert refusal(
        green | {"head_repository": None}, repository, workflow, "last"
    )

    records = [
        {"tree": "abc", "ran": ["battery"]},
        {"tree": "abc", "ran": ["runtime", "not_a_group"]},
        {"tree": "other", "ran": ["fuse"]},
    ]
    assert tested("abc", records) == ["battery", "runtime"]
    assert tested("abc", []) == []
    misshapen = [
        "abc",
        None,
        7,
        ["abc"],
        {"tree": "abc"},
        {"tree": "abc", "ran": "battery"},
        {"tree": "abc", "ran": [["battery"], 3, "runtime"]},
    ]
    assert tested("abc", misshapen) == ["runtime"]
    print("tested tree: selftest passed")


def main() -> None:
    """Run the command the arguments name."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--selftest", action="store_true")
    commands = parser.add_subparsers(dest="command")
    recording = commands.add_parser("record")
    recording.add_argument("--groups", required=True)
    recording.add_argument("--out", required=True, type=Path)
    commands.add_parser("lookup")
    args = parser.parse_args()
    if args.selftest:
        selftest()
    elif args.command == "record":
        record(args.groups, args.out)
    elif args.command == "lookup":
        lookup()
    else:
        parser.print_usage()
        sys.exit(2)


if __name__ == "__main__":
    main()
