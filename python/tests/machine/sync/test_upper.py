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

import asyncio
import errno

import pytest

from mirage import MountMode, Workspace
from mirage.machine.sync import DirtyOnMachineError
from mirage.machine.sync.upper import (
    LOWER_ONLY,
    MachineChanges,
    lower_reader,
    overlaps,
    run_lower_only,
)
from mirage.vfs.ram import RAMVFS
from mirage.vfs.sql import SqlVFS
from mirage.workspace.mount.spec import Mount


def test_a_marker_overlaps_itself_what_is_under_it_and_what_is_above_it():
    assert overlaps("/notes/a", "/notes/a")
    assert overlaps("/notes/a/b", "/notes/a")
    assert overlaps("/notes", "/notes/a")
    assert overlaps("/", "/notes/a")
    assert not overlaps("/notes/ab", "/notes/a")
    assert not overlaps("/notes/b", "/notes/a")


def test_dirty_paths_refuse_the_host_until_a_new_layer_is_bound():
    changes = MachineChanges("/notes/", lambda: MountMode.WRITE)
    epoch, covered = changes.bind("box", "layer-1", nonempty=False)
    assert covered == []
    assert changes.dirty("box", epoch, ["/notes/a"]) == ["/notes/a"]
    assert changes.holder("/notes/a/b") == "box"
    assert changes.holder("/notes/b") is None
    with pytest.raises(DirtyOnMachineError) as refused:
        changes.check("/notes")
    assert (refused.value.errno, refused.value.machine) == (errno.EBUSY, "box")
    changes.check("/notes/b")
    again, covered = changes.bind("box", "layer-1", nonempty=True)
    assert (again > epoch, covered) == (True, ["/notes/a"])
    with pytest.raises(OSError) as stale:
        changes.dirty("box", epoch, ["/notes/b"])
    assert stale.value.errno == errno.ESTALE
    fresh, covered = changes.bind("box", "layer-2", nonempty=False)
    assert (fresh != epoch, covered) == (True, [])
    assert changes.holder("/notes/a") is None


def test_a_layer_the_host_never_saw_with_changes_covers_the_mount_root():
    changes = MachineChanges("/notes/", lambda: MountMode.WRITE)
    _, covered = changes.bind("box", "layer-1", nonempty=True)
    assert covered == ["/notes"]
    assert changes.holder("/notes/anything") == "box"


def test_one_machine_holds_the_mount_while_it_has_changes():
    changes = MachineChanges("/notes/", lambda: MountMode.WRITE)
    first, _ = changes.bind("box", "layer-1", nonempty=False)
    second, _ = changes.bind("other", "layer-9", nonempty=False)
    with pytest.raises(OSError) as moved:
        changes.dirty("box", first, ["/notes/a"])
    assert moved.value.errno == errno.ESTALE
    changes.dirty("other", second, ["/notes/a"])
    with pytest.raises(OSError) as held:
        changes.bind("box", "layer-1", nonempty=False)
    assert held.value.errno == errno.EBUSY
    assert changes.holder("/notes/a") == "other"


def test_dirty_refuses_a_stale_epoch_and_a_path_outside_the_mount():
    changes = MachineChanges("/notes/", lambda: MountMode.WRITE)
    epoch, _ = changes.bind("box", "layer-1", nonempty=False)
    with pytest.raises(OSError) as stale:
        changes.dirty("box", epoch + 1, ["/notes/a"])
    assert stale.value.errno == errno.ESTALE
    with pytest.raises(OSError) as outside:
        changes.dirty("box", epoch, ["/other/a"])
    assert outside.value.errno == errno.EINVAL


def test_only_the_changing_machines_own_reads_of_the_store_pass():
    changes = MachineChanges("/notes/", lambda: MountMode.WRITE)
    epoch, _ = changes.bind("box", "layer-1", nonempty=False)
    changes.dirty("box", epoch, ["/notes/a"])

    async def read() -> str | None:
        changes.check("/notes/a")
        return lower_reader()

    assert asyncio.run(run_lower_only("box", read())) == "box"
    assert lower_reader() is None

    async def other() -> None:
        changes.check("/notes/a")

    with pytest.raises(DirtyOnMachineError):
        asyncio.run(run_lower_only("other", other()))


@pytest.mark.asyncio
async def test_a_changed_path_under_the_bin_view_is_refused_as_its_mount_is(
    tmp_path,
):
    usr = Mount(SqlVFS(path=str(tmp_path / "usr.db")), sync="never")
    ws = Workspace({"/usr": usr}, mode=MountMode.WRITE)
    try:
        changes = ws._machine_changes("/usr")
        assert changes is not None
        epoch, _ = changes.bind("box", "layer-1", nonempty=False)
        changes.dirty("box", epoch, ["/usr/bin/customtool"])
        with pytest.raises(DirtyOnMachineError):
            await ws.vfs.read("/usr/bin/customtool")
        assert await ws.vfs.read("/usr/bin/cat")
    finally:
        await ws.close()


async def _changed_workspace(tmp_path):
    """``/notes`` under ``sync: never`` with ``/notes/a`` changed on
    machine ``box``, a link to it at ``/other/alias``, and a link to its
    folder at ``/other/dir``."""
    ws = Workspace(
        {
            "/notes": Mount(SqlVFS(path=str(tmp_path / "n.db")), sync="never"),
            "/other": RAMVFS(),
        },
        mode=MountMode.WRITE,
    )
    await ws.vfs.write("/notes/a", b"old")
    await ws.vfs.write("/other/x", b"x")
    changes = ws._machine_changes("/notes")
    assert changes is not None
    epoch, _ = changes.bind("box", "layer-1", nonempty=False)
    changes.dirty("box", epoch, ["/notes/a"])
    for line in ("ln -s /notes/a /other/alias", "ln -s /notes /other/dir"):
        assert (await ws.shell(line)).exit_code == 0
    return ws


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /other/alias",
        "echo new > /other/alias",
        "echo new >> /other/alias",
        "cp /other/x /other/alias",
        "cat /other/dir/a",
        "echo new > /other/dir/a",
    ],
)
async def test_a_link_to_a_changed_path_is_refused_as_the_path_is(
    tmp_path, line
):
    ws = await _changed_workspace(tmp_path)
    try:
        result = await ws.shell(line)
        assert result.exit_code != 0, line
        assert b"busy" in (result.stderr or b"").lower(), result.stderr
        token = LOWER_ONLY.set("box")
        try:
            assert await ws.vfs.read("/notes/a") == b"old"
        finally:
            LOWER_ONLY.reset(token)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_snapshot_waits_until_the_machine_holds_no_changes(tmp_path):
    ws = await _changed_workspace(tmp_path)
    try:
        with pytest.raises(DirtyOnMachineError):
            await ws.copy()
        ws._machine_changes("/notes").bind("box", "layer-2", nonempty=False)
        await (await ws.copy()).close()
    finally:
        await ws.close()
