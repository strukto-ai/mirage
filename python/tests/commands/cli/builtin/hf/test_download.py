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

import asyncio
import dataclasses
from unittest.mock import AsyncMock, patch

import pytest

from mirage import Deny, Policy, Workspace
from mirage.commands.cli.builtin.hf.download import (
    download_cmd,
    refuse_variadic,
    selected,
)
from mirage.commands.errors import UsageError
from mirage.context import bind_caller, current_caller, reset_caller
from mirage.core.hf_hub.repo import Absence
from mirage.core.hf_hub.transport import HfHubError
from mirage.core.hf_hub.tree_entry import parse_entry
from mirage.io.types import materialize
from mirage.policy import PolicyDenied, VfsResultContext
from mirage.types import MountMode, PathSpec
from mirage.utils.clock import ManualClock, run_with_system_clock
from mirage.vfs.ram import RAMVFS
from mirage.workspace.files import Files
from tests.commands.cli.builtin.hf.conftest import leaf_args
from tests.core.hf_hub.conftest import dir_row, file_row

TREE = {
    "a.txt": parse_entry(file_row("a.txt")),
    "sub/b.json": parse_entry(file_row("sub/b.json")),
    "sub": parse_entry(dir_row("sub")),
}


async def _text(result) -> str:
    source, _ = result
    return (await materialize(source)).decode()


def test_selected_never_lists_a_directory():
    assert selected(TREE, [], [], []) == ["a.txt", "sub/b.json"]


def test_named_files_win_over_the_include_filter():
    """Upstream downloads exactly the files named and does not then
    filter them; --include only narrows a whole-repo download."""
    assert selected(TREE, ["a.txt"], ["sub/*"], []) == ["a.txt"]
    assert selected(TREE, ["a.txt", "sub/b.json"], [], ["*.txt"]) == [
        "a.txt",
        "sub/b.json",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("flag", ["include", "exclude"])
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_folder_with_filter_fails_before_listing(mock_tree, flag, view):
    args = leaf_args(
        texts=("acme/widget", "a.txt", "sub/"),
        flags={flag: ["*.json"], "dry_run": True},
        vfs=view[0],
    )
    with pytest.raises(UsageError, match=f"with `--{flag}`") as raised:
        await download_cmd(*args)
    assert raised.value.exit_code == 1
    mock_tree.assert_not_awaited()


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
@pytest.mark.parametrize(
    "refusal",
    [
        HfHubError("nope", 401),
        HfHubError("nope", 403),
        HfHubError("nope", 404, "RepoNotFound"),
        HfHubError("nope", 404, "RevisionNotFound"),
    ],
)
async def test_download_still_names_the_absence_when_the_tree_refuses(
    mock_tree, view, refusal
):
    record, _, _, _ = view
    mock_tree.side_effect = refusal
    with patch(
        "mirage.commands.cli.builtin.hf.download.classify_absence",
        AsyncMock(return_value=Absence.REPO),
    ):
        with pytest.raises(HfHubError, match="Repository Not Found"):
            await download_cmd(
                *leaf_args(
                    texts=("acme/widget",),
                    flags={"local_dir": PathSpec.from_str_path("/work/out")},
                    vfs=record,
                )
            )


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
@patch("mirage.commands.cli.builtin.hf.download.classify_absence")
async def test_visible_revision_cannot_mask_a_refused_listing(
    classify, mock_tree, view
):
    record, calls, _, _ = view
    refusal = HfHubError("tree forbidden", 403)
    mock_tree.side_effect = refusal
    classify.return_value = Absence.PRESENT
    with pytest.raises(HfHubError) as caught:
        await download_cmd(
            *leaf_args(
                texts=("acme/widget",),
                flags={"local_dir": PathSpec.from_str_path("/work/out")},
                vfs=record,
            )
        )
    assert caught.value is refusal
    classify.assert_awaited_once()
    assert not calls


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_download_lets_a_server_failure_through(mock_tree, view):
    record, _, _, _ = view
    mock_tree.side_effect = HfHubError("boom", 500)
    classify = AsyncMock(return_value=Absence.REPO)
    with patch(
        "mirage.commands.cli.builtin.hf.download.classify_absence", classify
    ):
        with pytest.raises(HfHubError, match="boom"):
            await download_cmd(
                *leaf_args(
                    texts=("acme/widget",),
                    flags={"local_dir": PathSpec.from_str_path("/work/out")},
                    vfs=record,
                )
            )
    classify.assert_not_awaited()


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_download_writes_through_the_workspace_dispatcher(
    mock_tree, mock_bytes, view
):
    record, calls, tree, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"payload"
    out, io = await download_cmd(
        *leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"local_dir": PathSpec.from_str_path("/work/out")},
            vfs=record,
        )
    )
    assert tree["/work/out/a.txt"] == b"payload"
    assert ("write", "/work/out/a.txt", {"data": b"payload"}) in calls
    assert [r.path.virtual for r in io.records] == ["/work/out/a.txt"]
    assert (
        await materialize(out)
        == "✓ Downloaded\n  path: /work/out/a.txt\n".encode()
    )


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_download_creates_every_nested_level(
    mock_tree, mock_bytes, view
):
    """The dispatcher's mkdir is single-level, so a nested repo path
    needs one call per missing segment; a level that is already there is
    left alone, which is why /work is absent from the list."""
    record, calls, tree, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"x"
    await download_cmd(
        *leaf_args(
            texts=("acme/widget", "sub/b.json"),
            flags={"local_dir": PathSpec.from_str_path("/work/out")},
            vfs=record,
        )
    )
    made = [path for op, path, _ in calls if op == "mkdir"]
    assert made == ["/work/out", "/work/out/sub"]
    assert "/work/out/sub/b.json" in tree


