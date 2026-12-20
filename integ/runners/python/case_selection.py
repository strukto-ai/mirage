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
from pathlib import Path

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
    "tools/graphql",
    "tools/mcp",
    "tools/openapi",
)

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


def discover_case_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for name in CASE_DIRS:
        files.extend(sorted((root / name).rglob("*.json")))
    return files


def read_cases(root: Path) -> list[dict]:
    cases: list[dict] = []
    for path in discover_case_files(root):
        data = json.loads(path.read_text())
        for case in data["cases"]:
            case = {"targets": data.get("targets", []), **case}
            case["_source"] = str(path.relative_to(root))
            cases.append(case)
    cases.sort(key=lambda c: c.get("seq", 1 << 30))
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
