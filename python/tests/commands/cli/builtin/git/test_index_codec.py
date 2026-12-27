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
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.index_codec import (
    parse_index,
    render_index,
)

from .conftest import mounted_rw

FIXTURE = Path(__file__).resolve().parents[6] / "integ/fixtures/git"
ENV = {
    **os.environ,
    "LC_ALL": "C",
    "LANG": "C",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "A",
    "GIT_AUTHOR_EMAIL": "a@example.com",
    "GIT_COMMITTER_NAME": "A",
    "GIT_COMMITTER_EMAIL": "a@example.com",
}


def run(line: str, cwd: Path) -> subprocess.CompletedProcess[bytes]:
    """What the machine's own git makes of a line.

    Args:
        line (str): the shell line.
        cwd (Path): the repository to run it in.
    """
    return subprocess.run(
        ["bash", "-c", line], cwd=cwd, env=ENV, capture_output=True
    )


def listed(repo: Path) -> tuple[int, bytes]:
    """The version of an index file, and its rows and marks as git reads
    them.

    Args:
        repo (Path): the repository.
    """
    rows = run("git ls-files -s -v", repo)
    assert rows.returncode == 0, rows.stderr
    return (repo / ".git/index").read_bytes()[7], rows.stdout


def packed(version: int, count: int, rows: bytes) -> bytes:
    """An index file of raw rows. Its checksum is left out, which nothing
    checks.

    Args:
        version (int): the version it claims.
        count (int): how many rows it claims.
        rows (bytes): everything after the header.
    """
    head = b"DIRC" + version.to_bytes(4, "big") + count.to_bytes(4, "big")
    return head + rows + bytes(20)


@pytest.mark.parametrize("version", [2, 3, 4])
def test_a_file_git_wrote_is_written_back_byte_for_byte(tmp_path, version):
    # Version 4 cuts 130 bytes off the long name, which takes two to say.
    marks = "" if version == 2 else "git add -N new && "
    made = run(
        "git init -q && mkdir d && echo 1 | tee b c d/$(printf 'x%.0s' "
        "$(seq 130)) > d/a && ln -s b l && git add . && echo n > new && "
        f"{marks}git update-index --assume-unchanged b && "
        f"git update-index --index-version {version}",
        tmp_path,
    )
    assert made.returncode == 0, made.stderr
    data = (tmp_path / ".git/index").read_bytes()
    found, rows = parse_index(data)
    assert found == version
    written = render_index(found, reversed(rows))[:-20]
    assert written == data[: len(written)]


# A row's stat fields and id, which the codec only copies.
ROW = bytes(60)


@pytest.mark.parametrize(
    ("data", "refused"),
    [
        (
            packed(3, 1, ROW + b"\x40\1\1\0a\0"),
            "unknown index entry format 0x01000000",
        ),
        (
            packed(4, 2, ROW + b"\0\1\0a\0" + ROW + b"\0\1\5b\0"),
            "malformed name field in the index, near path 'a'",
        ),
        (
            packed(2, 0, b"link" + bytes(4)),
            "error: index uses link extension, which we do not understand\n"
            "fatal: index file corrupt",
        ),
        (packed(2, 1, ROW), ".git/index: index file smaller than expected"),
        (packed(2, 1, ROW + b"\0\4../a" + bytes(6)), "invalid path '../a'"),
    ],
)
def test_a_file_that_cannot_be_read_whole_is_refused(data, refused):
    # All but the last are git 2.50.1's words.
    with pytest.raises(GitError) as caught:
        parse_index(data)
    assert str(caught.value) == refused


def test_a_row_extended_by_nothing_is_written_back_as_a_plain_one():
    extended = packed(3, 1, ROW + b"\x40\1\0\0a" + bytes(7))
    plain = packed(2, 1, ROW + b"\0\1a\0")
    assert render_index(*parse_index(extended))[:-20] == plain[:-20]


@pytest.fixture(scope="module")
def marked(tmp_path_factory) -> Path:
    path = tmp_path_factory.mktemp("marks") / "repo"
    subprocess.run(["bash", str(FIXTURE / "marks.sh"), path], check=True)
    return path


def version(text: str) -> list[int]:
    """The first two numbers of a version.

    Args:
        text (str): the version, or a line that names it.
    """
    return [int(number) for number in re.findall(r"\d+", text)[:2]]


GIT = version(run("git --version", FIXTURE).stdout.decode())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("given", "line"),
    [
        pytest.param(
            group["given"],
            line,
            marks=pytest.mark.skipif(
                GIT < version(group.get("since", "")),
                reason=f"git answers so since {group.get('since')}",
            ),
        )
        for group in json.loads((FIXTURE / "marks.json").read_text())
        for line in group["lines"]
    ],
)
async def test_a_marked_entry_goes_through_a_verb_as_in_git(
    marked, tmp_path, given, line
):
    native, repo = tmp_path / "native", tmp_path / "repo"
    for side in (native, repo):
        shutil.copytree(marked, side)
        made = run(f"git update-index --refresh && {given}", side)
        assert made.returncode == 0, made.stderr
    real = run(line, native)
    with mounted_rw(repo) as ws:
        await ws.shell(
            "export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com"
        )
        got = await ws.shell(f"cd /repo && {line}")
    here = os.fsencode(native)
    assert (got.exit_code, got.stdout or b"", got.stderr or b"") == (
        real.returncode,
        real.stdout.replace(here, b"/repo"),
        real.stderr.replace(here, b"/repo"),
    )
    assert listed(repo) == listed(native)