SHA = "c" * 40


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_a_cache_download_lays_out_blobs_a_ref_and_snapshot_links(
    mock_tree, mock_bytes, mock_head
):
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"payload"
    mock_head.return_value = SHA
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        args = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"cache_dir": PathSpec.from_str_path("/work/cache")},
            vfs=files,
        )
        out, _ = await download_cmd(*args)
        again, _ = await download_cmd(*args)
        preview = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={
                "cache_dir": PathSpec.from_str_path("/work/cache"),
                "dry_run": True,
                "json": True,
            },
            vfs=files,
        )
        assert (
            await _text(await download_cmd(*preview))
            == '[{"file": "a.txt", "size": "-"}]\n'
        )
        force_preview = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={
                "cache_dir": PathSpec.from_str_path("/work/cache"),
                "dry_run": True,
                "force_download": True,
                "json": True,
            },
            vfs=files,
        )
        assert await _text(await download_cmd(*force_preview)) == (
            '[{"file": "a.txt", "size": "10.0"}]\n'
        )
        forced = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={
                "cache_dir": PathSpec.from_str_path("/work/cache"),
                "force_download": True,
            },
            vfs=files,
        )
        await download_cmd(*forced)
        layout = await ws.shell(
            "cd /work/cache/models--acme--widget && find . | sort && "
            "cat refs/main && echo && cat snapshots/*/a.txt"
        )
        listing = (await materialize(layout.stdout)).decode()
    snapshot = f"/work/cache/models--acme--widget/snapshots/{SHA}"
    expected = f"✓ Downloaded\n  path: {snapshot}/a.txt\n".encode()
    assert await materialize(out) == expected
    assert await materialize(again) == expected
    # The second line found the blob and the link and fetched nothing; the
    # forced one fetched again.
    assert mock_bytes.await_count == 2
    lines = listing.split("\n")
    assert f"./snapshots/{SHA}/a.txt" in lines
    assert "./refs/main" in lines
    assert any(line.startswith("./blobs/") for line in lines)
    assert lines[-2:] == [SHA, "payload"]


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_older_download_finishing_last_keeps_the_new_ref(
    mock_tree, mock_bytes, mock_head
):
    newer = "d" * 40
    mock_head.return_value = SHA
    mock_tree.side_effect = [
        TREE,
        {"a.txt": parse_entry(file_row("a.txt", oid="changed"))},
    ]
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        args = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"cache_dir": PathSpec.from_str_path("/work/cache")},
            vfs=files,
        )

        async def transfer(_account, url):
            if url.endswith(f"/resolve/{SHA}/a.txt"):
                mock_head.return_value = newer
                await download_cmd(*args)
                return b"old"
            assert url.endswith(f"/resolve/{newer}/a.txt")
            return b"new"

        mock_bytes.side_effect = transfer
        await download_cmd(*args)
        assert [call.args[1] for call in mock_tree.await_args_list] == [
            SHA,
            newer,
        ]
        layout = await ws.shell(
            "cd /work/cache/models--acme--widget && "
            f"cat refs/main snapshots/{SHA}/a.txt snapshots/{newer}/a.txt"
        )
        assert layout.stdout == newer.encode() + b"oldnew"


