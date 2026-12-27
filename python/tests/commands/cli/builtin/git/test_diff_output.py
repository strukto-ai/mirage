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
import shlex
import shutil
import subprocess
from pathlib import Path

import pytest
from dulwich.object_store import MemoryObjectStore
from dulwich.objects import Blob
from dulwich.refs import DictRefsContainer
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.diff_output import commit_summary
from mirage.version import __version__
from tests.commands.cli.builtin.git.conftest import mounted

FIXTURE = Path(__file__).resolve().parents[6] / "integ/fixtures/git"
FORMS = json.loads((FIXTURE / "read-only.json").read_text())
CORNERS = [
    (folder, form)
    for folder, forms in json.loads(
        (FIXTURE / "corners.json").read_text()
    ).items()
    for form in forms
]
ENV = {
    **os.environ,
    "LC_ALL": "C",
    "LANG": "C",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_CONFIG_NOSYSTEM": "1",
}


def built(name: str, path: Path) -> Path:
    """The repository a fixture script builds.

    Args:
        name (str): the script, less its ending.
        path (Path): where it goes.
    """
    script = str(FIXTURE / f"{name}.sh")
    subprocess.run(["bash", script, str(path)], check=True, env=ENV)
    return path


async def agrees(repo: Path, folder: str, form: str) -> None:
    """Assert that a line answers as the machine's own git does.

    Args:
        repo (Path): the repository.
        folder (str): the folder the line runs in, below its top.
        form (str): the line, less the leading ``git``.
    """
    native = subprocess.run(
        ["git", "-C", str(repo / folder), *shlex.split(form)],
        capture_output=True,
        env={**ENV, "GIT_CONFIG_COUNT": "0"},
    )
    with mounted(repo) as ws:
        ws.register_cli("git", GIT)
        got = await ws.shell(f"git -C '/repo/{folder}' {form}")
    assert (got.exit_code, got.stdout or b"", got.stderr or b"") == (
        native.returncode,
        native.stdout,
        native.stderr,
    )


@pytest.fixture(scope="module")
def readonly_repo(tmp_path_factory):
    return built("read-only", tmp_path_factory.mktemp("readonly"))


@pytest.fixture(scope="module")
def corner_repo(tmp_path_factory):
    return built("corners", tmp_path_factory.mktemp("corners"))


@pytest.mark.asyncio
@pytest.mark.parametrize("form", FORMS)
async def test_native_git(readonly_repo, form):
    await agrees(readonly_repo, "", form)


@pytest.mark.asyncio
@pytest.mark.parametrize("folder,form", CORNERS)
async def test_native_git_in_corners(corner_repo, folder, form):
    await agrees(corner_repo, folder, form)


# A commit with no parent in the walk is drawn a column apart from the
# commit below it (git 2.56 in CI; Apple's git 2.54 does not, so these stay
# out of the native list).
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "form,stdout",
    [
        (
            "log --graph --oneline --merges --all",
            b"  * f72a17f evil merge\n* d07b9b4 merge side\n",
        ),
        (
            "log --graph --oneline --no-merges -6 --all",
            "* 9e9a1bb \u00e9lan aA\n \\ \n  * 0bddf6b \u00c9LAN Aa\n"
            "* a0c4dcf docs: FIX typo\n"
            "* eab4670 fix: Remove_Caching_Layer flag\n"
            " \\ \n  * c90354f Add caching layer\n* 6f45eae by Bob\n".encode(),
        ),
        (
            "log --graph --oneline --since=2025-01-01 --all",
            (
                "* 9e9a1bb \u00e9lan aA\n* 0bddf6b \u00c9LAN Aa\n"
                "| * a0c4dcf docs: FIX typo\n"
                "| * eab4670 fix: Remove_Caching_Layer flag\n"
                "| * c90354f Add caching layer\n|/  \n"
                "| * 6f45eae by Bob\n|/  \n| * c10668b skew hidden\n"
                "| * 780b730 skew early\n| | * e0ebe82 skew shown\n| |/  \n"
                "| * fdcb9cd skew shared\n|/  \n| * 7283b74 quoted change\n"
                "| * fbcfad2 quoted base\n|/  \n| * eaca0d8 odd name\n"
                "|/  \n| *   f72a17f evil merge\n| |\\  \n"
                "| | * e1f041d evil side\n| * | 8b36756 evil main\n| |/  \n"
                "| * 3aeb987 evil base\n|/  \n*   d07b9b4 merge side\n"
                "|\\  \n| * cbab995 add feature\n \\ \n"
                "  * c9d68db add app\n* 3653a0f rename with edits and binary addition\n"
            ).encode(),
        ),
    ],
)
async def test_a_root_stands_apart(readonly_repo, form, stdout):
    with mounted(readonly_repo) as ws:
        ws.register_cli("git", GIT)
        got = await ws.shell("git -C /repo " + form)
    assert (got.exit_code, got.stdout) == (0, stdout)


