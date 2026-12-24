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
"""Writes the shared cases that mix the ways a folder's search can go wrong.

The expected results come from the model below, never from Mirage:

- each folder is searched, or reported with a reason, whatever the others do;
- folders print in the order the line names them, matches and reports alike;
- the line exits 2 when it reports anything, 0 when it matched, else 1.

``--check`` fails when the committed file is out of date. ``--folders 3
--output PATH`` writes every mix of three folders, too many to commit.
"""

import argparse
import itertools
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

CASES = Path(__file__).parent / "policy" / "search_fault_mixes.json"

# Every folder's files, in the order a walk reads them. Only -i matches the
# last.
FILES = {
    "1.txt": "needle\nplain\n",
    "2.log": "needle\n",
    "3.log": "needle\n",
    "4.txt": "NEEDLE\n",
}
# A page of an index read in pages holds one file more than its search limit.
PAGE = 3


@dataclass(frozen=True)
class State:
    """How the search of one folder goes.

    Args:
        faults (dict[str, Any]): what the fixture's ``folders`` says of it.
        searched (bool): whether its matches are printed.
        reason (str | None): what the folder is reported with.
    """

    faults: dict[str, Any]
    searched: bool = False
    reason: str | None = None


DECLINES = {"decline_search": True}
HOOK = DECLINES | {"fail_containing": True}
GONE = "index went away"
STATES = {
    "answers": State({}, searched=True),
    # Its files are read one by one.
    "declines": State(DECLINES, searched=True),
    "refuses": State(
        {"fail_search": True, "fail_with": "refusal"},
        reason="search a longer word",
    ),
    "fails": State({"fail_search": True}, reason=GONE),
    # Only a line that reads pages prints what came before the failure.
    "fails_later": State(
        {"fail_search": True, "fail_after": PAGE}, reason=GONE
    ),
    # A path rule on the files, which are reported one by one.
    "denied": State({}),
    # The older hook, files_containing, is asked once the index declines.
    "hook_fails": State(HOOK, reason=GONE),
    # Its files are read one by one, as when the index declines.
    "hook_denied": State(HOOK | {"fail_with": "policy_denied"}, searched=True),
}

# Five folders ask the older hook in two batches, since it takes four at once.
# These end folders do not follow the model today: a denial in the first batch
# leaves the last folder unasked, so its files are read and nothing is
# reported.
READ_TODAY = {("hook_denied", "hook_fails")}


@dataclass(frozen=True)
class Line:
    """One command, without its folders.

    Args:
        program (str): ``grep`` or ``rg``.
        flag (str): one of ``l``, ``c`` and ``i``, or empty.
    """

    program: str
    flag: str = ""

    @property
    def counts_every_file(self) -> bool:
        """Whether files without a match print too. The index does not name
        those, so the line never reads its answer in pages."""
        return self.program == "grep" and self.flag == "c"

    def command(self, folders: list[str], only_txt: bool) -> str:
        if self.program == "grep":
            words = [f"grep -r{self.flag}"]
            only = "--include='*.txt'"
        else:
            words = [f"rg -{self.flag}" if self.flag else "rg"]
            only = "-g '*.txt'"
        if only_txt:
            words.append(only)
        return " ".join([*words, "needle", *folders])

    def prints(self, path: str, content: str) -> str:
        """What the line prints for one file it read."""
        lines = content.splitlines()
        if self.flag == "i":
            found = [line for line in lines if "needle" in line.lower()]
        else:
            found = [line for line in lines if "needle" in line]
        if self.flag == "c" and (found or self.counts_every_file):
            return f"{path}:{len(found)}\n"
        if self.flag == "l" and found:
            return f"{path}\n"
        return "".join(f"{path}:{line}\n" for line in found)


PLAIN = [Line("grep"), Line("rg")]
LINES = [Line(p, flag) for p in ("grep", "rg") for flag in ("", "l", "c", "i")]


def expected(
    line: Line, folders: dict[str, str], paged: bool, only_txt: bool
) -> dict[str, Any]:
    """The model: what a line prints and exits with.

    Args:
        line (Line): the command.
        folders (dict[str, str]): the state of each folder, in line order.
        paged (bool): whether the mount's index is read in pages.
        only_txt (bool): whether the line leaves out the other files.
    """
    stdout = stderr = ""
    for folder, name in folders.items():
        state = STATES[name]
        names = [f for f in FILES if f.endswith(".txt") or not only_txt]
        first_page = list(FILES)[:PAGE]
        if name == "denied":
            os_error = " (os error 13)" if line.program == "rg" else ""
            for file in names:
                stderr += (
                    f"{line.program}: {folder}/{file}: "
                    f"Permission denied{os_error}\n"
                )
            continue
        if not state.searched:
            kept = name == "fails_later" and paged
            if not kept or line.counts_every_file:
                first_page = []
            names = [f for f in names if f in first_page]
        for file in names:
            stdout += line.prints(f"{folder}/{file}", FILES[file])
        if state.reason is not None:
            stderr += f"{line.program}: {folder}: {state.reason}\n"
    code = 2 if stderr else 0 if stdout else 1
    return {"exit": code, "stdout": stdout, "stderr": stderr}


