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
import io
from typing import Any

import pytest

from mirage import Workspace
from mirage.types import FileType, MountMode
from mirage.utils.dates import epoch_to_iso
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace, NodeMeta
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.mount.namespace.store import NodeFields


@pytest.fixture
def namespace(registry):
    return Namespace(registry)


def test_resolve_delegates_to_registry(namespace, registry):
    assert namespace.resolve("/data/hello.txt") == registry.resolve(
        "/data/hello.txt"
    )


def test_resolve_follow_noop_without_links(namespace):
    assert namespace.resolve(
        "/data/hello.txt", follow=True
    ) == namespace.resolve("/data/hello.txt", follow=False)


def test_resolve_unknown_path_raises(namespace):
    with pytest.raises(ValueError, match="no mount"):
        namespace.resolve("/unknown/x.txt")


def test_mount_for_delegates_to_registry(namespace, registry):
    assert namespace.mount_for("/data/hello.txt") is registry.mount_for(
        "/data/hello.txt"
    )


@pytest.mark.asyncio
async def test_symlink_readlink_roundtrip_verbatim(namespace):
    await namespace.symlink("/data/link", "/data/hello.txt", 1.0)
    assert namespace.is_link("/data/link")
    assert namespace.readlink("/data/link") == "/data/hello.txt"


def test_readlink_missing_returns_none(namespace):
    assert namespace.readlink("/data/nope") is None


@pytest.mark.asyncio
async def test_symlink_stores_relative_target_verbatim(namespace):
    await namespace.symlink("/data/link", "hello.txt", 1.0)
    assert namespace.readlink("/data/link") == "hello.txt"


@pytest.mark.asyncio
async def test_unlink_removes_link(namespace):
    await namespace.symlink("/data/link", "/data/hello.txt", 1.0)
    assert await namespace.unlink("/data/link") is True
    assert namespace.is_link("/data/link") is False
    assert await namespace.unlink("/data/link") is False


@pytest.mark.asyncio
async def test_link_map_follows_each_link_change_in_table_order(namespace):
    # The map is edited in place, or copied first once a caller holds it,
    # and always matches the links the table holds, in its order.
    def agrees() -> bool:
        held = list(namespace.symlink_targets().items())
        return held == namespace.nodes.symlink_targets()

    await namespace.set_attrs("/data/o", mode=0o600)
    await namespace.symlink("/data/a", "/data/x", 1.0)
    held = namespace.symlink_targets()
    before = dict(held)
    await namespace.symlink("/data/b", "/data/y", 1.0)
    assert agrees()
    await namespace.symlink("/data/a", "/data/z", 1.0)
    await namespace.symlink("/data/c", "/data/v", 1.0)
    assert agrees()
    await namespace.symlink("/data/o", "/data/w", 1.0)
    assert agrees()
    await namespace.unlink("/data/a")
    await namespace.unlink("/data/c")
    assert agrees()
    assert held == before


@pytest.mark.asyncio
async def test_rename_moves_link(namespace):
    await namespace.symlink("/data/a", "/data/hello.txt", 1.0)
    assert await namespace.rename("/data/a", "/data/b") is True
    assert namespace.is_link("/data/a") is False
    assert namespace.readlink("/data/b") == "/data/hello.txt"


@pytest.mark.asyncio
async def test_resolve_follows_link_to_target_mount(namespace):
    await namespace.symlink("/data/link", "/data/hello.txt", 1.0)
    assert namespace.resolve("/data/link", follow=True) == namespace.resolve(
        "/data/hello.txt"
    )


@pytest.mark.asyncio
async def test_resolve_no_follow_keeps_link_path(namespace, registry):
    await namespace.symlink("/data/link", "/data/hello.txt", 1.0)
    assert namespace.resolve("/data/link", follow=False) == registry.resolve(
        "/data/link"
    )


@pytest.mark.asyncio
async def test_resolve_cycle_raises(namespace):
    from mirage.utils.errors import CycleError

    await namespace.symlink("/data/a", "/data/b", 1.0)
    await namespace.symlink("/data/b", "/data/a", 1.0)
    with pytest.raises(CycleError):
        namespace.resolve("/data/a", follow=True)


@pytest.mark.asyncio
async def test_follow_resolves_prefix_links(namespace):
    await namespace.symlink("/data/link", "/data/real", 1.0)
    assert namespace.follow("/data/link/f.txt") == "/data/real/f.txt"
    assert namespace.follow("/data/other") == "/data/other"


