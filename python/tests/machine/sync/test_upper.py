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

from mirage.machine.sync import DirtyOnMachineError
from mirage.machine.sync.upper import (
    MachineChanges,
    in_lower_only,
    overlaps,
    run_lower_only,
)


def test_a_marker_overlaps_itself_what_is_under_it_and_what_is_above_it():
    assert overlaps("/notes/a", "/notes/a")
    assert overlaps("/notes/a/b", "/notes/a")
    assert overlaps("/notes", "/notes/a")
    assert overlaps("/", "/notes/a")
    assert not overlaps("/notes/ab", "/notes/a")
    assert not overlaps("/notes/b", "/notes/a")


def test_dirty_paths_refuse_the_host_until_a_new_layer_is_bound():
    changes = MachineChanges("/notes/")
    epoch, covered = changes.bind("box", "layer-1", nonempty=False)
    assert covered == []
    assert changes.dirty("box", epoch, ["/notes/a"]) == ["/notes/a"]
    assert changes.holder("/notes/a/b") == "box"
    assert changes.holder("/notes/b") is None
    with pytest.raises(DirtyOnMachineError) as refused:
        changes.check("/notes")
    assert (refused.value.errno, refused.value.machine) == (errno.EBUSY, "box")
    changes.check("/notes/b")
    assert changes.bind("box", "layer-1", nonempty=True) == (
        epoch,
        ["/notes/a"],
    )
    fresh, covered = changes.bind("box", "layer-2", nonempty=False)
    assert (fresh != epoch, covered) == (True, [])
    assert changes.holder("/notes/a") is None


def test_a_layer_the_host_never_saw_with_changes_covers_the_mount_root():
    changes = MachineChanges("/notes/")
    _, covered = changes.bind("box", "layer-1", nonempty=True)
    assert covered == ["/notes"]
    assert changes.holder("/notes/anything") == "box"


def test_dirty_refuses_a_stale_epoch_and_a_path_outside_the_mount():
    changes = MachineChanges("/notes/")
    epoch, _ = changes.bind("box", "layer-1", nonempty=False)
    with pytest.raises(OSError) as stale:
        changes.dirty("box", epoch + 1, ["/notes/a"])
    assert stale.value.errno == errno.ESTALE
    with pytest.raises(OSError) as outside:
        changes.dirty("box", epoch, ["/other/a"])
    assert outside.value.errno == errno.EINVAL


def test_the_machines_own_reads_of_the_store_pass_the_check():
    changes = MachineChanges("/notes/")
    epoch, _ = changes.bind("box", "layer-1", nonempty=False)
    changes.dirty("box", epoch, ["/notes/a"])

    async def read() -> bool:
        changes.check("/notes/a")
        return in_lower_only()

    assert asyncio.run(run_lower_only(read())) is True
    assert in_lower_only() is False
