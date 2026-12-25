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

from collections.abc import AsyncGenerator, AsyncIterator, Iterator

from mirage.io.types import IOResult
from mirage.shell.console.constants import EXIT_OUTCOME, KILLED_OUTCOME
from mirage.shell.console.types import Channel


def exit_outcome(exit_code: int) -> str:
    """Outcome text for a job that ran to completion.

    Args:
        exit_code (int): the job's exit status.
    """
    return f"{EXIT_OUTCOME}:{exit_code}"


def killed_outcome(exit_code: int, signal: int) -> str:
    """Outcome text for a job stopped by a signal.

    Args:
        exit_code (int): the status it answers: 128 plus the signal, or
            the one its program exited with after handling it.
        signal (int): the signal it was stopped with.
    """
    return f"{KILLED_OUTCOME}:{exit_code}:{signal}"


async def interleaved(
    stdout: AsyncIterator[bytes], io: IOResult
) -> AsyncGenerator[tuple[Channel, bytes], None]:
    """``stdout``'s chunks, each after the stderr ``io`` gained while it
    was read, or handed over as ``stderr_pieces``, so a command's errors
    keep their place among its output (``cat a missing b 2>&1``). What
    ``io`` held when the stream started waits for what comes next, or for
    after the stream: one command that returns both at once keeps no
    order between them. What went out is cut off ``io.stderr`` once the
    stream ends. A piece stays on ``stderr_pieces`` until then, so a
    ``post_command`` policy hears it.

    Args:
        stdout (AsyncIterator[bytes]): the command's output, read here.
        io (IOResult): its result, whose stderr may grow as it is read.
    """
    held = io.stderr
    start = len(held) if isinstance(held, bytes) else 0
    sent = b""
    pieces: list[bytes] = []
    told = 0
    io.stderr_pieces = pieces

    def said() -> Iterator[tuple[Channel, bytes]]:
        """What ``io`` gained, then what it was handed, since the last
        chunk: a piece sends what it held first, as that came before it."""
        nonlocal sent, told
        err = io.stderr
        least = 0 if told < len(pieces) else start
        if (
            isinstance(err, bytes)
            and len(err) > max(len(sent), least)
            and err.startswith(sent)
        ):
            grown, sent = err[len(sent) :], err
            yield Channel.STDERR, grown
        for piece in pieces[told:]:
            told += 1
            yield Channel.STDERR, piece

    try:
        async for chunk in stdout:
            for pair in said():
                yield pair
            yield Channel.STDOUT, chunk
        for pair in said():
            yield pair
    finally:
        io.stderr_pieces = None
        err = io.stderr
        if sent and isinstance(err, bytes) and err.startswith(sent):
            io.stderr = err[len(sent) :] or None
        if told < len(pieces):
            held = io.stderr if isinstance(io.stderr, bytes) else b""
            io.stderr = held + b"".join(pieces[told:])