@pytest.mark.asyncio
@pytest.mark.parametrize("release", [True, False])
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_ref_writer_waits_for_the_other_writer(
    mock_tree, mock_bytes, mock_head, release
):
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"content"
    root = "/work/cache/models--acme--widget"
    ref = f"{root}/refs/main"
    lock = PathSpec.from_str_path(f"{ref}.lock")
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        await ws.shell(f"mkdir -p {lock.virtual} && printf old > {ref}")

        class WriterClock(ManualClock):
            async def sleep(self, seconds: float) -> None:
                await super().sleep(seconds)
                assert mock_head.await_count == 1
                if release:
                    await ws.vfs.rmdir(lock)

        clock = WriterClock()

        async def head(_hub):
            if mock_head.await_count > 1:
                assert clock.monotonic() > 0
                assert await files.is_dir(lock)
            return SHA

        write = files.write

        async def guarded_write(path, data):
            if path.virtual == ref:
                assert await files.is_dir(lock)
            await write(path, data)

        mock_head.side_effect = head
        args = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"cache_dir": PathSpec.from_str_path("/work/cache")},
            vfs=files,
        )
        with patch.object(files, "write", guarded_write):
            await run_with_system_clock(clock, download_cmd(*args))
        assert clock.monotonic() > 0
        assert mock_head.await_count == (2 if release else 1)
        assert await files.is_dir(lock) is not release
        assert (await ws.shell(f"cat {ref}")).stdout == (
            SHA.encode() if release else b"old"
        )


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_post_vfs_denial_releases_the_created_ref_lock(
    mock_tree, mock_bytes, mock_head
):
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"content"
    mock_head.return_value = SHA
    ref = "/work/cache/models--acme--widget/refs/main"
    lock = PathSpec.from_str_path(f"{ref}.lock")
    writes = []

    class DenyLock(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> Deny | None:
            if ctx.write and ctx.path.virtual == lock.virtual:
                writes.append(ctx.call.name)
                if ctx.call.name == "mkdir":
                    return Deny("lock creation refused")
            return None

    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.policies.add(DenyLock())
        args = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"cache_dir": PathSpec.from_str_path("/work/cache")},
            vfs=ws.vfs,
        )
        with pytest.raises(PolicyDenied):
            await download_cmd(*args)
        assert writes == ["mkdir", "rmdir"]
        assert mock_head.await_count == 1
        assert not await ws.vfs.exists(lock)
        assert not await ws.vfs.exists(PathSpec.from_str_path(ref))


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_aborted_line_releases_the_lock_after_the_final_check(
    mock_tree, mock_bytes, mock_head
):
    stopped = asyncio.Event()

    async def head(_hub):
        if mock_head.await_count == 2:
            stopped.set()
            raise asyncio.CancelledError
        return SHA

    mock_head.side_effect = head
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"content"
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        args = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"cache_dir": PathSpec.from_str_path("/work/cache")},
            vfs=ws.vfs,
        )
        token = bind_caller(current_caller().changed({"aborts": (stopped,)}))
        try:
            with pytest.raises(asyncio.CancelledError):
                await download_cmd(*args)
        finally:
            reset_caller(token)
        assert stopped.is_set()
        refs = PathSpec.from_str_path("/work/cache/models--acme--widget/refs")
        assert await ws.vfs.readdir(refs) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("rival", [False, True])
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_cancel_during_mkdir_releases_only_our_ref_lock(
    mock_tree, mock_bytes, mock_head, rival
):
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"content"
    mock_head.return_value = SHA
    ref = "/work/cache/models--acme--widget/refs/main"
    lock = PathSpec.from_str_path(f"{ref}.lock")
    started, resume, finished = (
        asyncio.Event(),
        asyncio.Event(),
        asyncio.Event(),
    )
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:

        async def dispatch(op, path, **kwargs):
            if op != "mkdir" or path.virtual != lock.virtual:
                return await ws.dispatch(op, path, **kwargs)
            started.set()
            await resume.wait()
            try:
                return await ws.dispatch(op, path, **kwargs)
            finally:
                finished.set()

        args = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"cache_dir": PathSpec.from_str_path("/work/cache")},
            vfs=Files(dispatch, ws._namespace.readers(lambda _s: None)),
        )
        task = asyncio.create_task(download_cmd(*args))
        await asyncio.wait_for(started.wait(), 5)
        if rival:
            await ws.vfs.mkdir(lock)
        task.cancel()
        resume.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert finished.is_set()
        assert mock_head.await_count == 1
        assert await ws.vfs.is_dir(lock) is rival
        assert not await ws.vfs.exists(PathSpec.from_str_path(ref))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "revision,heads,previous",
    [
        (SHA, [SHA], False),
        ("main", [""], False),
        ("v1", [SHA, ""], False),
        ("v1", [SHA, HfHubError("gone", 404, "RevisionNotFound")], False),
        ("v1", [SHA, HfHubError("gone", 404, "RevisionNotFound")], True),
    ],
)
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_cache_without_a_resolvable_ref(
    mock_tree, mock_bytes, mock_head, revision, heads, previous
):
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"content"
    mock_head.side_effect = heads
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        root = "/work/cache/models--acme--widget"
        ref = f"{root}/refs/{revision}"
        if previous:
            await ws.shell(f"mkdir -p {root}/refs && printf old > {ref}")
        out, io = await download_cmd(
            *leaf_args(
                texts=("acme/widget", "a.txt"),
                flags={
                    "cache_dir": PathSpec.from_str_path("/work/cache"),
                    "revision": revision,
                    "quiet": True,
                },
                vfs=files,
            )
        )
        snapshot = heads[0] or revision
        path = f"{root}/snapshots/{snapshot}/a.txt"
        assert await materialize(out) == f"{path}\n".encode()
        assert [r.path.virtual for r in io.records] == [path]
        assert mock_head.await_count == len(heads)
        assert mock_tree.await_args.args[1] == snapshot
        assert mock_bytes.await_args.args[1].endswith(
            f"/resolve/{snapshot}/a.txt"
        )
        assert not await files.exists(PathSpec.from_str_path(f"{ref}.lock"))
        if previous:
            assert (await ws.shell(f"cat {ref}")).stdout == b"old"
        else:
            assert not await files.exists(PathSpec.from_str_path(ref))
        assert (await ws.shell(f"cat {path}")).stdout == b"content"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        HfHubError("denied", 403, "RevisionNotFound"),
        HfHubError("missing", 404),
        HfHubError("unavailable", 503),
        TimeoutError("timeout"),
    ],
)
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_ref_recheck_propagates_other_errors(
    mock_tree, mock_bytes, mock_head, error
):
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"content"
    mock_head.side_effect = [SHA, error]
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        args = leaf_args(
            texts=("acme/widget", "a.txt"),
            flags={"cache_dir": PathSpec.from_str_path("/work/cache")},
            vfs=files,
        )
        with pytest.raises(type(error)) as raised:
            await download_cmd(*args)
        assert raised.value is error
        ref = "/work/cache/models--acme--widget/refs/main"
        assert not await files.exists(PathSpec.from_str_path(ref))
        assert not await files.exists(PathSpec.from_str_path(f"{ref}.lock"))


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_empty_and_failed_snapshots_keep_the_previous_ref(
    mock_tree, mock_bytes, mock_head
):
    mock_tree.return_value = TREE
    mock_head.return_value = SHA
    mock_bytes.side_effect = [b"first", HfHubError("second failed", 500)]
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        root = "/work/cache/models--acme--widget"
        await ws.shell(
            f"mkdir -p {root}/refs && printf old > {root}/refs/main"
        )
        flags = {
            "cache_dir": PathSpec.from_str_path("/work/cache"),
            "max_workers": 1,
            "quiet": True,
        }
        empty = leaf_args(
            texts=("acme/widget", "missing1", "missing2"),
            flags=flags,
            vfs=files,
        )
        assert (
            await _text(await download_cmd(*empty))
            == f"{root}/snapshots/{SHA}\n"
        )
        mock_bytes.assert_not_awaited()
        assert (await ws.shell(f"cat {root}/refs/main")).stdout == b"old"
        with pytest.raises(HfHubError, match="second failed"):
            await download_cmd(
                *leaf_args(texts=("acme/widget",), flags=flags, vfs=files)
            )
        assert mock_bytes.await_count == 2
        assert (await ws.shell(f"cat {root}/refs/main")).stdout == b"old"