@pytest.mark.asyncio
@pytest.mark.parametrize("form", ["--version", "version", "-v"])
async def test_version_without_repository(git_ws, form):
    result = await git_ws.shell("git " + form)
    assert result.exit_code == 0
    assert result.stdout == f"git version {__version__} (Mirage)\n".encode()


@pytest.mark.asyncio
@pytest.mark.parametrize("flag", ["", "--find-renames", "--no-renames"])
async def test_rename_config(readonly_repo, tmp_path, flag):
    path = tmp_path / "repo"
    shutil.copytree(readonly_repo, path)
    subprocess.run(
        ["git", "-C", str(path), "config", "diff.renames", "false"], check=True
    )
    form = f"show --format= --name-status {flag} HEAD~2"
    native = subprocess.run(
        ["git", "-C", str(path), *shlex.split(form)],
        capture_output=True,
        env=ENV,
    )
    with mounted(path) as ws:
        ws.register_cli("git", GIT)
        got = await ws.shell("git -C /repo " + form)
    assert (got.exit_code, got.stdout or b"", got.stderr or b"") == (
        native.returncode,
        native.stdout,
        native.stderr,
    )


MODE = 0o100644
EXECUTABLE = 0o100755


def repo_with(*contents: bytes) -> tuple[BaseRepo, list[bytes]]:
    """A repository holding each blob, and their ids in the same order.

    Args:
        contents (bytes): blob contents to store.
    """
    store = MemoryObjectStore()
    ids = []
    for content in contents:
        blob = Blob.from_string(content)
        store.add_object(blob)
        ids.append(blob.id)
    return BaseRepo(store, DictRefsContainer({})), ids


# Pinned against git 2.37 and 2.50: a binary blob counts as a changed
# file but zero lines, and in a mixed commit the untouched deletions
# clause drops off the line.
def test_commit_summary_counts_a_binary_file_but_no_lines():
    repo, (bin_id,) = repo_with(b"A\x00B\x00C")
    assert commit_summary(repo, {}, {b"blob.bin": (MODE, bin_id)}) == (
        b" 1 file changed, 0 insertions(+), 0 deletions(-)\n"
        b" create mode 100644 blob.bin\n"
    )


def test_commit_summary_mixes_binary_files_and_text_lines_like_git():
    repo, (txt, bin_id) = repo_with(b"x\ny\nz\n", b"DIFFERENT\x00BYTES")
    after = {b"text.txt": (MODE, txt), b"blob.bin": (MODE, bin_id)}
    assert commit_summary(repo, {}, after) == (
        b" 2 files changed, 3 insertions(+)\n"
        b" create mode 100644 blob.bin\n"
        b" create mode 100644 text.txt\n"
    )


def test_commit_summary_orders_every_line_by_path():
    repo, (one, two) = repo_with(b"one\n", b"two\n")
    before = {b"b": (MODE, one), b"z": (MODE, two)}
    after = {
        b"a": (EXECUTABLE, two),
        b"c": (MODE, one),
        b"z": (EXECUTABLE, two),
    }
    assert commit_summary(repo, before, after).splitlines()[1:] == [
        b" create mode 100755 a",
        b" rename b => c (100%)",
        b" mode change 100644 => 100755 z",
    ]