def test_follow_identity_without_links(namespace):
    assert namespace.follow("/data/x") == "/data/x"


@pytest.mark.asyncio
async def test_purge_under_drops_nested_entries(namespace):
    await namespace.symlink("/data/sub/a", "/t1", 1.0)
    await namespace.symlink("/data/sub/deep/b", "/t2", 1.0)
    await namespace.symlink("/data/keep", "/t3", 1.0)
    assert await namespace.purge_under("/data/sub") == 2
    assert namespace.is_link("/data/keep") is True
    assert namespace.is_link("/data/sub/a") is False


@pytest.mark.asyncio
async def test_purge_under_keeps_a_mount_below():
    ws = Workspace({"/data": RAMVFS(), "/data/sub/m": RAMVFS()})
    try:
        await ws.namespace.symlink("/data/sub/a", "/t1", 1.0)
        await ws.namespace.symlink("/data/sub/m/b", "/t2", 1.0)
        assert await ws.namespace.purge_under("/data/sub") == 1
        assert ws.namespace.is_link("/data/sub/m/b") is True
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rename_under_keeps_a_mount_below():
    ws = Workspace({"/data": RAMVFS(), "/data/sub/m": RAMVFS()})
    try:
        await ws.namespace.symlink("/data/sub/a", "/t1", 1.0)
        await ws.namespace.symlink("/data/sub/m/b", "/t2", 1.0)
        assert await ws.namespace.rename_under("/data/sub", "/data/new") == 1
        assert ws.namespace.is_link("/data/new/a") is True
        assert ws.namespace.is_link("/data/sub/m/b") is True
        assert ws.namespace.is_link("/data/new/m/b") is False
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_drop_overlays_under_keeps_links_and_siblings(namespace):
    await namespace.set_attrs("/data/sub", mode=0o700)
    await namespace.set_attrs("/data/sub/deep/x", mode=0o600)
    await namespace.set_attrs("/data/sub2", mode=0o600)
    await namespace.symlink("/data/sub/link", "/t1", 1.0)
    assert await namespace.drop_overlays_under(["/data/sub"]) == 2
    assert namespace.meta_for("/data/sub") is None
    assert namespace.meta_for("/data/sub/deep/x") is None
    assert namespace.meta_for("/data/sub2") is not None
    assert namespace.is_link("/data/sub/link") is True


@pytest.mark.asyncio
async def test_set_attrs_creates_overlay_node(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o601, uid=500, gid="dev")
    meta = namespace.meta_for("/data/f.txt")
    assert meta.target is None
    assert meta.mode == 0o601
    assert meta.uid == 500
    assert meta.gid == "dev"
    assert namespace.is_link("/data/f.txt") is False


@pytest.mark.asyncio
async def test_set_attrs_partial_update_keeps_fields(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o600)
    await namespace.set_attrs("/data/f.txt", uid="alice")
    meta = namespace.meta_for("/data/f.txt")
    assert meta.mode == 0o600
    assert meta.uid == "alice"


@pytest.mark.asyncio
async def test_set_attrs_on_link_keeps_target(namespace):
    await namespace.symlink("/data/link", "/t1", 1.0)
    await namespace.set_attrs("/data/link", mtime=2.0)
    meta = namespace.meta_for("/data/link")
    assert meta.target == "/t1"
    assert meta.mtime == 2.0
    assert namespace.readlink("/data/link") == "/t1"


@pytest.mark.asyncio
async def test_overlay_nodes_are_not_links(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o600)
    assert namespace.symlink_targets() == {}


@pytest.mark.asyncio
async def test_unlink_drops_overlay_node(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o600)
    await namespace.unlink("/data/f.txt")
    assert namespace.meta_for("/data/f.txt") is None


@pytest.mark.asyncio
async def test_rename_moves_overlay_node(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o600)
    await namespace.rename("/data/f.txt", "/data/g.txt")
    assert namespace.meta_for("/data/f.txt") is None
    assert namespace.meta_for("/data/g.txt").mode == 0o600


@pytest.mark.asyncio
async def test_clear_times_keeps_mode_and_ownership(namespace):
    await namespace.set_attrs(
        "/data/f.txt",
        mode=0o601,
        uid=500,
        mtime=1.0,
        atime="2026-03-04T12:00:00+00:00",
    )
    await namespace.clear_times("/data/f.txt")
    meta = namespace.meta_for("/data/f.txt")
    assert meta.mtime is None
    assert meta.atime is None
    assert meta.mode == 0o601
    assert meta.uid == 500


