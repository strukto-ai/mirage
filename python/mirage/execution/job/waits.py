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
from collections.abc import Awaitable, Callable, Set

from mirage.shell.console import (
    Channel,
    JobConsole,
    JobOutput,
    JobSide,
    OwnedStream,
    StreamOwner,
)

# A stream a child's descriptor writes: whose it is, None for its own stdout
# or stderr as it was given them, and which.
Held = tuple[StreamOwner | None, Channel]


class Hold:
    """What a child holds open of a capture: the streams its descriptors
    wrote into the capture as it started, until its shell points every
    descriptor elsewhere (``exec 2>/dev/null``), as bash's capture ends
    once each writer has closed the pipe.

    Args:
        streams (Set[Held]): those streams.
    """

    def __init__(self, streams: Set[Held]) -> None:
        self.streams = streams
        self.released = asyncio.Event()

    def settle(self, held: Set[Held]) -> None:
        """Let go of the capture once none of the shell's descriptors
        writes a stream that led into it.

        Args:
            held (Set[Held]): the streams the shell's descriptors write
                now.
        """
        if self.streams.isdisjoint(held):
            self.released.set()


class JobWaits:
    """The background jobs and process substitutions started inside a
    capture (``$( )``, a pipe stage), which the capture waits for before
    it ends: bash reads the pipe until every writer has closed it, and a
    child holds it open for as long as one of its streams leads into it.

    Args:
        output (JobOutput): where the capture's jobs write, at its edge.
        rest (JobConsole): where the jobs of the shell the capture was
            made for write.
        outer (JobWaits | None): the capture that shell runs in.
        channels (frozenset[Channel]): what the capture reads there:
            stdout, and stderr too for a stage piped with ``|&``.
        gone (Callable[[], Awaitable[None]] | None): returns once the
            capture's reader has gone, as a pipe stage's does when the
            stage after it ends; None for a reader that reads to the end.
    """

    def __init__(
        self,
        output: JobOutput,
        rest: JobConsole,
        outer: "JobWaits | None" = None,
        channels: frozenset[Channel] = frozenset({Channel.STDOUT}),
        gone: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self.ends: list[Callable[[], Awaitable[None]]] = []
        self.output = output
        self.rest = rest
        self.outer = outer
        self.channels = channels
        self._gone = gone

    def reached(
        self, start: JobConsole, stream: Channel | OwnedStream
    ) -> "JobWaits | None":
        """The capture a job writing ``stream`` where ``start`` leads
        writes into: this one, or one it runs in (``outer``) for a stream
        this one does not read, stderr or a stream of the shell outside
        (``Outside``); None when it is neither.

        A redirect on the way (``JobRoute``) may send it elsewhere; a
        stream that no level on the way owns is counted, as it may be the
        capture's.

        Args:
            start (JobConsole): where the job's shell writes.
            stream (Channel | OwnedStream): what the job writes.
        """
        waits: JobWaits | None = self
        at = start
        left = {stream}
        while waits is not None and left:
            while at is not waits.output:
                if not isinstance(at, JobOutput):
                    return waits
                left = at.passes(left)
                at = at.target
            left = waits.output.passes(left)
            outside = waits.output.target.outside
            for reaching in left:
                if (
                    reaching in waits.channels
                    if isinstance(reaching, Channel)
                    else outside is None
                    or reaching.owner not in outside.owners
                ):
                    return waits
            at, waits = waits.rest, waits.outer
        return None

    def add(
        self,
        ended: Callable[[], Awaitable[None]],
        streams: Set[Held],
        job: bool = False,
    ) -> Hold:
        """Count a child the capture has to outlast, until it ends or
        lets go of the capture (``Hold``).

        Args:
            ended (Callable[[], Awaitable[None]]): returns once the child
                has ended.
            streams (Set[Held]): the streams the child's descriptors
                write into the capture as it starts.
            job (bool): the child is a background job
                (``BytePipe.jobs``).
        """
        hold = Hold(streams)
        if job:
            written = self.output.target
            # A substitution's jobs write beside what it runs, into the pipe
            # that takes both.
            if isinstance(written, JobSide):
                written = written.terminal
            pipe = written.pipe_for(Channel.STDOUT)
            if pipe is not None:
                pipe.jobs = True

        async def held() -> None:
            finished = asyncio.ensure_future(ended())
            released = asyncio.ensure_future(hold.released.wait())
            try:
                await asyncio.wait(
                    (finished, released), return_when=asyncio.FIRST_COMPLETED
                )
            finally:
                released.cancel()
                if not finished.done():
                    finished.cancel()
            # A wait that failed fails the join, as before the hold.
            if finished.done():
                finished.result()

        self.ends.append(held)
        return hold

    async def join(self) -> None:
        """Return once every child writing into the capture has ended;
        what the capture's other children write from then on goes to
        ``rest``. Once its reader has gone nobody waits for the end of
        what it reads, as bash's pipeline does not wait for a job a stage
        left behind, so this returns then and leaves the children writing
        where they did: a write past a reader gone fails."""
        gone = (
            None if self._gone is None else asyncio.ensure_future(self._gone())
        )
        try:
            # A child added while this waits is still reached: the loop
            # reads the list as it grows.
            for ended in self.ends:
                if gone is None:
                    await ended()
                    continue
                waiting = asyncio.ensure_future(ended())
                try:
                    await asyncio.wait(
                        (waiting, gone), return_when=asyncio.FIRST_COMPLETED
                    )
                finally:
                    if not waiting.done():
                        waiting.cancel()
                if waiting.done():
                    waiting.result()
                if gone.done():
                    return
        finally:
            if gone is not None:
                gone.cancel()
        self.output.target = self.rest
