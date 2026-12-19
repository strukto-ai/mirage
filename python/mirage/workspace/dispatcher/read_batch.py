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

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field

from mirage.context import current_caller
from mirage.mount.changes import RecentChanges

# The most bytes a read-ahead fetches for one file, as its listing sizes
# it, and the most one held batch holds. A larger file is left to the read
# that names it, and so is a file the listing does not size, unless its
# store reads a batch (``batch_read``) or named files together
# (``read_many``), which leaves out what passes this itself.
READ_AHEAD_BYTES = 1 << 20

# How many files a whole read reads ahead on a mount whose bytes the
# read-ahead hands over (``ReadBatch``): one that holds its data locally,
# or a store in a workspace that keeps no reads.
READ_AHEAD_HELD = 64


@dataclass(frozen=True, slots=True)
class HeldFile:
    """A file a read-ahead read for its caller.

    Args:
        followed (str): the virtual path the read reached, links
            followed.
        data (bytes): the file's stored bytes.
    """

    followed: str
    data: bytes


@dataclass(slots=True)
class ReadBatch:
    """What a read-ahead (``batch_read``) answers.

    On a mount that keeps reads it warms the read cache, and ``kept`` says
    so. On one that holds its data locally it reads the files for the
    caller instead, past each one's checks, ``holds`` says so, and it
    holds them here: each is
    handed out once, while no change has reached it since ``count``, as
    the workspace's changes numbered them before the reads, and no link
    has changed since, which a path may have followed past its own name
    and the file it reached. A file the batch left out is read on its
    own.

    Args:
        kept (bool): a file of the batch is on a mount that keeps reads.
        holds (bool): a file of the batch is on a mount that holds its
            data locally, which reads it for the caller, whether or not it
            was held.
        held (dict[str, HeldFile]): the files read, by the virtual path
            the caller named.
        changes (RecentChanges | None): the workspace's changes; None
            while nothing is held.
        count (int): how many changes it had noted before the reads.
        links (Mapping[str, str] | None): the namespace's links, each
            with its target, as they stood before the reads; None while
            nothing is held.
        current_links (Callable[[], Mapping[str, str]] | None): answers
            the namespace's links as they stand, a new table once one
            changed; None while nothing is held.
        checks_stand (Callable[[], bool] | None): answers whether the
            policies and the session's visibility the reads were checked
            against still stand, as a reused answer must; None while
            nothing is held.
        concurrent_reads (int | None): how many files the mounts it
            warmed, and the live sources it reads file by file, read at
            once, the fewest any of them does
            (``BaseVFS.concurrent_reads``); None when there are none.
    """

    kept: bool = False
    holds: bool = False
    held: dict[str, HeldFile] = field(default_factory=dict)
    changes: RecentChanges | None = None
    count: int = 0
    links: Mapping[str, str] | None = None
    current_links: Callable[[], Mapping[str, str]] | None = None
    checks_stand: Callable[[], bool] | None = None
    concurrent_reads: int | None = None

    def take(self, virtual: str) -> bytes | None:
        """The bytes held for ``virtual``, handed out once; None when none
        are held, a change has reached the file, a link, a policy or the
        session's visibility has changed since they were read, or the
        caller's unit holds a write of it, which its read is served from
        instead. A read left to make meets every check in force then.

        Args:
            virtual (str): the path as the caller names it.
        """
        held = self.held.pop(virtual, None)
        if held is None or self.changes is None:
            return None
        if (
            self.current_links is not None
            and self.current_links() is not self.links
        ):
            return None
        if self.changes.reached_since(self.count, (virtual, held.followed)):
            return None
        if self.checks_stand is not None and not self.checks_stand():
            return None
        stage = current_caller().stage
        if (
            stage is not None
            and stage.open
            and (stage.held(virtual) or stage.held(held.followed))
        ):
            return None
        return held.data
