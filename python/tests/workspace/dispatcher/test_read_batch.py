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

from mirage.cache.staged.stage import Stage, StagedRoom
from mirage.context import bind_caller, current_caller, reset_caller
from mirage.mount.changes import RecentChanges
from mirage.types import PathSpec
from mirage.utils.clock import ManualClock
from mirage.workspace.dispatcher.read_batch import ReadBatch
from mirage.workspace.dispatcher.types import HeldFile


def _batch(changes: RecentChanges) -> ReadBatch:
    return ReadBatch(
        holds=True,
        held={
            "/r/a": HeldFile("/r/a", b"a\n"),
            "/r/link": HeldFile("/r/real", b"r\n"),
        },
        changes=changes,
        count=changes.count,
    )


def test_a_held_file_is_handed_out_once():
    batch = _batch(RecentChanges(ManualClock(), 1))
    assert batch.take("/r/a") == b"a\n"
    assert batch.take("/r/a") is None
    assert batch.take("/r/other") is None
    assert batch.holds


def test_a_change_since_the_reads_drops_what_it_reached():
    # A change to the name the read reached through a link drops it too;
    # one elsewhere drops nothing.
    changes = RecentChanges(ManualClock(), 1)
    batch = _batch(changes)
    changes.note("/r/real")
    changes.note("/r/b")
    assert batch.take("/r/link") is None
    assert batch.take("/r/a") == b"a\n"


def test_a_link_changed_since_the_reads_drops_every_held_file():
    # A link the read followed between its name and the file it reached is
    # neither, so a new link table drops every file held.
    links = {"/r/link": "/r/real"}
    tables = [links]
    changes = RecentChanges(ManualClock(), 1)
    batch = ReadBatch(
        holds=True,
        held={
            "/r/a": HeldFile("/r/a", b"a\n"),
            "/r/b": HeldFile("/r/b", b"b\n"),
        },
        changes=changes,
        count=changes.count,
        links=links,
        current_links=lambda: tables[-1],
    )
    assert batch.take("/r/a") == b"a\n"
    tables.append({"/r/link": "/r/other"})
    assert batch.take("/r/b") is None


def test_a_batch_that_holds_nothing_hands_out_nothing():
    batch = ReadBatch(kept=True)
    assert (batch.holds, batch.take("/r/a")) == (False, None)


def test_a_file_the_callers_unit_holds_is_not_handed_out():
    # The unit wrote the file after the batch read it, so its read is the
    # stage's, not the bytes the batch holds; a file reached through a link
    # counts by the name it reached.
    stage = Stage(StagedRoom(1 << 20))
    stage.hold(PathSpec.from_str_path("/r/a"), "/r/", b"mine\n", None)
    stage.hold(PathSpec.from_str_path("/r/real"), "/r/", b"mine\n", None)
    batch = _batch(RecentChanges(ManualClock(), 1))
    token = bind_caller(current_caller().changed({"stage": stage}))
    try:
        assert batch.take("/r/a") is None
        assert batch.take("/r/link") is None
    finally:
        reset_caller(token)


def test_a_policy_or_visibility_changed_since_the_reads_drops_every_held_file():
    # Held bytes were checked against the policies and the visibility of
    # their reads; once those change, each read is made and meets them.
    stands = [True]
    changes = RecentChanges(ManualClock(), 1)
    batch = ReadBatch(
        holds=True,
        held={
            "/r/a": HeldFile("/r/a", b"a\n"),
            "/r/b": HeldFile("/r/b", b"b\n"),
        },
        changes=changes,
        count=changes.count,
        checks_stand=lambda: stands[-1],
    )
    assert batch.take("/r/a") == b"a\n"
    stands.append(False)
    assert batch.take("/r/b") is None