@pytest.mark.asyncio
async def test_download_requires_a_local_dir(view):
    """Upstream defaults to ~/.cache/huggingface, which a workspace has
    no equivalent of, so this must not silently resolve somewhere the
    agent cannot see."""
    record, _, _, _ = view
    with pytest.raises(UsageError, match="--local-dir"):
        await download_cmd(*leaf_args(texts=("acme/widget",), vfs=record))


@pytest.mark.asyncio
async def test_download_requires_a_repo_id(view):
    record, _, _, _ = view
    with pytest.raises(UsageError, match="repo_id"):
        await download_cmd(
            *leaf_args(
                flags={"local_dir": PathSpec.from_str_path("/work")},
                vfs=record,
            )
        )


@pytest.mark.asyncio
async def test_download_needs_a_workspace():
    with pytest.raises(UsageError, match="workspace"):
        await download_cmd(
            *leaf_args(
                texts=("acme/widget",),
                flags={"local_dir": PathSpec.from_str_path("/work")},
            )
        )


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_a_snapshot_filter_matching_nothing_still_succeeds(
    mock_tree, view
):
    record, calls, _, _ = view
    mock_tree.return_value = TREE
    args = leaf_args(
        texts=("acme/widget",),
        flags={
            "local_dir": PathSpec.from_str_path("/work/out"),
            "include": ["zzz*"],
        },
        vfs=record,
    )
    assert (
        await _text(await download_cmd(*args))
        == "✓ Downloaded\n  path: /work/out\n"
    )
    assert not calls


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_previews_empty_and_unknown_size_selections(mock_tree, view):
    record, calls, _, _ = view
    mock_tree.return_value = {
        "café.txt": parse_entry({"path": "café.txt"}),
        "other.txt": parse_entry(file_row("other.txt", 1750)),
    }
    empty = leaf_args(
        texts=("acme/widget",),
        flags={"dry_run": True, "include": ["*.json"]},
        vfs=record,
    )
    assert await _text(await download_cmd(*empty)) == (
        "[dry-run] Will download 0 files (out of 0) totalling 0.0.\nNo results found.\n"
    )
    preview = leaf_args(
        texts=("acme/widget",),
        flags={"dry_run": True, "json": True},
        vfs=record,
    )
    assert await _text(await download_cmd(*preview)) == (
        '[{"file": "caf\\u00e9.txt", "size": "0.0"}, '
        '{"file": "other.txt", "size": "1.8K"}]\n'
    )
    assert not calls


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_relative_destination_prints_a_file_or_snapshot_path(
    mock_tree, mock_bytes, view
):
    record, _, tree, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"payload"
    flags = {
        "local_dir": PathSpec.from_str_path("./out", cwd="/work"),
        "quiet": True,
    }
    single = leaf_args(
        texts=("acme/widget", "sub/b.json"), flags=flags, vfs=record
    )
    assert await _text(await download_cmd(*single)) == "out/sub/b.json\n"
    assert tree["/work/out/sub/b.json"] == b"payload"
    snapshot = leaf_args(
        texts=("acme/widget", "sub/"), flags=flags, vfs=record
    )
    assert await _text(await download_cmd(*snapshot)) == "/work/out\n"


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_dry_run_selects_a_folder_without_transferring(
    mock_tree, mock_bytes, view
):
    record, calls, _, _ = view
    mock_tree.return_value = {
        **TREE,
        "sub/b.json": parse_entry(file_row("sub/b.json", 1250)),
    }
    for flags, expected in [
        ({"json": True}, '[{"file": "sub/b.json", "size": "1.2K"}]\n'),
        ({"quiet": True}, "sub/b.json\n"),
        (
            {"format": "agent"},
            "[dry-run] Will download 1 files (out of 1) totalling 1.2K.\n"
            "file\tsize\nsub/b.json\t1.2K\n",
        ),
        (
            {},
            "[dry-run] Will download 1 files (out of 1) totalling 1.2K.\n"
            "FILE       SIZE\n---------- ----\nsub/b.json 1.2K\n",
        ),
    ]:
        args = leaf_args(
            texts=("acme/widget", "sub/"),
            flags={"dry_run": True, **flags},
            vfs=record,
        )
        assert await _text(await download_cmd(*args)) == expected
    mock_bytes.assert_not_awaited()
    assert not calls


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_download_tells_the_three_absences_apart(mock_tree, view):
    """Use the revision probe to identify a missing repo, revision or file."""
    record, _, _, _ = view
    mock_tree.return_value = {}
    cases = [
        (Absence.REPO, (), "Repository Not Found"),
        (Absence.REVISION, (), "Invalid rev id"),
        (Absence.PRESENT, ("nope.txt",), "Entry Not Found"),
    ]
    for absence, names, expected in cases:
        with patch(
            "mirage.commands.cli.builtin.hf.download.classify_absence",
            AsyncMock(return_value=absence),
        ):
            with pytest.raises(HfHubError, match=expected):
                await download_cmd(
                    *leaf_args(
                        texts=("acme/widget", *names),
                        flags={
                            "local_dir": PathSpec.from_str_path("/work/out")
                        },
                        vfs=record,
                    )
                )


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_quiet_prints_the_single_file_path(mock_tree, mock_bytes, view):
    record, _, _, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"x"
    text = await _text(
        await download_cmd(
            *leaf_args(
                texts=("acme/widget", "a.txt"),
                flags={
                    "local_dir": PathSpec.from_str_path("/work/out"),
                    "quiet": True,
                },
                vfs=record,
            )
        )
    )
    assert text == "/work/out/a.txt\n"


