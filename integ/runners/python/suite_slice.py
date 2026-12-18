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
import re
from collections import Counter, defaultdict
from pathlib import Path


def parse_slice(raw: str) -> tuple[int, int]:
    match = re.fullmatch(r"([0-9]+)/([0-9]+)", raw)
    if match is not None:
        index, count = map(int, match.groups())
        if 1 <= index <= count <= 2**53 - 1:
            return index, count
    raise ValueError("--slice takes K/N with 1 <= K <= N")


def select_slice(
    root: Path, cases: list[dict], index: int, count: int
) -> list[dict]:
    """Place each target's scenario groups into slices by case count.

    Args:
        root (Path): the integ directory.
        cases (list[dict]): cases after suite and exclusion filtering.
        index (int): which slice to keep, starting at 1.
        count (int): the number of slices to assign.
    """
    if count == 1:
        return cases
    manifest = json.loads((root / "ci" / "scenario_groups.json").read_text())
    if not isinstance(manifest, dict) or any(
        not group
        or not isinstance(selectors, list)
        or not selectors
        or any(not isinstance(s, str) or not s for s in selectors)
        for group, selectors in manifest.items()
    ):
        raise ValueError(
            "scenario_groups.json must map names to source selectors"
        )

    by_source: dict[str, str] = {}
    weights: dict[str, Counter[str]] = defaultdict(Counter)
    for case in cases:
        source = Path(case["_source"]).as_posix()
        if source not in by_source:
            matches = [
                group
                for group, selectors in manifest.items()
                if any(
                    source == s or s.endswith("/") and source.startswith(s)
                    for s in selectors
                )
            ]
            if len(matches) > 1:
                raise ValueError(f"{source} matches multiple scenario groups")
            # Unlisted cases stay together until their state dependencies
            # have been checked and a group can be named.
            by_source[source] = matches[0] if matches else ""
        for target in set(case["targets"]):
            weights[target][by_source[source]] += 1

    selected: dict[str, set[str]] = {}
    for target, groups in weights.items():
        chosen: set[str] = set()
        loads = [0] * min(count, len(groups))
        for group in sorted(groups, key=lambda name: (-groups[name], name)):
            at = min(range(len(loads)), key=loads.__getitem__)
            loads[at] += groups[group]
            if at + 1 == index:
                chosen.add(group)
        selected[target] = chosen

    result: list[dict] = []
    for case in cases:
        group = by_source[Path(case["_source"]).as_posix()]
        targets = [
            target for target in case["targets"] if group in selected[target]
        ]
        if targets:
            result.append({**case, "targets": targets})
    return result
