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

from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing

from mirage.errors.fs import error_virtual_path, fs_strerror
from mirage.io.cooperative import chunks
from mirage.io.memory import check_memory
from mirage.io.spool import ByteSpool
from mirage.io.types import IOResult
from mirage.policy import PolicyDenied, describe_decision
from mirage.types import PolicyDecision
from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.errors import ReadTooLongError


def decode(value: bytes | None) -> str:
    if value is None:
        return ""
    return value.decode("utf-8", errors="replace")


async def line_window(
    source: AsyncIterator[bytes], skip: int, limit: int
) -> AsyncGenerator[bytes, None]:
    """Keep only the requested lines, even when a skipped line spans chunks.

    Args:
        source (AsyncIterator[bytes]): the open file.
        skip (int): number of leading lines to discard.
        limit (int): maximum number of lines to return.
    """
    async with aclosing(chunks(source)) as stream:
        async for data in stream:
            start = 0
            if not limit:
                return
            while skip:
                start = data.find(b"\n", start) + 1
                if not start:
                    break
                skip -= 1
            if skip:
                continue
            end = start
            while limit:
                found = data.find(b"\n", end)
                if found < 0:
                    end = len(data)
                    break
                end = found + 1
                limit -= 1
            if end > start:
                yield data[start:end]
            if not limit:
                return


async def held_lines(
    source: AsyncIterator[bytes], skip: int, limit: int
) -> bytes:
    """The lines ``line_window`` keeps, held whole.

    Args:
        source (AsyncIterator[bytes]): the open file.
        skip (int): number of leading lines to discard.
        limit (int): maximum number of lines to return.

    Raises:
        ReadTooLongError: they are over ``READ_BYTES``.
    """
    held = ByteSpool(READ_BYTES)
    newline = False
    async with aclosing(line_window(source, skip, limit)) as lines:
        async for data in lines:
            room = READ_BYTES - held.size
            newline = newline or b"\n" in data[:room]
            if len(data) > room:
                most = f"{READ_BYTES // 1024 // 1024} MiB"
                raise ReadTooLongError(
                    f"the lines asked for are over {most}; "
                    "read fewer with limit"
                    if newline
                    else f"line {skip + 1} is over {most}; read part of it "
                    "in a command, as with cut -c"
                )
            check_memory(held.size + len(data))
            await held.append(data)
    return await held.read(0, held.size)


async def whole_or_stream(
    source: AsyncIterator[bytes],
) -> bytes | AsyncIterator[bytes]:
    """A file held whole, or, once it proves longer than ``READ_BYTES``,
    its stream again from the start.

    Args:
        source (AsyncIterator[bytes]): the open file.
    """
    stream = chunks(source)
    held = ByteSpool(READ_BYTES)
    long = False

    async def resumed(crossing: bytes) -> AsyncIterator[bytes]:
        try:
            async for data in held.stream():
                yield data
            await held.close()
            yield crossing
            async for data in stream:
                yield data
        finally:
            await stream.aclose()

    try:
        async for data in stream:
            if held.size + len(data) > READ_BYTES:
                long = True
                return resumed(data)
            check_memory(held.size + len(data))
            await held.append(data)
        return await held.read(0, held.size)
    finally:
        if not long:
            await stream.aclose()


def decision_line(decision: PolicyDecision | None) -> str:
    """The one line a text surface appends for a refusal, newline
    included, or the empty string when there is no record. The
    refusal's stderr is the bare ``Permission denied`` or the path's own
    error, which never says why.

    Args:
        decision (PolicyDecision | None): the record off the result.
    """
    if decision is None:
        return ""
    return describe_decision(decision) + "\n"


def with_decision(text: str, decision: PolicyDecision | None) -> str:
    """Append the refusal's reason as one more line after the shell's
    own output, for a surface that hands the agent text.

    Args:
        text (str): the joined stdout and stderr.
        decision (PolicyDecision | None): the record off the result; None
            returns the text unchanged.
    """
    line = decision_line(decision)
    if not line or not text:
        return text or line
    return text + line if text.endswith("\n") else f"{text}\n{line}"


def with_decision_bytes(data: bytes, decision: PolicyDecision | None) -> bytes:
    """``with_decision`` for a surface that hands the agent raw stderr
    bytes; the bytes themselves are never decoded.

    Args:
        data (bytes): the shell's stderr.
        decision (PolicyDecision | None): the record off the result; None
            returns the bytes unchanged.
    """
    line = decision_line(decision).encode("utf-8")
    if not line or not data:
        return data or line
    return data + line if data.endswith(b"\n") else data + b"\n" + line


def error_text(exc: Exception) -> str:
    """A tool's failure as the agent reads it: a filesystem error as
    ``<path>: <phrase>`` (a policy's refusal reads as ``Permission
    denied``), or the phrase alone when no path was stamped and the
    message adds nothing, anything else in its own words, then the
    refusal's line when a policy refused the op. Mirrors TS ``errorText``.

    Args:
        exc (Exception): the failure.
    """
    decision = exc.decision if isinstance(exc, PolicyDenied) else None
    strerror = fs_strerror(exc)
    if strerror is None:
        words = str(exc)
    elif isinstance(getattr(exc, "filename", None), str):
        words = f"{error_virtual_path(exc)}: {strerror}"
    elif str(exc) in ("", strerror) or (
        isinstance(exc, OSError) and exc.errno
    ):
        words = strerror
    else:
        words = f"{exc}: {strerror}"
    return with_decision(f"Error: {words}", decision)


def io_to_str(io: IOResult) -> str:
    stdout = decode(io.stdout if isinstance(io.stdout, bytes) else None)
    stderr = decode(io.stderr if isinstance(io.stderr, bytes) else None)
    text = stdout
    if stderr:
        text = f"{stdout}\n{stderr}" if stdout else stderr
    return with_decision(text, io.decision)


def replace_text(
    content: str, old: str, new: str, replace_all: bool
) -> tuple[str, int]:
    """The edit tools' one substitution: ``content`` with ``old``
    replaced once, or everywhere under ``replace_all``, beside how many
    times it occurs. A count other than one without ``replace_all`` is
    the caller's refusal to word.

    Args:
        content (str): the file's text.
        old (str): the text to find.
        new (str): the text to put in its place.
        replace_all (bool): True replaces every occurrence.
    """
    return content.replace(old, new, -1 if replace_all else 1), content.count(
        old
    )