def test_refuse_variadic_accepts_real_filenames():
    """Upstream's --include is nargs='*'; mirage's grammar has no
    variadic option value, so the second pattern would land as a
    filename operand and be looked for literally. Only a glob-shaped
    operand is that mistake; a real filename is not."""
    refuse_variadic(["a.txt"], "--include", ["*.json"])


def test_refuse_variadic_names_the_spelling_that_works():
    with pytest.raises(UsageError) as caught:
        refuse_variadic(["*.txt"], "--include", ["*.json"])
    assert "write --include '*.json' --include '*.txt'" in str(caught.value)


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_download_refuses_the_upstream_variadic_line(
    mock_tree, mock_bytes, view
):
    record, _, _, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"x"
    with pytest.raises(UsageError, match="--include"):
        await download_cmd(
            *leaf_args(
                texts=("acme/widget", "*.json"),
                flags={
                    "include": ["*.txt"],
                    "local_dir": PathSpec.from_str_path("/work/out"),
                },
                vfs=record,
            )
        )


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_download_fetches_with_a_bounded_pool(
    mock_tree, mock_bytes, view
):
    """The bound is the point, not the parallelism: the Hub rate-limits
    its resolvers, so a repository of many small files must not fan out
    without one."""
    record, _, tree, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"x"
    await download_cmd(
        *leaf_args(
            texts=("acme/widget",),
            flags={
                "local_dir": PathSpec.from_str_path("/work/out"),
                "max_workers": 2,
            },
            vfs=record,
        )
    )
    assert "/work/out/a.txt" in tree
    assert "/work/out/sub/b.json" in tree


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_a_named_file_is_fetched_whatever_exclude_says(
    mock_tree, mock_bytes, view
):
    record, _, _, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"x"
    text = await _text(
        await download_cmd(
            *leaf_args(
                texts=("acme/widget", "a.txt"),
                flags={
                    "local_dir": PathSpec.from_str_path("/work/out"),
                    "exclude": ["*.txt"],
                },
                vfs=record,
            )
        )
    )
    assert text == "✓ Downloaded\n  path: /work/out/a.txt\n"


