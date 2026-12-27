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

import random
import subprocess
from pathlib import Path

import pytest

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.patch import whole_chars
from tests.commands.cli.builtin.git.conftest import mounted


# Pinned against git 2.47.3: a hunk header's function name loses the UTF-8
# sequence its cut leaves short, a lone lead byte included.
@pytest.mark.parametrize(
    ("data", "kept"),
    [
        (b"A" * 79 + "가".encode()[:1], b"A" * 79),
        (b"A" * 78 + "가".encode()[:2], b"A" * 78),
        (b"A" * 77 + "가".encode(), b"A" * 77 + "가".encode()),
        (b"A" * 78 + "😀".encode()[:2], b"A" * 78),
        (b"A" * 10 + b"\xe9", b"A" * 10),
        (b"plain", b"plain"),
        (b"", b""),
    ],
)
def test_a_cut_character_is_dropped(data: bytes, kept: bytes) -> None:
    assert whole_chars(data) == kept


@pytest.mark.asyncio
async def test_a_binary_patch_applies(tmp_path: Path):
    """git takes back what ``--binary`` prints, at each length a line of
    base85 can end on and past what one line holds.

    Args:
        tmp_path (Path): pytest temporary directory.
    """
    git = ["git", "-C", str(tmp_path), "-c", "user.name=a"]
    git += ["-c", "user.email=a@b"]
    subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
    sizes = (0, 1, 2, 3, 4, 38, 39, 40, 41, 42, 60, 3000)
    noise = random.Random(7)
    for turn in ("one", "two"):
        for size in sizes:
            data = turn.encode() + b"\0" + noise.randbytes(size)
            (tmp_path / f"n{size}").write_bytes(data)
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "commit", "-qm", turn], check=True)
    with mounted(tmp_path) as ws:
        ws.register_cli("git", GIT)
        got = await ws.shell("git -C /repo diff --binary HEAD~1 HEAD")
    assert got.stdout.count(b"GIT binary patch") == len(sizes)
    subprocess.run([*git, "checkout", "-q", "HEAD~1"], check=True)
    subprocess.run([*git, "apply", "--index"], check=True, input=got.stdout)
    left = subprocess.run([*git, "diff", "--cached", "--quiet", "main"])
    assert left.returncode == 0
