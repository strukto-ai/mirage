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

from unittest.mock import AsyncMock, patch

import pytest

from mirage.commands.cli.builtin.hf.upload import (
    collect,
    in_repo_base,
    upload_cmd,
)
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.core.hf_hub.commit import Addition
from mirage.core.hf_hub.config import HfConfig
from mirage.core.hf_hub.tree_entry import parse_entry
from mirage.io.types import materialize
from mirage.types import PathSpec
from mirage.workspace.files import Files
from tests.commands.cli.builtin.hf.conftest import ANON, leaf_args
from tests.core.hf_hub.conftest import file_row


@pytest.mark.asyncio
async def test_collect_reads_one_file_under_its_basename(view):
    record, _, _, _ = view
    assert await collect(
        Context(vfs=record), PathSpec.from_str_path("/work/a.txt")
    ) == (
        [Addition("a.txt", b"alpha")],
        False,
    )


@pytest.mark.asyncio
async def test_collect_walks_a_directory_relative_to_it(view):
    record, _, _, _ = view
    assert await collect(
        Context(vfs=record), PathSpec.from_str_path("/work")
    ) == (
        [Addition("a.txt", b"alpha"), Addition("sub/b.txt", b"beta")],
        True,
    )


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.upload.create_repo")
@patch("mirage.commands.cli.builtin.hf.upload.commit")
async def test_upload_commits_every_walked_file_at_once(
    mock_commit, mock_create, view
):
    record, _, _, _ = view
    url = "https://huggingface.co/acme/widget/discussions/33"
    mock_commit.return_value = {"pullRequestUrl": url}
    out, io = await upload_cmd(
        *leaf_args(
            texts=("acme/widget",),
            paths=("/work",),
            flags={"create_pr": True, "commit_message": "Publish docs"},
            vfs=record,
        )
    )
    mock_create.assert_not_awaited()
    assert await materialize(out) == f"{url}\n".encode()
    additions = mock_commit.await_args.kwargs["additions"]
    assert sorted(a.path for a in additions) == ["a.txt", "sub/b.txt"]
    assert mock_commit.await_count == 1
    assert mock_commit.await_args.kwargs["create_pr"] is True
    assert mock_commit.await_args.kwargs["message"] == "Publish docs"
    assert not io.stderr


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "local,in_repo,expected",
    [
        ("/work/a.txt", "docs", ["docs"]),
        ("/work", "docs", ["docs/a.txt", "docs/sub/b.txt"]),
        ("/work/a.txt", "", ["a.txt"]),
    ],
)
@patch("mirage.commands.cli.builtin.hf.upload.create_repo")
@patch("mirage.commands.cli.builtin.hf.upload.commit")
async def test_upload_destination(
    mock_commit, mock_create, view, local, in_repo, expected
):
    """A file lands at path_in_repo; a folder spreads underneath it."""
    record, _, _, _ = view
    texts = ("acme/widget", in_repo) if in_repo else ("acme/widget",)
    await upload_cmd(*leaf_args(texts=texts, paths=(local,), vfs=record))
    assert [
        a.path for a in mock_commit.await_args.kwargs["additions"]
    ] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("config", [ANON, HfConfig(token="")])
async def test_upload_refuses_without_a_token_before_reading_files(config):
    with pytest.raises(UsageError, match="token"):
        await upload_cmd(
            *leaf_args(
                texts=("acme/widget",),
                paths=("/work",),
                flags={"create_pr": True},
                config=config,
            )
        )


@pytest.mark.asyncio
async def test_upload_needs_a_workspace():
    with pytest.raises(UsageError, match="workspace"):
        await upload_cmd(*leaf_args(texts=("acme/widget",), paths=("/work",)))


@pytest.mark.parametrize(
    "value,expected",
    [
        ("", ""),
        (".", ""),
        ("./", ""),
        ("/", ""),
        ("docs", "docs"),
        ("/docs/", "docs"),
        ("./docs", "docs"),
        ("docs/../notes", "notes"),
        ("a/b/c", "a/b/c"),
    ],
)
def test_in_repo_base_normalizes(value, expected):
    """A Hub path is repo-relative with no leading slash and no `.`
    component. Taking `hf upload repo /local .` literally stored every
    file under `./`, which the resolve endpoint could not then find."""
    assert in_repo_base(value) == expected


@pytest.mark.parametrize("value", ["..", "../out", "docs/../../out"])
def test_in_repo_base_refuses_climbing_out(value):
    with pytest.raises(UsageError, match="stay inside the repository"):
        in_repo_base(value)


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.upload.fetch_repo_tree")
@patch("mirage.commands.cli.builtin.hf.upload.create_repo")
@patch("mirage.commands.cli.builtin.hf.upload.commit")
async def test_a_folder_deletes_the_matching_repo_files_it_does_not_readd(
    mock_commit, mock_create, mock_tree, view
):
    record, _, _, _ = view
    mock_tree.return_value = {
        "a.txt": parse_entry(file_row("a.txt")),
        "old.txt": parse_entry(file_row("old.txt")),
    }
    await upload_cmd(
        *leaf_args(
            texts=("acme/widget",),
            paths=("/work",),
            flags={"delete": ["*.txt"]},
            vfs=record,
        )
    )
    assert mock_commit.await_args.kwargs["deletions"] == ["old.txt"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths,message",
    [
        (("/work/nope.txt",), "/work/nope.txt: No such file or directory"),
        (
            (),
            "'model' is not a local file or folder. "
            "Please set local_path explicitly.",
        ),
    ],
    ids=["named", "named-after-the-repo"],
)
async def test_a_source_that_is_not_there_is_refused_as_upstream_words_it(
    view, paths, message
):
    record, _, _, _ = view
    with pytest.raises(UsageError) as caught:
        await upload_cmd(
            *leaf_args(texts=("acme/model",), paths=paths, vfs=record)
        )
    assert str(caught.value) == message


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.upload.create_repo")
async def test_upload_preserves_a_denied_source_before_creating_the_repo(
    mock_create,
):
    refusal = PermissionError("source denied")
    files = Files(AsyncMock(side_effect=refusal))
    with pytest.raises(PermissionError) as caught:
        await upload_cmd(
            *leaf_args(
                texts=("acme/widget",), paths=("/work/a.txt",), vfs=files
            )
        )
    assert caught.value is refusal
    mock_create.assert_not_awaited()


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.upload.create_repo")
@patch("mirage.commands.cli.builtin.hf.upload.commit")
async def test_a_single_file_ignores_a_filter_and_an_empty_commit_warns(
    mock_commit, mock_create, view
):
    record, _, _, _ = view
    mock_commit.return_value = None
    _, io = await upload_cmd(
        *leaf_args(
            texts=("acme/widget",),
            paths=("/work/a.txt",),
            flags={"include": ["*.md"], "commit_message": ""},
            vfs=record,
        )
    )
    assert mock_commit.await_args.kwargs["message"] == "Update from mirage"
    assert io.stderr == (
        b"Ignoring --include since a single file is uploaded.\n"
        b"No files have been modified since last commit. "
        b"Skipping to prevent empty commit.\n"
    )