@pytest.mark.asyncio
async def test_clear_times_drops_time_only_node(namespace):
    await namespace.set_attrs("/data/f.txt", mtime=1.0)
    await namespace.clear_times("/data/f.txt")
    assert namespace.meta_for("/data/f.txt") is None


@pytest.mark.asyncio
async def test_clear_times_leaves_links_alone(namespace):
    await namespace.symlink("/data/link", "/t1", 1.0)
    await namespace.clear_times("/data/link")
    assert namespace.meta_for("/data/link").mtime == 1.0


@pytest.mark.asyncio
async def test_unlink_glob_matches_segment_wise(namespace):
    await namespace.set_attrs("/data/a.log", mode=0o600)
    await namespace.set_attrs("/data/sub/b.log", mode=0o600)
    await namespace.set_attrs("/data/keep.txt", mode=0o600)
    assert await namespace.unlink_glob("/data/*.log") == 1
    assert namespace.meta_for("/data/a.log") is None
    assert namespace.meta_for("/data/sub/b.log") is not None
    assert namespace.meta_for("/data/keep.txt") is not None


@pytest.mark.asyncio
async def test_unlink_glob_purges_under_matched_dirs(namespace):
    await namespace.set_attrs("/data/sub/deep/a.txt", mode=0o600)
    await namespace.set_attrs("/data/other.txt", mode=0o600)
    assert await namespace.unlink_glob("/data/s*") == 1
    assert namespace.meta_for("/data/sub/deep/a.txt") is None
    assert namespace.meta_for("/data/other.txt") is not None


@pytest.mark.asyncio
async def test_mutations_write_through_to_store(registry):
    store = RAMNamespaceStore()
    namespace = Namespace(registry, store=store)
    await namespace.symlink("/data/link", "/t1", 1.0)
    await namespace.set_attrs("/data/f.txt", mode=0o601)
    entries = await store.load()
    assert entries["/data/link"]["target"] == "/t1"
    assert entries["/data/f.txt"]["mode"] == 0o601
    await namespace.unlink("/data/f.txt")
    assert "/data/f.txt" not in await store.load()
    await namespace.rename("/data/link", "/data/moved")
    entries = await store.load()
    assert "/data/link" not in entries
    assert entries["/data/moved"]["target"] == "/t1"


class _ReadingStore(RAMNamespaceStore):
    # A durable store yields on every write, and a read gets in there.
    namespace: Namespace | None = None
    reads = 0

    async def set(self, path: str, fields: NodeFields) -> None:
        await asyncio.sleep(0)
        if self.namespace is not None:
            self.namespace.symlink_targets()
            self.reads += 1
        await super().set(path, fields)


