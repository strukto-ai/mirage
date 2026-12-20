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

from collections.abc import AsyncIterator
from uuid import uuid4

from mirage.accessor.machine import MachineAccessor
from mirage.core.machine.utils import (
    in_folder,
    machine_path,
    number_word,
    run_checked,
)
from mirage.errors.fs import enotsup
from mirage.io.cooperative import chunks
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource
from mirage.observe.context import record, start_op
from mirage.types import PathSpec
from mirage.utils.quote import single_quote


def write_command(
    target: str, append: bool, atomic: bool, count: int | None = None
) -> str:
    """The line that writes what it is fed to a file: in place, at its
    end, or onto a sibling name renamed over it once the input ends, so
    nothing shows a half-written file and nothing is left behind. Given
    the input's size it reads that many bytes and no more, so it ends
    without the machine seeing its input end.

    Args:
        target (str): the file's path on the machine.
        append (bool): add to the end instead of replacing.
        atomic (bool): show nothing until the input has ended whole.
        count (int | None): the input's size in bytes; None reads it to
            its end.
    """
    q = single_quote(target)
    reader = "cat" if count is None else f"head -c {number_word(count)}"
    if append:
        return f"{reader} >> {q}"
    if not atomic:
        return f"{reader} > {q}"
    staged = single_quote(f"{target}.mirage-{uuid4().hex}")
    return (
        f"{reader} > {staged} && mv -f -- {staged} {q}"
        f" || {{ rm -f -- {staged}; exit 1; }}"
    )


async def write(
    accessor: MachineAccessor,
    machine: str,
    path: PathSpec,
    data: ByteSource,
    append: bool = False,
    atomic: bool = False,
    make_parent: bool = False,
) -> None:
    """Write a file on a machine, the bytes streamed to a reader there.
    A machine whose exec takes no input (Daytona) refuses the write.

    Bytes, and a stream that ends with its first chunk, have a size
    known before any of them is sent, so the machine reads that many
    with ``head -c`` and the write ends there. A ``docker exec`` or
    ``kubectl exec`` now and then never passes on the end of an input
    closed as soon as it was sent, which left ``cat`` waiting on it for
    good. A longer stream is read to its end by ``cat``, its first chunk
    sent once the second is in hand.

    Args:
        accessor (MachineAccessor): the mount's machines.
        machine (str): the machine's name.
        path (PathSpec): the file.
        data (ByteSource): the bytes, consumed once.
        append (bool): add them to the end instead.
        atomic (bool): show nothing until the stream has ended whole.
        make_parent (bool): make the file's folder there first, when only
            another machine holds it.
    """
    if not accessor.handle(machine).takes_input:
        await close_quietly(data)
        raise enotsup("machine", "append" if append else "write", path)
    timer = start_op()
    size = 0
    parts = chunks(data)
    ahead: list[bytes] = []

    async def counted() -> AsyncIterator[bytes]:
        nonlocal size
        for part in ahead:
            size += len(part)
            yield part
        async for part in parts:
            size += len(part)
            yield part

    try:
        count = len(data) if isinstance(data, bytes) else None
        if count is None:
            ahead.append(await anext(parts, b""))
            second = await anext(parts, None)
            if second is None:
                count = len(ahead[0])
            else:
                ahead.append(second)
        target = machine_path(accessor, path)
        command = in_folder(
            write_command(target, append, atomic, count), target, make_parent
        )
        await run_checked(accessor, machine, command, path, counted())
    finally:
        await close_quietly(data)
    record(
        "append" if append else "write", path.virtual, "machine", size, timer
    )
