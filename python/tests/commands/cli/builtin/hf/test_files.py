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

from unittest.mock import patch

import pytest

from mirage.commands.cli.builtin.hf.files import delete_cmd
from mirage.commands.errors import UsageError
from mirage.core.hf_hub.constants import EMPTY_COMMIT_WARNING
from mirage.core.hf_hub.transport import HfHubError
from mirage.core.hf_hub.tree_entry import parse_entry
from mirage.io.types import materialize
from tests.commands.cli.builtin.hf.conftest import ANON, leaf_args
from tests.core.hf_hub.conftest import dir_row, file_row

TREE = {
    "a.txt": parse_entry(file_row("a.txt")),
    "sub/b.json": parse_entry(file_row("sub/b.json")),
    "sub": parse_entry(dir_row("sub")),
}
FILES = "mirage.commands.cli.builtin.hf.files"


@pytest.mark.asyncio
@patch(f"{FILES}.commit")
@patch(f"{FILES}.fetch_repo_tree")
async def test_delete_commits_the_matches_and_names_the_commit(
    mock_tree, mock_commit
):
    mock_tree.return_value = TREE
    mock_commit.return_value = {"commitUrl": "https://hub/acme/w/commit/1"}
    out, io = await delete_cmd(*leaf_args(texts=("acme/w", "sub/*")))
    assert await materialize(out) == (
        b"Files correctly deleted from repo. "
        b"Commit: https://hub/acme/w/commit/1.\n"
    )
    assert io.stderr in (None, b"")


@pytest.mark.asyncio
@patch(f"{FILES}.head_commit")
@patch(f"{FILES}.commit")
@patch(f"{FILES}.fetch_repo_tree")
async def test_a_delete_matching_nothing_makes_no_commit(
    mock_tree, mock_commit, mock_head
):
    # Upstream warns and names the commit the revision already points at.
    mock_tree.return_value = TREE
    mock_commit.return_value = None
    mock_head.return_value = "abc"
    out, io = await delete_cmd(*leaf_args(texts=("acme/w", "nothing*")))
    assert await materialize(out) == (
        b"Files correctly deleted from repo. "
        b"Commit: https://huggingface.co/acme/w/commit/abc.\n"
    )
    assert await materialize(io.stderr) == (
        b"No files have been modified since last commit. "
        b"Skipping to prevent empty commit.\n"
    )


@pytest.mark.asyncio
@patch(f"{FILES}.fetch_repo_tree", return_value=TREE)
async def test_empty_proposal_only_warns(mock_tree):
    out, io = await delete_cmd(
        *leaf_args(texts=("acme/w", "nothing*"), flags={"create_pr": True})
    )
    assert await materialize(out) == b""
    assert await materialize(io.stderr) == EMPTY_COMMIT_WARNING.encode()


@pytest.mark.asyncio
@patch(
    f"{FILES}.commit",
    return_value={"commitUrl": "https://hub/acme/w/commit/1"},
)
@patch(f"{FILES}.fetch_repo_tree", return_value=TREE)
async def test_commit_alone_does_not_confirm_a_proposal(
    mock_tree, mock_commit
):
    with pytest.raises(HfHubError, match="did not confirm a pull request"):
        await delete_cmd(
            *leaf_args(texts=("acme/w", "a.txt"), flags={"create_pr": True})
        )


@pytest.mark.asyncio
async def test_delete_needs_a_token_and_its_operands():
    with pytest.raises(UsageError):
        await delete_cmd(*leaf_args(texts=("acme/w",)))
    with pytest.raises(UsageError):
        await delete_cmd(*leaf_args(texts=("acme/w", "a.txt"), config=ANON))


@pytest.mark.asyncio
@patch(f"{FILES}.commit")
@patch(f"{FILES}.fetch_repo_tree")
async def test_the_default_message_names_the_files_and_a_given_one_passes(
    mock_tree, mock_commit
):
    mock_tree.return_value = TREE
    mock_commit.return_value = {}
    out, _ = await delete_cmd(
        *leaf_args(texts=("acme/w", "sub/*"), flags={"commit_message": ""})
    )
    assert await materialize(out) == (
        b"Files correctly deleted from repo. Commit: .\n"
    )
    await delete_cmd(
        *leaf_args(texts=("acme/w", "sub/*"), flags={"commit_message": "Tidy"})
    )
    assert [
        call.kwargs["message"] for call in mock_commit.await_args_list
    ] == [
        "Delete files sub/* with mirage",
        "Tidy",
    ]
