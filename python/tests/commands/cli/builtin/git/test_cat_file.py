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

import pytest

from tests.commands.cli.builtin.git.conftest import odd_names


@pytest.mark.asyncio
async def test_type_and_object_peel_a_tag_to_what_it_tags(git_rw):
    result = await git_rw.shell(
        "cd /repo && git tag -a v1 -m release && git cat-file -t v1 && "
        "git cat-file commit v1 | git hash-object -t commit --stdin && "
        "git cat-file tree v1 | git hash-object -t tree --stdin && "
        "git rev-parse HEAD 'HEAD^{tree}'"
    )
    kind, commit, tree, *ids = result.stdout.decode().split()
    assert (kind, [commit, tree]) == ("tag", ids)


@pytest.mark.asyncio
async def test_a_damaged_object_fails_the_line(git_rw, repo_path):
    # Only a missing object reads as no object; a damaged one surfaces as
    # the error the read raised, as it does on the TypeScript host.
    damaged = "de" + "a" * 38
    folder = repo_path / ".git" / "objects" / "de"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / ("a" * 38)).write_bytes(b"garbage")
    result = await git_rw.shell(f"git -C /repo cat-file -t {damaged}")
    assert result.exit_code == 1
    assert (result.stderr or b"").startswith(b"git cat-file: ")
    missing = "1" * 40
    result = await git_rw.shell(f"git -C /repo cat-file -t {missing}")
    assert result.exit_code == 128
    assert (
        result.stderr == f"fatal: Not a valid object name {missing}\n".encode()
    )


@pytest.mark.asyncio
async def test_a_tree_quotes_its_names():
    async with odd_names() as shell:
        code, out, _ = await shell("cd /r/a; git cat-file -p main:d")
        assert (code, out.split(b"\t")[1]) == (0, b'"\\377"\n')
        code, out, _ = await shell(
            "git config core.quotepath false; git cat-file -p main:d"
        )
        assert (code, out.split(b"\t")[1]) == (0, b"\xff\n")
