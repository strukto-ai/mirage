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

from mirage.io.stream import close_quietly
from mirage.workspace.dispatcher.call import Call
from mirage.workspace.mount import MountEntry


def observe_reads(call: Call, mount: MountEntry, *, delivered: bool) -> None:
    """Publish an admitted read's own records for its captured caller.

    Args:
        call (Call): the read that passed its result gate.
        mount (MountEntry): the mount that supplied its records.
        delivered (bool): the caller received bytes from this read.
    """
    manager = mount.cache_manager
    if manager is not None:
        for rec in call.read_records:
            if (
                rec.op == "read"
                and rec.path == call.path.virtual
                and (
                    (call.window == (0, None) and rec.complete)
                    or (delivered and rec.fingerprint is not None)
                )
            ):
                manager.observe(rec, call.caller)


async def observe_stream(
    call: Call, mount: MountEntry, source: AsyncIterator[bytes]
) -> AsyncIterator[bytes]:
    """Publish a read when its stream supplies bytes or completes empty.

    Args:
        call (Call): the admitted read.
        mount (MountEntry): the supplying mount.
        source (AsyncIterator[bytes]): its owned stream.
    """
    delivered = False
    try:
        yield b""
        async for chunk in source:
            delivered = delivered or bool(chunk)
            observe_reads(call, mount, delivered=delivered)
            yield chunk
        observe_reads(call, mount, delivered=delivered)
    finally:
        await close_quietly(source)