@pytest.mark.asyncio
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_one_named_file_needs_no_pool_but_more_refuse_one_under_one(
    mock_tree, mock_bytes, view
):
    """Upstream fetches one named file without a pool and hands any other
    download to a thread pool, which refuses a size under 1."""
    record, _, _, _ = view
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"x"
    flags = {
        "local_dir": PathSpec.from_str_path("/work/out"),
        "max_workers": 0,
    }
    text = await _text(
        await download_cmd(
            *leaf_args(texts=("acme/widget", "a.txt"), flags=flags, vfs=record)
        )
    )
    assert text == "✓ Downloaded\n  path: /work/out/a.txt\n"
    with pytest.raises(UsageError, match="max_workers must be greater than 0"):
        await download_cmd(
            *leaf_args(
                texts=("acme/widget", "a.txt", "sub/b.json"),
                flags=flags,
                vfs=record,
            )
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "head,flags,env,snapshot",
    [
        (
            SHA,
            {},
            {"HF_HUB_CACHE": "/work/hc"},
            f"/work/hc/models--acme--widget/snapshots/{SHA}",
        ),
        (
            "",
            {"cache_dir": PathSpec.from_str_path("/work/cache")},
            {},
            "/work/cache/models--acme--widget/snapshots/main",
        ),
    ],
    ids=["cache-from-the-environment", "no-head-commit"],
)
@patch("mirage.commands.cli.builtin.hf.download.head_commit")
@patch("mirage.commands.cli.builtin.hf.download.hub_bytes")
@patch("mirage.commands.cli.builtin.hf.download.fetch_repo_tree")
async def test_a_cache_download_finds_its_cache_and_names_its_snapshot(
    mock_tree, mock_bytes, mock_head, head, flags, env, snapshot
):
    mock_tree.return_value = TREE
    mock_bytes.return_value = b"x"
    mock_head.return_value = head
    with Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        client, paths, texts, ctx = leaf_args(
            texts=("acme/widget", "a.txt"), flags=flags, vfs=files
        )
        out, _ = await download_cmd(
            client, paths, texts, dataclasses.replace(ctx, env=env)
        )
        text = (await materialize(out)).decode()
    assert text == f"✓ Downloaded\n  path: {snapshot}/a.txt\n"
