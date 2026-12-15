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

import os
import threading
from contextlib import contextmanager

import pytest

from mirage.observe.disk_store import DiskObserverStore
from mirage.observe.observer import Observer
from mirage.observe.store import ObserverStore

pytestmark = pytest.mark.asyncio


async def test_append_and_write(tmp_path):
    store = DiskObserverStore(str(tmp_path / "obs"))
    assert isinstance(store, ObserverStore)
    await store.append("/d/s.jsonl", b"a\n")
    await store.append("/d/s.jsonl", b"b\n")
    assert await store.read_all() == {"/d/s.jsonl": b"a\nb\n"}
    await store.write("/d/s.jsonl", b"new\n")
    assert await store.read_all() == {"/d/s.jsonl": b"new\n"}


async def test_observer_over_disk_round_trip(tmp_path):
    obs = Observer(store=DiskObserverStore(str(tmp_path / "obs")))
    await obs.log_clear(session="s1")
    events = await obs.events()
    assert events[-1]["type"] == "clear"
    assert events[-1]["session"] == "s1"


async def test_read_matching_filters_by_suffix(tmp_path):
    store = DiskObserverStore(str(tmp_path / "obs"))
    await store.append("/d1/s1.jsonl", b"a\n")
    await store.append("/d1/s2.jsonl", b"b\n")
    await store.append("/d2/s1.jsonl", b"c\n")
    files = await store.read_matching("/s1.jsonl")
    assert files == {"/d1/s1.jsonl": b"a\n", "/d2/s1.jsonl": b"c\n"}


async def test_scan_and_clear_run_off_loop(tmp_path, monkeypatch):
    store = DiskObserverStore(str(tmp_path / "obs"))
    assert await store.read_all() == {}
    await store.append("/d/s.jsonl", b"a\n")
    loop_thread = threading.get_ident()
    scandir = os.scandir

    def off_loop(entries):
        for entry in entries:
            assert threading.get_ident() != loop_thread
            yield entry

    @contextmanager
    def checked(path):
        with scandir(path) as entries:
            yield off_loop(entries)

    monkeypatch.setattr(os, "scandir", checked)
    assert await store.read_all() == {"/d/s.jsonl": b"a\n"}
    await store.clear()
    assert not (tmp_path / "obs").exists()


async def test_read_and_clear_leave_link_targets_alone(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    log = outside / "s.jsonl"
    log.write_bytes(b"outside")
    root = tmp_path / "obs"
    root.mkdir()
    (root / "dir").symlink_to(outside, target_is_directory=True)
    (root / "file").symlink_to(log)
    store = DiskObserverStore(str(root))
    assert await store.read_all() == {}
    await store.clear()
    assert not root.exists()
    root.symlink_to(outside, target_is_directory=True)
    store = DiskObserverStore(str(root) + os.sep)
    assert await store.read_all() == {}
    await store.clear()
    assert root.is_symlink()
    assert log.read_bytes() == b"outside"


@pytest.mark.skipif(
    os.geteuid() == 0, reason="root ignores the permission bits under test"
)
async def test_an_unreadable_directory_raises_instead_of_reading_empty(
    tmp_path,
):
    root = tmp_path / "obs"
    store = DiskObserverStore(str(root))
    await store.append("/d/s.jsonl", b"a\n")
    child = root / "d"
    child.chmod(0o000)
    try:
        with pytest.raises(PermissionError):
            await store.read_all()
        with pytest.raises(PermissionError):
            await store.clear()
    finally:
        child.chmod(0o755)