def mount(states: dict[str, str], prefix: str, paged: bool) -> dict[str, Any]:
    """An indexed mount whose folders are each in the state given.

    Args:
        states (dict[str, str]): the state of each folder, by its name.
        prefix (str): where it is mounted.
        paged (bool): whether its index is read in pages.
    """
    spec: dict[str, Any] = {"vfs": "indexed"}
    if paged:
        spec["search_in_walk_order"] = True
        if "fails_later" in states.values():
            spec["search_limit"] = PAGE - 1
    faults = {f"{prefix}/{f}": STATES[s].faults for f, s in states.items()}
    spec["folders"] = {folder: own for folder, own in faults.items() if own}
    spec["files"] = {
        f"{folder}/{name}": content
        for folder in states
        for name, content in FILES.items()
    }
    return spec


def case(
    name: str, mix: tuple[str, ...], mounts: dict[str, bool], lines: list[Line]
) -> dict[str, Any]:
    """One mix of folder states, searched by every line on every mount.

    Args:
        name (str): the case's id.
        mix (tuple[str, ...]): the state of each folder, in line order.
        mounts (dict[str, bool]): whether each mount is read in pages.
        lines (list[Line]): the commands.
    """
    states = dict(zip("abcde", mix, strict=False))
    read_today = len(mix) == 5 and (mix[0], mix[-1]) in READ_TODAY
    world: dict[str, Any] = {
        "mounts": {p: mount(states, p, paged) for p, paged in mounts.items()}
    }
    denied = [
        f"{prefix}/{folder}/*"
        for prefix in mounts
        for folder, state in states.items()
        if state == "denied"
    ]
    if denied:
        rule = {"decision": "deny", "reason": "sealed", "paths": denied}
        world["profiles"] = {"sealed": {"commands": {"*": ["allow", rule]}}}
        world["profile"] = "sealed"
    steps = []
    for prefix, paged in mounts.items():
        folders = {f"{prefix}/{f}": state for f, state in states.items()}
        only_txt = paged and "fails_later" in mix
        command_folders = list(folders)
        if read_today:
            folders[command_folders[-1]] = "declines"
        steps += [
            {
                "command": line.command(command_folders, only_txt),
                "expect": expected(line, folders, paged, only_txt),
            }
            for line in lines
        ]
    suffix = "_today" if read_today else ""
    return {"id": name + suffix, "world": world, "steps": steps}


def mixes(count: int) -> list[dict[str, Any]]:
    """Every mix of ``count`` folder states, by every line.

    Args:
        count (int): how many folders.
    """
    return [
        case("_then_".join(mix), mix, {"/db": True, "/any": False}, LINES)
        for mix in itertools.product(STATES, repeat=count)
    ]


def two_batches() -> list[dict[str, Any]]:
    """Every pair of states at the ends of five folders. Those between
    decline, so that the older hook is asked about them too."""
    return [
        case(
            f"five_folders_{first}_first_{last}_last",
            (first, *["declines"] * 3, last),
            {"/any": False},
            PLAIN,
        )
        for first, last in itertools.product(STATES, repeat=2)
    ]


def rendered(cases: list[dict[str, Any]]) -> str:
    """The suite's text, a mount and a step to a line.

    Args:
        cases (list[dict[str, Any]]): the cases.
    """
    blocks = []
    for entry in cases:
        world = dict(entry["world"])
        mounts = ",\n".join(
            f"      {json.dumps(prefix)}: {json.dumps(spec)}"
            for prefix, spec in world.pop("mounts").items()
        )
        rest = "".join(
            f",\n    {json.dumps(key)}: {json.dumps(value)}"
            for key, value in world.items()
        )
        steps = ",\n".join(f"    {json.dumps(s)}" for s in entry["steps"])
        blocks.append(
            f'  {{"id": {json.dumps(entry["id"])}, "world": {{\n'
            f'    "mounts": {{\n{mounts}\n    }}{rest}\n'
            f'  }}, "steps": [\n{steps}\n  ]}}'
        )
    return '{"cases": [\n' + ",\n".join(blocks) + "\n]}\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--folders", type=int, choices=(2, 3), default=2)
    parser.add_argument("--output", type=Path, default=CASES)
    args = parser.parse_args()
    if args.folders == 3 and args.output == CASES:
        parser.error("--folders 3 needs --output")
    cases = mixes(args.folders)
    if args.folders == 2:
        cases += two_batches()
    text = rendered(cases)
    if not args.check:
        args.output.write_text(text)
        return 0
    if args.output.exists() and args.output.read_text() == text:
        return 0
    print(f"{args.output} is out of date: run {sys.argv[0]}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