@pytest.mark.asyncio
async def test_rename_under_moves_every_link_a_read_between_writes_sees(
    registry,
):
    store = _ReadingStore()
    namespace = Namespace(registry, store=store)
    await namespace.symlink("/data/src/a", "/t1", 1.0)
    await namespace.symlink("/data/src/b", "/t2", 1.0)
    store.namespace = namespace
    assert await namespace.rename_under("/data/src", "/data/dst") == 2
    assert store.reads == 2
    assert dict(namespace.symlink_targets()) == {
        "/data/dst/a": "/t1",
        "/data/dst/b": "/t2",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_update", [False, True])
async def test_rename_under_preserves_concurrent_destination_attrs(
    registry, cancel_update: bool
):
    started = asyncio.Event()
    resume = asyncio.Event()

    class PausedStore(RAMNamespaceStore):
        async def set(self, path: str, fields: NodeFields) -> None:
            if path == "/data/dst/a":
                started.set()
                await resume.wait()
            await super().set(path, fields)

    store = PausedStore()
    namespace = Namespace(registry, store=store)
    await namespace.set_attrs("/data/src/a", mode=0o600)
    await namespace.set_attrs("/data/src/b", mode=0o600)
    rename = asyncio.create_task(
        namespace.rename_under("/data/src", "/data/dst")
    )
    await started.wait()
    update = asyncio.create_task(
        namespace.set_attrs("/data/dst/b", mode=0o644)
    )
    try:
        await asyncio.sleep(0)
        if cancel_update:
            update.cancel()
        await asyncio.wait_for(namespace.set_attrs("/other", mode=0o640), 5)
    finally:
        resume.set()
        await rename
        if cancel_update:
            with pytest.raises(asyncio.CancelledError):
                await update
        else:
            await update
    assert (await store.load())["/data/dst/b"] == {"mode": 0o644}


@pytest.mark.asyncio
async def test_ensure_loaded_hydrates_from_store(registry):
    store = RAMNamespaceStore()
    await store.set("/data/link", {"target": "/t1", "mtime": 1.0})
    await store.set("/data/f.txt", {"mode": 0o601, "uid": 500})
    await store.set("/data/far.txt", {"uid": 2**60, "gid": -(2**63)})
    namespace = Namespace(registry, store=store)
    assert namespace.meta_for("/data/f.txt") is None
    await namespace.ensure_loaded()
    assert namespace.readlink("/data/link") == "/t1"
    assert namespace.meta_for("/data/f.txt").mode == 0o601
    assert namespace.meta_for("/data/f.txt").uid == 500
    far = namespace.meta_for("/data/far.txt")
    assert (far.uid, far.gid) == (2**60, -(2**63))


@pytest.mark.asyncio
async def test_replace_nodes_wins_over_store_content(registry):
    store = RAMNamespaceStore()
    await store.set("/data/stale", {"mode": 0o600})
    namespace = Namespace(registry, store=store)
    await namespace.replace_nodes({"/data/fresh": NodeMeta(mode=0o601)})
    await namespace.ensure_loaded()
    assert namespace.meta_for("/data/stale") is None
    assert namespace.meta_for("/data/fresh").mode == 0o601
    assert "/data/stale" not in await store.load()


@pytest.mark.asyncio
async def test_drop_attrs_removes_applied_fields(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o601, uid=500)
    await namespace.drop_attrs("/data/f.txt", ["mode"])
    meta = namespace.meta_for("/data/f.txt")
    assert meta.mode is None
    assert meta.uid == 500


@pytest.mark.asyncio
async def test_drop_attrs_deletes_emptied_node(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o601)
    await namespace.drop_attrs("/data/f.txt", ["mode"])
    assert namespace.meta_for("/data/f.txt") is None


@pytest.mark.asyncio
async def test_drop_attrs_keeps_link_target(namespace):
    await namespace.symlink("/data/link", "/t1", 1.0)
    await namespace.drop_attrs("/data/link", ["target", "mtime"])
    assert namespace.readlink("/data/link") == "/t1"
    assert namespace.meta_for("/data/link").mtime is None


@pytest.mark.asyncio
async def test_drop_attrs_missing_node_is_noop(namespace):
    await namespace.drop_attrs("/data/nope.txt", ["mode"])
    assert namespace.meta_for("/data/nope.txt") is None


@pytest.mark.asyncio
async def test_drop_overlay_removes_orphaned_node(namespace):
    await namespace.set_attrs("/data/f.txt", mode=0o601, uid=500)
    assert await namespace.drop_overlay("/data/f.txt") is True
    assert namespace.meta_for("/data/f.txt") is None


@pytest.mark.asyncio
async def test_drop_overlay_keeps_symlink(namespace):
    await namespace.symlink("/data/link", "/data/target", 1.0)
    assert await namespace.drop_overlay("/data/link") is False
    assert namespace.readlink("/data/link") == "/data/target"


@pytest.mark.asyncio
async def test_drop_overlay_missing_node_is_noop(namespace):
    assert await namespace.drop_overlay("/data/nope.txt") is False


def test_node_meta_fields_roundtrip():
    meta = NodeMeta(target="/t1", mtime=2.0, mode=0o640, uid=500, gid="dev")
    fields = meta.to_fields()
    assert "atime" not in fields
    restored = NodeMeta.from_fields(fields)
    assert restored == meta


def test_node_meta_from_fields_ignores_unknown_keys():
    restored = NodeMeta.from_fields({"mode": 0o600, "bogus": "x"})
    assert restored.mode == 0o600
    assert restored.target is None


@pytest.mark.asyncio
async def test_link_stat_at_reports_the_link_not_the_target(namespace):
    await namespace.symlink("/data/link", "/data/hello.txt", 1.0)
    st = namespace.link_stat_at("/data/link")
    assert st is not None
    assert st.name == "link"
    assert st.type == FileType.SYMLINK
    # GNU reports the target string's length, not the target's size.
    assert st.size == len("/data/hello.txt")


@pytest.mark.asyncio
async def test_link_stat_at_is_none_for_a_plain_overlay_node(namespace):
    await namespace.set_attrs("/data/hello.txt", mode=0o600)
    assert namespace.link_stat_at("/data/hello.txt") is None


def test_link_stat_at_is_none_for_an_unknown_path(namespace):
    assert namespace.link_stat_at("/data/nope") is None


@pytest.mark.asyncio
async def test_link_stat_size_counts_utf8_bytes_not_characters(namespace):
    await namespace.symlink("/data/link", "/data/éé", 1.0)
    st = namespace.link_stat_at("/data/link")
    assert st is not None
    assert st.size == len("/data/éé".encode())


@pytest.mark.asyncio
async def test_link_stat_carries_the_links_own_mtime(namespace):
    await namespace.symlink("/data/link", "/t", 1234.0)
    st = namespace.link_stat_at("/data/link")
    assert st is not None
    assert st.modified == epoch_to_iso(1234.0)


@pytest.mark.asyncio
async def test_link_names_under_is_one_level_of_names(namespace):
    # What a readdir row's mark needs: the names, one level, no stats.
    await namespace.symlink("/data/a", "/t1", 1.0)
    await namespace.symlink("/data/sub/b", "/t2", 1.0)
    assert namespace.link_names_under("/data") == {"a"}
    assert namespace.link_names_under("/other") == set()


@pytest.mark.asyncio
async def test_link_names_under_answers_for_the_directory_a_link_names(
    namespace,
):
    # A readdir of an alias is dispatched at its target and answers with
    # that directory's entries, so the marks come from there. Asking the
    # typed path left every link inside an aliased directory unmarked,
    # and a dir link inside it then read as a directory a walk recurses.
    await namespace.symlink("/data/real/lk", "/data/real/t.txt", 1.0)
    await namespace.symlink("/data/alias", "/data/real", 1.0)
    assert namespace.link_names_under("/data/alias") == {"lk"}


@pytest.mark.asyncio
async def test_link_stats_below_spans_the_whole_subtree(namespace):
    await namespace.symlink("/data/a", "/t1", 1.0)
    await namespace.symlink("/data/sub/b", "/t2", 1.0)
    await namespace.symlink("/data/sub/deep/c", "/t3", 1.0)
    await namespace.symlink("/other/d", "/t4", 1.0)
    found = sorted(path for path, _ in namespace.link_stats_below("/data"))
    assert found == ["/data/a", "/data/sub/b", "/data/sub/deep/c"]


@pytest.mark.asyncio
async def test_link_stats_below_does_not_match_a_sibling_name_prefix(
    namespace,
):
    await namespace.symlink("/data/a", "/t1", 1.0)
    await namespace.symlink("/database/b", "/t2", 1.0)
    found = [path for path, _ in namespace.link_stats_below("/data")]
    assert found == ["/data/a"]


@pytest.mark.asyncio
async def test_xattrs_live_on_the_node_and_leave_with_the_last_one(namespace):
    await namespace.set_xattr("/data/f.txt", "user.a", b"one")
    await namespace.set_attrs("/data/g.txt", mode=0o600)
    await namespace.set_xattr("/data/g.txt", "user.b", b"two")
    assert namespace.xattrs("/data/f.txt") == {"user.a": b"one"}
    await namespace.remove_xattr("/data/f.txt", "user.a")
    assert namespace.meta_for("/data/f.txt") is None
    await namespace.remove_xattr("/data/g.txt", "user.b")
    assert namespace.meta_for("/data/g.txt").mode == 0o600


def test_xattrs_ride_the_flat_fields_as_base64():
    meta = NodeMeta(mode=0o644, xattrs={"user.bin": b"\x00\xff"})
    fields = meta.to_fields()
    assert fields["xattr:user.bin"] == "AP8="
    assert NodeMeta.from_fields(fields) == meta


@pytest.mark.asyncio
async def test_xattrs_survive_a_store_round_trip(registry):
    store = RAMNamespaceStore()
    first = Namespace(registry, store=store)
    await first.set_xattr("/data/f.txt", "user.a", b"one")
    second = Namespace(registry, store=store)
    await second.ensure_loaded()
    assert second.xattrs("/data/f.txt") == {"user.a": b"one"}


@pytest.mark.asyncio
async def test_session_links_answer_as_the_session_sees():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(
        "mkdir /data/vault /data/pub; ln -s /data/vault/s.txt /data/lnk; "
        "ln -s /data/pub /data/pl"
    )
    ws.create_session("agent", profile={"paths": {"hide": ["/data/vault"]}})
    links = ws.namespace.session_links(ws.get_session("agent"))
    assert links.is_link("/data/pl")
    assert not links.is_link("/data/lnk")
    assert links.readlink("/data/lnk") is None
    assert links.link_stat_at("/data/lnk") is None
    assert dict(links.symlink_targets()) == {
        "/bin": "usr/bin",
        "/data/pl": "/data/pub",
    }
    assert [p for p, _ in links.link_stats_below("/data")] == ["/data/pl"]
    assert links.link_names_under("/data") == {"pl"}
    assert links.follow("/data/pl/x") == "/data/pub/x"
    assert links.follow("/data/vault/x") == "/data/vault/x"
    assert links.follow_parent("/data/pl/x") == "/data/pub/x"
    whole = ws.namespace.session_links(ws.get_session(ws.default_session_id))
    assert dict(whole.symlink_targets()) == ws.namespace.symlink_targets()
    assert whole.is_link("/data/lnk")


@pytest.mark.asyncio
async def test_the_bin_link_joins_only_the_scratch_root(monkeypatch):
    # Debian's /bin -> usr/bin joins the root the workspace adds; a VFS
    # mounted at / keeps its own top level, and so does a mount under /bin.
    # The choice reads the mount table alone, so loading asks no backend.
    scratch = Workspace({"/data": RAMVFS()})
    rooted = Workspace({"/": RAMVFS()})
    under = Workspace({"/data": RAMVFS(), "/bin/tools": RAMVFS()})

    async def unasked(
        self: MountEntry, op: str, *args: Any, **kwargs: Any
    ) -> Any:
        raise AssertionError(f"{op} reached {self.prefix}")

    monkeypatch.setattr(MountEntry, "call", unasked)
    try:
        for ws in (scratch, rooted, under):
            await ws.namespace.ensure_loaded()
        assert scratch.namespace.readlink("/bin") == "usr/bin"
        assert rooted.namespace.readlink("/bin") is None
        assert under.namespace.readlink("/bin") is None
    finally:
        monkeypatch.undo()
        for ws in (scratch, rooted, under):
            await ws.close()


@pytest.mark.asyncio
async def test_a_mount_added_under_bin_is_not_hidden_by_the_link():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    user = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert (await ws.shell("readlink /bin")).stdout == b"usr/bin\n"
        ws.add_mount("/bin", RAMVFS(), MountMode.WRITE)
        said = await ws.shell("echo hi > /bin/tool; ls /bin; readlink /bin")
        assert (said.stdout, said.exit_code) == (b"tool\n", 1)
        await user.shell("rm /bin && ln -s usr/bin /bin")
        user.add_mount("/bin/x", RAMVFS())
        assert user.namespace.readlink("/bin") == "usr/bin"
    finally:
        await ws.close()
        await user.close()


@pytest.mark.asyncio
async def test_a_snapshot_leaves_the_seeded_bin_link_to_be_seeded_again():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    buffer = io.BytesIO()
    try:
        await ws.shell("ln -s /data /data/lnk")
        assert set(ws.namespace.stored_nodes()) == {"/data/lnk"}
        await ws.snapshot(buffer)
    finally:
        await ws.close()
    restored = await Workspace.load(io.BytesIO(buffer.getvalue()))
    try:
        assert restored.namespace.readlink("/bin") == "usr/bin"
        assert set(restored.namespace.stored_nodes()) == {"/data/lnk"}
        restored.add_mount("/bin", RAMVFS(), MountMode.WRITE)
        assert restored.namespace.readlink("/bin") is None
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_a_changed_bin_link_is_the_users_and_stays():
    attrs = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    moved = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await attrs.namespace.ensure_loaded()
        await attrs.namespace.set_attrs("/bin", uid=123)
        assert set(attrs.namespace.stored_nodes()) == {"/bin"}
        attrs.add_mount("/bin/tools", RAMVFS())
        assert attrs.namespace.readlink("/bin") == "usr/bin"
        await moved.namespace.ensure_loaded()
        assert await moved.namespace.rename("/bin", "/old")
        assert await moved.namespace.rename("/old", "/bin")
        moved.add_mount("/bin/tools", RAMVFS())
        assert moved.namespace.readlink("/bin") == "usr/bin"
    finally:
        await attrs.close()
        await moved.close()
